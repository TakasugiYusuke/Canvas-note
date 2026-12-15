import { generateId, type CameraState, type Notebook } from '../types/note';
import type { PageStructureOp, RealtimeConnectionStatus, RealtimeMessage, RealtimeRole } from '../types/realtimeSync';
import type { HistoryCommand } from '../tools/history';
import { RealtimeClient } from './realtimeClient';
import { applyRemoteMessage, buildRealtimeSnapshot, countNotebookAssets, stripAssetsFromHistoryCommand } from './sessionApplier';

type PrevCallbacks = Pick<RealtimeClient, 'onStatusChange' | 'onPeerStatusChange' | 'onMessage' | 'onError' | 'onRoomClosed'>;
export interface CanvasRealtimeHost {
  getNotebook: () => Notebook; getCamera: () => CameraState;
  isApplyingRemote: () => boolean; withRemoteApply: <T>(fn: () => T) => T;
  applySnapshot: (notebook: Notebook) => void;
  applyRemoteResult: (result: { notebook: Notebook; activePageChanged: boolean; backgroundChanged: boolean }) => void;
  applyPeerCamera: (pageId: string, camera: CameraState) => void;
  showToast: (message: string) => void; onStateChange: () => void;
  openHostModal: (params: { roomCode: string; shareUrl: string; omittedAssetsCount?: number; peerConnected?: boolean; status?: RealtimeConnectionStatus }) => void | Promise<void>;
}
export interface CanvasRealtimeConnectionState {
  status: RealtimeConnectionStatus; role: RealtimeRole | null; roomCode: string | null;
  peerConnected: boolean; shareUrl: string | null;
}

/** CanvasView と RealtimeClient の橋渡し。送信ガード（接続中のみ・リモート適用中はエコーしない）、受信適用、ホストのモーダル起動を集約する。 */
export class CanvasRealtimeBridge {
  private readonly client: RealtimeClient;
  private readonly host: CanvasRealtimeHost;
  private readonly prevCallbacks: PrevCallbacks;
  private status: RealtimeConnectionStatus = 'idle';
  private role: RealtimeRole | null = null;
  private roomCode: string | null = null;
  private shareUrl: string | null = null;
  private peerConnected = false;
  private followPeerCamera = true;
  private destroyed = false;
  private isOpeningHost = false;

  constructor(host: CanvasRealtimeHost, client?: RealtimeClient) {
    this.host = host;
    this.client = client ?? new RealtimeClient();
    this.prevCallbacks = { onStatusChange: this.client.onStatusChange, onPeerStatusChange: this.client.onPeerStatusChange, onMessage: this.client.onMessage, onError: this.client.onError, onRoomClosed: this.client.onRoomClosed };
    this.syncFromClient();
    this.client.onStatusChange = (status) => { this.prevCallbacks.onStatusChange?.(status); if (this.destroyed) return; this.status = status; this.syncFromClient(); this.host.onStateChange(); };
    this.client.onPeerStatusChange = (peerConnected) => { this.prevCallbacks.onPeerStatusChange?.(peerConnected); if (this.destroyed) return; this.peerConnected = peerConnected; this.host.onStateChange(); };
    this.client.onMessage = (message) => { this.prevCallbacks.onMessage?.(message); if (!this.destroyed) this.handleMessage(message); };
    this.client.onError = (message) => { this.prevCallbacks.onError?.(message); if (!this.destroyed) this.host.showToast(message); };
    this.client.onRoomClosed = (reason) => { this.prevCallbacks.onRoomClosed?.(reason); };
    // ホスト共有中に別ノートへ切り替えた直後、CanvasView の初期化完了を待って新ノートを同期する
    if (this.status === 'connected' && this.role === 'host' && this.peerConnected) {
      queueMicrotask(() => {
        if (!this.destroyed && this.status === 'connected' && this.role === 'host' && this.peerConnected) {
          this.sendSnapshotAndCamera();
        }
      });
    }
  }

  public getConnectionState(): CanvasRealtimeConnectionState {
    this.syncFromClient();
    return { status: this.status, role: this.role, roomCode: this.roomCode, peerConnected: this.peerConnected, shareUrl: this.shareUrl };
  }

  public getHeaderRealtimeState(isEphemeral: boolean) {
    const { status, role, roomCode, peerConnected } = this.getConnectionState();
    return { status, role, roomCode, peerConnected, followPeerCamera: this.followPeerCamera, isEphemeral };
  }

  public toggleFollowCamera(): void {
    this.followPeerCamera = !this.followPeerCamera;
    if (!this.destroyed) this.host.onStateChange();
  }

  public sendHistoryOp(pageId: string, command: HistoryCommand, direction: 'apply' | 'undo' | 'redo'): void {
    if (!this.canSend()) return;
    this.client.send({ type: 'history_op', opId: generateId('op'), pageId, direction, command: stripAssetsFromHistoryCommand(command), updatedAt: Date.now() });
  }

  public sendPageOp(op: PageStructureOp): void {
    if (!this.canSend()) return;
    this.client.send({ type: 'page_op', opId: generateId('op'), op, updatedAt: Date.now() });
  }

  public sendMetaOp(fields: { title?: string; background?: Notebook['background']; pagePatternOverride?: { pageId: string; pattern: Notebook['background']['pattern'] | null } }): void {
    if (!this.canSend()) return;
    if (fields.title === undefined && fields.background === undefined && fields.pagePatternOverride === undefined) return;
    this.client.send({ type: 'meta_op', opId: generateId('op'), ...fields, updatedAt: Date.now() });
  }

  public sendCameraThrottled(pageId: string, camera: CameraState): void {
    if (this.canSend()) this.client.sendCameraThrottled(pageId, { ...camera });
  }

  public async openRealtimeModal(): Promise<void> {
    if (this.destroyed || this.isOpeningHost) return;
    this.syncFromClient();
    if (this.status === 'idle' || this.status === 'disconnected') {
      if (!RealtimeClient.isConfigured()) { await this.host.openHostModal({ roomCode: '', shareUrl: '' }); return; }
      this.isOpeningHost = true;
      try {
        const created = await this.client.createAndConnectAsHost();
        this.roomCode = created.roomCode; this.shareUrl = created.shareUrl; this.syncFromClient();
        this.host.onStateChange();
        await this.host.openHostModal({ roomCode: created.roomCode, shareUrl: created.shareUrl, omittedAssetsCount: countNotebookAssets(this.host.getNotebook()), peerConnected: this.peerConnected, status: this.status });
      } catch (error) {
        this.host.showToast(error instanceof Error ? error.message : '共有を開始できませんでした。');
      } finally { this.isOpeningHost = false; }
      return;
    }
    if (this.role === 'guest') {
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm('共有を終了して切断しますか？') : false;
      if (confirmed) { this.client.disconnect(); this.syncFromClient(); this.host.onStateChange(); }
      return;
    }
    await this.host.openHostModal({ roomCode: this.roomCode ?? '', shareUrl: this.shareUrl ?? '', omittedAssetsCount: countNotebookAssets(this.host.getNotebook()), peerConnected: this.peerConnected, status: this.status });
  }

  public endRoom(): void {
    if (this.role === 'host') this.client.endRoom(); else this.client.disconnect();
    this.syncFromClient();
    if (!this.destroyed) this.host.onStateChange();
  }

  public destroy(): void {
    this.destroyed = true;
    // 画面遷移（一覧へ戻る等）で共有を切らないよう、ここでは disconnect せずコールバックのみ復元する
    this.client.onStatusChange = this.prevCallbacks.onStatusChange;
    this.client.onPeerStatusChange = this.prevCallbacks.onPeerStatusChange;
    this.client.onMessage = this.prevCallbacks.onMessage;
    this.client.onError = this.prevCallbacks.onError;
    this.client.onRoomClosed = this.prevCallbacks.onRoomClosed;
  }

  private canSend(): boolean {
    return !this.destroyed && !this.host.isApplyingRemote() && this.status === 'connected';
  }

  private syncFromClient(): void {
    const state = this.client.getState();
    this.status = state.status; this.role = state.role; this.roomCode = state.roomCode; this.peerConnected = state.peerConnected;
    if (state.shareUrl) this.shareUrl = state.shareUrl;
  }

  private sendSnapshotAndCamera(): void {
    if (this.status !== 'connected' || this.host.isApplyingRemote()) return;
    this.client.send({ type: 'snapshot', payload: buildRealtimeSnapshot(this.host.getNotebook()) });
    this.client.sendCameraThrottled(this.host.getNotebook().activePageId, { ...this.host.getCamera() });
  }

  private handleMessage(message: RealtimeMessage): void {
    switch (message.type) {
      case 'welcome':
        this.syncFromClient(); this.host.onStateChange();
        if (message.peerConnected && this.role === 'host') this.sendSnapshotAndCamera();
        break;
      case 'peer_status':
        this.syncFromClient(); this.peerConnected = message.peerConnected; this.host.onStateChange();
        if (message.peerConnected && this.role === 'host') this.sendSnapshotAndCamera();
        break;
      case 'snapshot': {
        const omittedAssetsCount = message.payload.omittedAssetsCount;
        this.host.withRemoteApply(() => this.host.applySnapshot(message.payload.notebook));
        if (omittedAssetsCount > 0) this.host.showToast('画像・PDFはこの共有では同期されません');
        break;
      }
      case 'request_snapshot':
        this.syncFromClient();
        if (this.role === 'host') this.sendSnapshotAndCamera();
        break;
      case 'history_op': case 'page_op': case 'meta_op': {
        const result = applyRemoteMessage(this.host.getNotebook(), message);
        if (result) this.host.withRemoteApply(() => this.host.applyRemoteResult(result));
        break;
      }
      case 'camera':
        if (this.followPeerCamera) this.host.withRemoteApply(() => this.host.applyPeerCamera(message.pageId, message.camera));
        break;
      case 'room_closed':
        this.peerConnected = false; this.host.showToast('共有が終了しました'); this.host.onStateChange();
        break;
      default:
        break;
    }
  }
}
