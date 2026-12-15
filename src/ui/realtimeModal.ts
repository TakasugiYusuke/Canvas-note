import QRCode from 'qrcode';
import { formatRoomCode, normalizeRoomCode, RealtimeClient } from '../realtime/realtimeClient';
import type { RealtimeConnectionStatus } from '../types/realtimeSync';
import { escapeHtml } from './domUtils';

export interface RealtimeModalCallbacks {
  onClose?: () => void;
  onEndShare?: () => void;
  /** ゲスト参加の確認・接続を行い、失敗時はユーザー向け Error を throw する。 */
  onJoin?: (roomCode: string) => Promise<void>;
}
export interface RealtimeHostModalParams { roomCode: string; shareUrl: string; omittedAssetsCount?: number; peerConnected?: boolean; status?: RealtimeConnectionStatus; }
export interface RealtimeJoinModalParams { initialCode?: string; }
export interface RealtimeHostStateUpdate { status?: RealtimeConnectionStatus; peerConnected?: boolean; omittedAssetsCount?: number; }

type RealtimeModalMode = 'host' | 'join';
interface HostModalState { roomCode: string; shareUrl: string; omittedAssetsCount: number; peerConnected: boolean; status: RealtimeConnectionStatus; qrDataUrl: string; }

const DANGER_TEXT_STYLE = 'color: #b91c1c; color: color-mix(in srgb, #dc2626 60%, var(--cn-text, #0f172a) 40%);';

function resolveHostStatusText(peerConnected: boolean, status: RealtimeConnectionStatus): string {
  if (status === 'reconnecting') return '再接続中...';
  return peerConnected ? '相手と接続中' : '相手の参加を待っています';
}
function resolveJoinErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : '';
  if (/404|not\s*found|見つかりません/i.test(raw)) return '共有コードが見つかりませんでした。コードを確認してください。';
  if (/409|full|定員|満員/i.test(raw)) return 'この共有は定員に達しています。';
  if (/fetch|network|接続できません|接続に失敗|WebSocket|サーバー/i.test(raw)) return 'サーバーに接続できませんでした。時間をおいてもう一度お試しください。';
  return raw || '参加できませんでした。コードを確認してください。';
}

/** リアルタイム共有モーダル（ホスト／参加）。表示とイベント管理のみ担い、通信は callbacks に委譲する。 */
export class RealtimeModal {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: RealtimeModalCallbacks;
  private isOpen = false;
  private mode: RealtimeModalMode | null = null;
  private hostState: HostModalState | null = null;
  private joinInitialCode = '';
  private isJoining = false;
  private openSerial = 0;

  private readonly handleClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('[data-end-share]')) { this.endShare(); return; }
    if (target.closest('[data-copy-share]')) { void this.copyShareUrl(); return; }
    if (target.closest('[data-close-realtime]')) { this.dismiss(); return; }
    const backdrop = target.closest('[data-realtime-backdrop]');
    if (backdrop && target === backdrop) this.dismiss();
  };
  private readonly handleSubmit = (event: Event): void => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-join-form]')) return;
    event.preventDefault();
    void this.submitJoin();
  };
  private readonly handleInput = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.matches('[data-join-code-input]')) return;
    const normalized = normalizeRoomCode(target.value).slice(0, 6);
    if (target.value !== normalized) target.value = normalized;
    this.hideJoinError();
  };
  private readonly handleHostKeyDown = (event: KeyboardEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.matches('[data-join-code-input]')) return;
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const form = target.closest('form');
    if (form instanceof HTMLFormElement) form.requestSubmit();
  };
  private readonly handleEscapeKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.key !== 'Escape' || this.isJoining) return;
    event.stopPropagation();
    this.dismiss();
  };

  constructor(hostEl: HTMLElement, callbacks: RealtimeModalCallbacks = {}) {
    this.hostEl = hostEl;
    this.callbacks = callbacks;
  }
  public get openState(): boolean { return this.isOpen; }

  public async openHostModal(params: RealtimeHostModalParams): Promise<void> {
    this.detachListeners();
    this.mode = 'host';
    this.isOpen = true;
    this.isJoining = false;
    const serial = ++this.openSerial;
    this.hostState = {
      roomCode: params.roomCode, shareUrl: params.shareUrl,
      omittedAssetsCount: params.omittedAssetsCount ?? 0,
      peerConnected: params.peerConnected ?? false,
      status: params.status ?? 'connecting', qrDataUrl: '',
    };
    this.attachListeners();
    const shareUrl = params.shareUrl;
    if (RealtimeClient.isConfigured() && shareUrl) {
      try { this.hostState.qrDataUrl = await QRCode.toDataURL(shareUrl, { width: 220, margin: 1 }); }
      catch { this.hostState.qrDataUrl = ''; }
      if (serial !== this.openSerial || !this.isOpen || this.mode !== 'host') return;
    }
    this.render();
  }

  public openJoinModal(params: RealtimeJoinModalParams = {}): void {
    this.detachListeners();
    this.mode = 'join';
    this.isOpen = true;
    this.isJoining = false;
    this.openSerial += 1;
    this.hostState = null;
    this.joinInitialCode = normalizeRoomCode(params.initialCode ?? '').slice(0, 6);
    this.attachListeners();
    this.render();
  }

  /** ホストモーダルの状態表示だけを更新する（QR・コピー結果は再描画しない）。 */
  public updateHostState(update: RealtimeHostStateUpdate): void {
    if (!this.isOpen || this.mode !== 'host' || !this.hostState) return;
    if (update.status !== undefined) this.hostState.status = update.status;
    if (update.peerConnected !== undefined) this.hostState.peerConnected = update.peerConnected;
    if (update.omittedAssetsCount !== undefined) this.hostState.omittedAssetsCount = update.omittedAssetsCount;
    const statusEl = this.hostEl.querySelector<HTMLElement>('[data-host-status]');
    if (statusEl) statusEl.textContent = resolveHostStatusText(this.hostState.peerConnected, this.hostState.status);
    const noteEl = this.hostEl.querySelector<HTMLElement>('[data-omitted-note]');
    if (noteEl) noteEl.classList.toggle('hidden', this.hostState.omittedAssetsCount <= 0);
  }

  public close(): void {
    this.openSerial += 1;
    this.isOpen = false;
    this.mode = null;
    this.isJoining = false;
    this.detachListeners();
    this.hostEl.classList.add('hidden');
    this.hostEl.innerHTML = '';
  }
  public destroy(): void { this.close(); }

  private attachListeners(): void {
    this.hostEl.addEventListener('click', this.handleClick);
    this.hostEl.addEventListener('submit', this.handleSubmit);
    this.hostEl.addEventListener('input', this.handleInput);
    this.hostEl.addEventListener('keydown', this.handleHostKeyDown);
    document.addEventListener('keydown', this.handleEscapeKeyDown);
    window.addEventListener('keydown', this.handleEscapeKeyDown);
  }
  private detachListeners(): void {
    this.hostEl.removeEventListener('click', this.handleClick);
    this.hostEl.removeEventListener('submit', this.handleSubmit);
    this.hostEl.removeEventListener('input', this.handleInput);
    this.hostEl.removeEventListener('keydown', this.handleHostKeyDown);
    document.removeEventListener('keydown', this.handleEscapeKeyDown);
    window.removeEventListener('keydown', this.handleEscapeKeyDown);
  }
  private dismiss(): void {
    if (this.isJoining || !this.isOpen) return;
    this.callbacks.onClose?.();
    if (this.isOpen) this.close();
  }
  private endShare(): void {
    if (this.isJoining) return;
    try { this.callbacks.onEndShare?.(); } finally { this.close(); }
  }

  private render(): void {
    if (!this.isOpen || !this.mode) {
      this.hostEl.classList.add('hidden');
      this.hostEl.innerHTML = '';
      return;
    }
    this.hostEl.classList.remove('hidden');
    this.hostEl.innerHTML = this.mode === 'host' ? this.renderHostHtml() : this.renderJoinHtml();
    if (this.mode === 'join') this.hostEl.querySelector<HTMLInputElement>('[data-join-code-input]')?.focus();
  }

  private renderShell(heading: string, body: string): string {
    return `
      <div class="fixed inset-0 z-50 bg-slate-950/50 flex items-center justify-center p-4" data-realtime-backdrop>
        <div class="cn-popover w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-2xl border shadow-2xl" style="background-color: var(--cn-surface-solid, #ffffff); border-color: var(--cn-border, #e2e8f0); color: var(--cn-text, #0f172a);" role="dialog" aria-modal="true" aria-label="${escapeHtml(heading)}">
          <div class="px-5 pt-5 flex items-start justify-between gap-3">
            <h2 class="text-base font-semibold">${escapeHtml(heading)}</h2>
            <button type="button" data-close-realtime aria-label="閉じる" class="cn-btn transition-colors duration-200 w-8 h-8 shrink-0 rounded-lg flex items-center justify-center text-sm" style="color: var(--cn-text-muted, #475569);">✕</button>
          </div>
          <div class="px-5 py-4">${body}</div>
        </div>
      </div>`;
  }

  private renderHostHtml(): string {
    const state = this.hostState;
    if (!state) return '';
    const { roomCode, shareUrl, omittedAssetsCount } = state;
    if (!RealtimeClient.isConfigured()) {
      return this.renderShell('リアルタイム共有', `<p class="text-sm leading-relaxed" style="color: var(--cn-text-muted, #475569);">リアルタイム共有を使うには、同期サーバーのURL（VITE_SYNC_API_BASE）が設定されていません。設定後に再読み込みしてください。</p>`);
    }
    const statusText = resolveHostStatusText(state.peerConnected, state.status);
    const body = `
      <p data-host-status aria-live="polite" class="text-sm leading-relaxed" style="color: var(--cn-text-muted, #475569);">${escapeHtml(statusText)}</p>
      <div class="mt-4 text-center"><div class="text-2xl font-semibold tabular-nums" style="font-variant-numeric: tabular-nums; letter-spacing: 0.35em; text-indent: 0.35em;">${escapeHtml(formatRoomCode(roomCode))}</div></div>
      ${state.qrDataUrl ? `<div class="mt-5 flex justify-center"><div class="rounded-lg" style="background-color: #ffffff; padding: 12px;"><img src="${escapeHtml(state.qrDataUrl)}" alt="共有URLのQRコード" width="220" height="220" class="block" style="width: 220px; height: 220px;" /></div></div>` : ''}
      <button type="button" data-copy-share class="cn-btn transition-colors duration-200 mt-5 w-full h-11 rounded-xl text-sm font-medium" style="background-color: var(--cn-active-bg, #0f172a); color: var(--cn-active-text, #ffffff);">接続URLをコピー</button>
      <p data-copy-feedback aria-live="polite" class="mt-2 text-sm leading-relaxed opacity-0 motion-safe:transition-opacity duration-200" style="color: var(--cn-text-muted, #475569);"></p>
      <div data-copy-fallback class="${state.qrDataUrl ? 'hidden ' : ''}mt-3"><input type="text" readonly data-share-url-input value="${escapeHtml(shareUrl)}" aria-label="接続URL" class="w-full h-10 px-3 rounded-xl border text-sm" style="border-color: var(--cn-border, #e2e8f0); background-color: transparent; color: var(--cn-text, #0f172a); font-variant-numeric: tabular-nums;" /></div>
      <p data-omitted-note class="${omittedAssetsCount > 0 ? '' : 'hidden '}mt-3 text-sm leading-relaxed" style="color: var(--cn-text-muted, #475569);">画像・PDFはこの共有では同期されません</p>
      <div class="mt-5 pt-4 border-t" style="border-color: var(--cn-border, #e2e8f0);"><button type="button" data-end-share class="cn-btn transition-colors duration-200 text-sm font-medium" style="${DANGER_TEXT_STYLE}">共有を終了</button></div>`;
    return this.renderShell('リアルタイム共有', body);
  }

  private renderJoinHtml(): string {
    if (!RealtimeClient.isConfigured()) {
      return this.renderShell('共有コードで参加', `<p class="text-sm leading-relaxed" style="color: var(--cn-text-muted, #475569);">参加するには、同期サーバーのURL（VITE_SYNC_API_BASE）が設定されていません。設定後に再読み込みしてください。</p>`);
    }
    const body = `
      <form data-join-form novalidate>
        <label for="realtime-join-code" class="block text-sm font-medium">共有コード</label>
        <input id="realtime-join-code" data-join-code-input type="text" value="${escapeHtml(this.joinInitialCode)}" placeholder="ABCDEF" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-describedby="realtime-join-error" class="mt-2 w-full h-12 px-3 rounded-xl border text-center text-lg font-semibold uppercase" style="border-color: var(--cn-border, #e2e8f0); background-color: transparent; color: var(--cn-text, #0f172a); font-variant-numeric: tabular-nums; letter-spacing: 0.3em; text-indent: 0.3em;" />
        <p id="realtime-join-error" data-join-error role="alert" class="hidden mt-2 text-sm leading-relaxed" style="${DANGER_TEXT_STYLE}"></p>
        <button type="submit" data-join-submit class="cn-btn transition-colors duration-200 mt-4 w-full h-11 rounded-xl text-sm font-medium disabled:opacity-50" style="background-color: var(--cn-active-bg, #0f172a); color: var(--cn-active-text, #ffffff);">参加する</button>
      </form>`;
    return this.renderShell('共有コードで参加', body);
  }

  private async copyShareUrl(): Promise<void> {
    if (this.mode !== 'host' || !this.hostState) return;
    const feedback = this.hostEl.querySelector<HTMLElement>('[data-copy-feedback]');
    const fallback = this.hostEl.querySelector<HTMLElement>('[data-copy-fallback]');
    const input = this.hostEl.querySelector<HTMLInputElement>('[data-share-url-input]');
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) throw new Error('Clipboard API is unavailable');
      await navigator.clipboard.writeText(this.hostState.shareUrl);
      fallback?.classList.add('hidden');
      if (feedback) { feedback.textContent = 'コピーしました'; feedback.classList.remove('opacity-0'); }
    } catch {
      fallback?.classList.remove('hidden');
      if (input) {
        input.focus();
        input.select();
        try { input.setSelectionRange(0, input.value.length); } catch { /* 選択範囲を設定できない環境があるため無視する。 */ }
      }
      if (feedback) { feedback.textContent = '自動コピーができませんでした。表示されたURLを選択してコピーしてください。'; feedback.classList.remove('opacity-0'); }
    }
  }

  private async submitJoin(): Promise<void> {
    if (this.isJoining || this.mode !== 'join') return;
    const input = this.hostEl.querySelector<HTMLInputElement>('[data-join-code-input]');
    const button = this.hostEl.querySelector<HTMLButtonElement>('[data-join-submit]');
    const onJoin = this.callbacks.onJoin;
    if (!input || !button || !onJoin) return;
    const roomCode = normalizeRoomCode(input.value).slice(0, 6);
    if (roomCode.length !== 6) { this.showJoinError('6文字の共有コードを入力してください。'); input.focus(); return; }
    this.hideJoinError();
    this.isJoining = true;
    button.disabled = true;
    input.disabled = true;
    button.textContent = '確認中...';
    try {
      await onJoin(roomCode);
      this.isJoining = false;
      this.dismiss();
    } catch (error) {
      this.isJoining = false;
      if (!this.isOpen) return;
      button.disabled = false;
      button.textContent = '参加する';
      input.disabled = false;
      this.showJoinError(resolveJoinErrorMessage(error));
      input.focus();
    }
  }

  private showJoinError(message: string): void {
    const errorEl = this.hostEl.querySelector<HTMLElement>('[data-join-error]');
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.classList.remove('hidden');
  }
  private hideJoinError(): void {
    const errorEl = this.hostEl.querySelector<HTMLElement>('[data-join-error]');
    if (!errorEl) return;
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }
}
