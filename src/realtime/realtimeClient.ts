import { MAX_WS_PAYLOAD_BYTES, type CreateRoomResponse, type RealtimeConnectionStatus, type RealtimeMessage, type RealtimeRole, type RoomStatusResponse } from '../types/realtimeSync';
import type { CameraState } from '../types/note';

const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 15_000;
const MAX_RECONNECT_ATTEMPTS = 10;
const HEARTBEAT_INTERVAL_MS = 30_000;
const CAMERA_THROTTLE_MS = 120;
const WS_OPEN = 1;

interface RealtimeClientCallbacks {
  onStatusChange?: (status: RealtimeConnectionStatus) => void;
  onPeerStatusChange?: (peerConnected: boolean) => void;
  onMessage?: (message: RealtimeMessage) => void;
  onError?: (message: string) => void;
  onRoomClosed?: (reason: 'host_ended' | 'expired') => void;
}

/** 接続コードを大文字化し、空白・ハイフンを取り除く */
export function normalizeRoomCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]+/g, '');
}

/** 接続コードを 3 文字ずつに区切って表示する（例: "ABC DEF"） */
export function formatRoomCode(code: string): string {
  const normalized = normalizeRoomCode(code);
  return normalized.match(/.{1,3}/g)?.join(' ') ?? normalized;
}

export class RealtimeClient {
  onStatusChange?: (status: RealtimeConnectionStatus) => void;
  onPeerStatusChange?: (peerConnected: boolean) => void;
  onMessage?: (message: RealtimeMessage) => void;
  onError?: (message: string) => void;
  onRoomClosed?: (reason: 'host_ended' | 'expired') => void;

  private status: RealtimeConnectionStatus = 'idle';
  private role: RealtimeRole | null = null;
  private roomCode: string | null = null;
  private shareUrl: string | null = null;
  private clientToken: string | null = null;
  private peerConnected = false;
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private hasConnectedBefore = false;
  private intentionalDisconnect = false;
  private roomClosedReceived = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private cameraTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCamera: { pageId: string; camera: CameraState } | null = null;
  private lastCameraSentAt = 0;
  private pendingConnectReject: ((error: Error) => void) | null = null;

  private readonly handleOnline = (): void => this.tryImmediateReconnect();
  private readonly handleVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.tryImmediateReconnect();
  };

  constructor(callbacks?: RealtimeClientCallbacks) {
    if (callbacks) Object.assign(this, callbacks);
  }

  static isConfigured(): boolean { return RealtimeClient.getApiBase().length > 0; }

  static getApiBase(): string {
    const raw = import.meta.env.VITE_SYNC_API_BASE;
    return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  }

  getState(): { status: RealtimeConnectionStatus; role: RealtimeRole | null; roomCode: string | null; peerConnected: boolean; shareUrl: string | null } {
    return { status: this.status, role: this.role, roomCode: this.roomCode, peerConnected: this.peerConnected, shareUrl: this.shareUrl };
  }

  async createAndConnectAsHost(): Promise<{ roomCode: string; shareUrl: string }> {
    const apiBase = this.requireApiBase();
    let response: Response;
    try {
      response = await fetch(`${apiBase}/api/rooms`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
    } catch { this.fail('共有サーバーに接続できませんでした。'); }
    if (!response.ok) this.fail(`共有ルームの作成に失敗しました（HTTP ${response.status}）。`);
    let data: CreateRoomResponse;
    try { data = (await response.json()) as CreateRoomResponse; } catch { this.fail('共有ルームの応答を読み取れませんでした。'); }
    if (!data || typeof data.roomCode !== 'string' || typeof data.hostToken !== 'string') this.fail('共有ルームの応答が不正です。');
    const shareUrl = window.location.origin + window.location.pathname + '?join=' + data.roomCode;
    this.prepareConnection('host', data.roomCode, shareUrl);
    this.clientToken = data.hostToken;
    try { await this.openSocket(false); } catch (error) { this.disconnect(); throw error; }
    return { roomCode: data.roomCode, shareUrl };
  }

  async checkRoom(roomCode: string): Promise<RoomStatusResponse> {
    const apiBase = this.requireApiBase();
    let response: Response;
    try { response = await fetch(`${apiBase}/api/rooms/${encodeURIComponent(normalizeRoomCode(roomCode))}`, { method: 'GET' }); }
    catch { this.fail('共有サーバーに接続できませんでした。'); }
    if (!response.ok) this.fail(`ルーム情報の取得に失敗しました（HTTP ${response.status}）。`);
    return (await response.json()) as RoomStatusResponse;
  }

  async connectAsGuest(roomCode: string): Promise<void> {
    this.requireApiBase();
    this.prepareConnection('guest', normalizeRoomCode(roomCode), null);
    this.clientToken = null;
    try { await this.openSocket(false); } catch (error) { this.disconnect(); throw error; }
  }

  send(message: RealtimeMessage): boolean {
    const serialized = JSON.stringify(message);
    if (new TextEncoder().encode(serialized).byteLength > MAX_WS_PAYLOAD_BYTES) {
      this.onError?.('送信データが大きすぎるため送信できません（上限は約900KBです）。画像・PDFは同期されません。');
      return false;
    }
    const socket = this.ws;
    if (!socket || socket.readyState !== WS_OPEN) return false;
    try { socket.send(serialized); return true; }
    catch { this.onError?.('メッセージの送信に失敗しました。'); return false; }
  }

  sendCameraThrottled(pageId: string, camera: CameraState): void {
    const now = Date.now();
    const elapsed = now - this.lastCameraSentAt;
    if (elapsed >= CAMERA_THROTTLE_MS) {
      if (this.cameraTimer !== null) clearTimeout(this.cameraTimer);
      this.cameraTimer = null;
      this.pendingCamera = null;
      this.lastCameraSentAt = now;
      this.send({ type: 'camera', pageId, camera: { ...camera } });
      return;
    }
    this.pendingCamera = { pageId, camera: { ...camera } };
    if (this.cameraTimer !== null) return;
    this.cameraTimer = setTimeout(() => {
      this.cameraTimer = null;
      const pending = this.pendingCamera;
      this.pendingCamera = null;
      if (!pending) return;
      this.lastCameraSentAt = Date.now();
      this.send({ type: 'camera', pageId: pending.pageId, camera: pending.camera });
    }, CAMERA_THROTTLE_MS - elapsed);
  }

  endRoom(): void {
    if (this.ws?.readyState === WS_OPEN) this.send({ type: 'room_closed', reason: 'host_ended' });
    this.disconnect();
  }

  disconnect(): void {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer(); this.stopHeartbeat(); this.clearCameraThrottle(); this.removeNetworkListeners();
    const reject = this.pendingConnectReject;
    this.pendingConnectReject = null;
    if (reject) reject(new Error('接続がキャンセルされました。'));
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = null; socket.onmessage = null; socket.onerror = null; socket.onclose = null;
      try { socket.close(1000); } catch { /* Socket is already closed or closing. */ }
    }
    const hadPeer = this.peerConnected;
    this.peerConnected = false;
    if (hadPeer) this.onPeerStatusChange?.(false);
    this.reconnectAttempts = 0; this.hasConnectedBefore = false; this.roomClosedReceived = false;
    this.lastCameraSentAt = 0; this.role = null; this.roomCode = null; this.shareUrl = null; this.clientToken = null;
    this.setStatus('disconnected');
  }

  private fail(message: string): never {
    this.onError?.(message);
    throw new Error(message);
  }

  private requireApiBase(): string {
    const apiBase = RealtimeClient.getApiBase();
    if (!apiBase) this.fail('同期サーバーの URL（VITE_SYNC_API_BASE）が設定されていません。');
    return apiBase;
  }

  private prepareConnection(role: RealtimeRole, roomCode: string, shareUrl: string | null): void {
    if (this.ws || this.reconnectTimer !== null || this.heartbeatTimer !== null) this.disconnect();
    this.intentionalDisconnect = false; this.roomClosedReceived = false; this.hasConnectedBefore = false;
    this.reconnectAttempts = 0; this.peerConnected = false;
    this.role = role; this.roomCode = roomCode; this.shareUrl = shareUrl;
    this.removeNetworkListeners(); this.attachNetworkListeners();
    this.setStatus('connecting');
  }

  private buildSocketUrl(): string {
    const wsBase = RealtimeClient.getApiBase().replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const params = new URLSearchParams({ role: this.role ?? 'guest' });
    if (this.clientToken) params.set('token', this.clientToken);
    return `${wsBase}/api/rooms/${encodeURIComponent(this.roomCode ?? '')}/ws?${params.toString()}`;
  }

  private openSocket(isReconnect: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.roomCode || !this.role) return reject(new Error('接続情報がありません。'));
      let socket: WebSocket;
      try { socket = new WebSocket(this.buildSocketUrl()); } catch { return reject(new Error('WebSocket 接続を開始できませんでした。')); }
      this.ws = socket;
      let opened = false;
      let settled = false;
      const resolveOnce = (): void => { if (!settled) { settled = true; this.pendingConnectReject = null; resolve(); } };
      const rejectOnce = (error: Error): void => { if (!settled) { settled = true; this.pendingConnectReject = null; reject(error); } };
      this.pendingConnectReject = rejectOnce;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        opened = true; this.reconnectAttempts = 0;
        this.setStatus('connected'); this.startHeartbeat(socket);
        const requestSnapshot = this.role === 'guest' && (isReconnect || this.hasConnectedBefore);
        this.hasConnectedBefore = true;
        if (requestSnapshot) this.send({ type: 'request_snapshot' });
        resolveOnce();
      };
      socket.onmessage = (event) => { if (this.ws === socket) this.handleSocketMessage(event.data); };
      socket.onerror = () => {
        if (this.ws !== socket) return;
        if (!opened) rejectOnce(new Error('WebSocket 接続に失敗しました。'));
        else this.onError?.('通信エラーが発生しました。');
      };
      socket.onclose = (event) => {
        if (!opened) rejectOnce(new Error(event.reason || 'WebSocket 接続が切断されました。'));
        if (this.ws !== socket) return;
        this.ws = null; this.stopHeartbeat(); this.clearCameraThrottle(); this.pendingConnectReject = null;
        const hadPeer = this.peerConnected;
        this.peerConnected = false;
        if (hadPeer) this.onPeerStatusChange?.(false);
        if (this.intentionalDisconnect || this.roomClosedReceived || event.code === 1000) {
          if (this.status !== 'disconnected') { this.removeNetworkListeners(); this.setStatus('disconnected'); }
          return;
        }
        if (opened || this.hasConnectedBefore || this.status === 'reconnecting') { this.scheduleReconnect(); return; }
        this.removeNetworkListeners(); this.setStatus('disconnected');
      };
    });
  }

  private handleSocketMessage(data: unknown): void {
    if (typeof data !== 'string' || data === 'pong') return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    if (typeof parsed !== 'object' || parsed === null) return;
    const message = parsed as RealtimeMessage;
    if (typeof (message as { type?: unknown }).type !== 'string') return;
    if (message.type === 'welcome') {
      if (typeof message.clientToken === 'string') this.clientToken = message.clientToken;
      const changed = this.peerConnected !== message.peerConnected;
      this.peerConnected = message.peerConnected;
      if (changed) this.onPeerStatusChange?.(this.peerConnected);
    } else if (message.type === 'peer_status') {
      this.peerConnected = message.peerConnected;
      this.onPeerStatusChange?.(message.peerConnected);
    } else if (message.type === 'room_closed') {
      this.roomClosedReceived = true;
      this.onRoomClosed?.(message.reason);
      this.onMessage?.(message);
      this.disconnect();
      return;
    } else if (message.type === 'error') {
      this.onError?.(typeof message.message === 'string' ? message.message : '同期サーバーでエラーが発生しました。');
    }
    this.onMessage?.(message);
  }

  private scheduleReconnect(): void {
    if (this.intentionalDisconnect || this.roomClosedReceived || this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.removeNetworkListeners(); this.setStatus('disconnected');
      this.onError?.('再接続の試行回数が上限に達したため切断しました。');
      return;
    }
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_DELAY_MS);
    this.reconnectAttempts += 1;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.attemptReconnect(); }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    if (this.intentionalDisconnect || this.roomClosedReceived || !this.roomCode || !this.role) return;
    this.setStatus('reconnecting');
    try { await this.openSocket(true); }
    catch {
      if (!this.intentionalDisconnect && !this.roomClosedReceived && this.reconnectTimer === null) this.scheduleReconnect();
    }
  }

  private tryImmediateReconnect(): void {
    if (this.intentionalDisconnect || this.roomClosedReceived || this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    void this.attemptReconnect();
  }

  private startHeartbeat(socket: WebSocket): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WS_OPEN) return;
      try { socket.send('ping'); } catch { /* Socket is already closed or closing. */ }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private clearCameraThrottle(): void {
    if (this.cameraTimer !== null) { clearTimeout(this.cameraTimer); this.cameraTimer = null; }
    this.pendingCamera = null;
  }

  private attachNetworkListeners(): void {
    if (typeof window !== 'undefined') window.addEventListener('online', this.handleOnline);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private removeNetworkListeners(): void {
    if (typeof window !== 'undefined') window.removeEventListener('online', this.handleOnline);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private setStatus(next: RealtimeConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChange?.(next);
  }
}
