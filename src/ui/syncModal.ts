import { getGoogleClientId, setCustomGoogleClientId } from '../sync/googleAuth';
import {
  exportLocalBackupJson,
  importLocalBackupJson,
  type SyncStateSnapshot,
} from '../sync/syncEngine';
import { escapeHtml } from './domUtils';

export type MessageTone = 'success' | 'error' | 'info';

export interface SyncModalCallbacks {
  onClose: () => void;
  onConnectAndSync: () => void;
  onSyncNow: () => void;
  onDisconnect: () => void;
  onToggleAutoSync: (enabled: boolean) => void;
  onBackupRestored: () => void;
}

function formatSyncTime(ms: number | null): string {
  if (!ms) return '未同期';
  return new Date(ms).toLocaleString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Googleドライブ同期・省電力設定・ローカルJSONバックアップモーダル（Task 9）
 */
export class SyncModal {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: SyncModalCallbacks;

  private isOpen = false;
  private snapshot: SyncStateSnapshot;
  private backupMessage = '';
  private messageTone: MessageTone = 'info';

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.key !== 'Escape') return;
    event.stopPropagation();
    this.callbacks.onClose();
    if (this.isOpen) this.close();
  };

  constructor(
    hostEl: HTMLElement,
    initialSnapshot: SyncStateSnapshot,
    callbacks: SyncModalCallbacks,
  ) {
    this.hostEl = hostEl;
    this.snapshot = initialSnapshot;
    this.callbacks = callbacks;
  }

  public open(snapshot: SyncStateSnapshot): void {
    this.isOpen = true;
    document.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keydown', this.handleKeyDown);
    this.snapshot = snapshot;
    this.setBackupMessage('', 'info');
    this.render();
  }

  public close(): void {
    this.isOpen = false;
    document.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keydown', this.handleKeyDown);
    this.hostEl.classList.add('hidden');
    this.hostEl.innerHTML = '';
  }

  public destroy(): void {
    this.close();
  }

  private setBackupMessage(message: string, tone: MessageTone): void {
    this.backupMessage = message;
    this.messageTone = tone;
  }

  public updateSnapshot(snapshot: SyncStateSnapshot): void {
    this.snapshot = snapshot;
    if (this.isOpen) {
      this.render();
    }
  }

  private render(): void {
    if (!this.isOpen) {
      this.hostEl.classList.add('hidden');
      this.hostEl.innerHTML = '';
      return;
    }

    this.hostEl.classList.remove('hidden');
    const s = this.snapshot;
    const clientId = getGoogleClientId();
    const isSyncing = s.status === 'syncing';
    const isOffline = s.status === 'offline';
    const hasClientId = clientId.length > 0;
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

    const statusLabel =
      s.status === 'synced'
        ? '同期済み'
        : s.status === 'syncing'
          ? '同期中...'
          : s.status === 'offline'
            ? 'オフライン（ローカル動作中）'
            : s.status === 'error'
              ? '同期エラー'
              : s.linked
                ? '連携済み（待機中）'
                : hasClientId
                  ? '準備完了（未連携）'
                  : '初回セットアップが必要';

    const backupMessageClass =
      this.messageTone === 'error'
        ? 'text-rose-600'
        : this.messageTone === 'success'
          ? 'text-emerald-700'
          : '';
    const backupMessageStyle =
      this.messageTone === 'info' ? ' style="color: var(--cn-text-muted, #64748b);"' : '';

    this.hostEl.innerHTML = `
      <div class="fixed inset-0 z-50 bg-slate-950/50 flex items-center justify-center p-4" data-sync-backdrop>
        <div
          class="cn-popover w-full max-w-md max-h-[90dvh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
          style="background-color: var(--cn-surface-solid, #ffffff); border-color: var(--cn-border, #e2e8f0); color: var(--cn-text, #0f172a);"
          role="dialog"
          aria-modal="true"
          aria-label="Googleドライブ同期・バックアップ"
        >
          <div class="px-5 py-4 border-b border-slate-100 flex items-center justify-between shrink-0">
            <div>
              <h2 class="text-base font-semibold">Googleドライブ同期・バックアップ</h2>
              <p class="text-xs text-slate-500 mt-0.5">マイドライブ直下 CanvasNote/ へ差分同期</p>
            </div>
            <button
              type="button"
              data-close-sync
              aria-label="閉じる"
              class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100"
            >✕</button>
          </div>

          <div class="p-5 space-y-4 overflow-y-auto">
            <!-- ステータスカード -->
            <div class="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 space-y-2">
              <div class="flex items-center justify-between text-sm">
                <span class="text-slate-600">状態</span>
                <span class="font-semibold ${
                  s.status === 'error'
                    ? 'text-red-600'
                    : s.status === 'synced'
                      ? 'text-emerald-600'
                      : 'text-slate-900'
                }">${statusLabel}</span>
              </div>
              <div class="flex items-center justify-between text-xs text-slate-500">
                <span>最終同期</span>
                <span class="tabular-nums">${formatSyncTime(s.lastSyncAt)}</span>
              </div>
              ${
                s.lastSummary
                  ? `
                    <div class="text-xs text-slate-500 pt-1 border-t border-slate-200/70 tabular-nums">
                      送信 ${s.lastSummary.uploaded}件 / 受信 ${s.lastSummary.downloaded}件${
                        s.lastSummary.conflictsCreated > 0
                          ? ` / 競合コピー作成 ${s.lastSummary.conflictsCreated}件`
                          : ''
                      }
                    </div>
                  `
                  : ''
              }
              ${
                s.lastError
                  ? `<div class="text-xs text-red-600 pt-1 border-t border-slate-200/70">${escapeHtml(s.lastError)}</div>`
                  : ''
              }
            </div>

            <!-- 同期アクション -->
            <div class="flex items-center gap-2">
              ${
                s.linked
                  ? `
                    <button
                      type="button"
                      data-run-sync
                      ${isSyncing || isOffline ? 'disabled' : ''}
                      class="cn-btn flex-1 h-10 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium ${
                        isSyncing || isOffline ? 'opacity-50 cursor-not-allowed' : ''
                      }"
                    >${isSyncing ? '同期中...' : '今すぐ同期'}</button>
                    <button
                      type="button"
                      data-disconnect-sync
                      ${isSyncing ? 'disabled' : ''}
                      class="cn-btn h-10 px-3.5 rounded-xl border border-slate-300 text-sm text-slate-700 hover:bg-slate-50"
                    >連携解除</button>
                  `
                  : `
                    <button
                      type="button"
                      data-connect-sync
                      ${isSyncing || isOffline || !hasClientId ? 'disabled' : ''}
                      class="cn-btn w-full h-10 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium ${
                        isSyncing || isOffline || !hasClientId ? 'opacity-45 cursor-not-allowed' : ''
                      }"
                    >${
                      !hasClientId
                        ? '① 下の手順でクライアントIDを保存してください'
                        : isSyncing
                          ? '接続中...'
                          : 'Googleドライブと連携して同期'
                    }</button>
                  `
              }
            </div>

            <!-- 初回セットアップ手順＆クライアントID設定 -->
            <details class="pt-3 border-t border-slate-100 text-xs" ${!hasClientId ? 'open' : ''}>
              <summary class="cursor-pointer font-semibold text-slate-800 select-none flex items-center justify-between">
                <span>Google連携の初回セットアップ手順</span>
                <span class="px-1.5 py-0.5 rounded text-[11px] font-medium ${
                  hasClientId ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                }">${hasClientId ? '設定済み' : '未設定'}</span>
              </summary>
              <div class="mt-3 space-y-3">
                <ol class="space-y-2 text-slate-600 leading-relaxed list-decimal pl-4">
                  <li>
                    <a
                      href="https://console.cloud.google.com/apis/library/drive.googleapis.com"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-blue-600 underline font-medium"
                    >Google Drive API ページ</a>
                    でプロジェクトを選択（または新規作成）し、<strong>「有効にする」</strong>を押す。
                  </li>
                  <li>
                    <a
                      href="https://console.cloud.google.com/auth/overview"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-blue-600 underline font-medium"
                    >Google Auth Platform（概要）</a>
                    を開き、<strong>「開始」</strong>からアプリ名（CanvasNote）・メール・対象<strong>「外部」</strong>を入力して作成。
                  </li>
                  <li>
                    左メニュー<strong>「対象」</strong>→ テストユーザーの<strong>「+ Add users」</strong>に自分の Gmail を追加。
                  </li>
                  <li>
                    左メニュー<strong>「クライアント」</strong>→<strong>「+ クライアントを作成」</strong>→ 種類<strong>「ウェブ アプリケーション」</strong>を選び、<strong>「承認済みの JavaScript 生成元」</strong>に下のURLを追加（リダイレクトURIは空欄でOK）して作成：
                    <div class="mt-1 flex items-center gap-1.5">
                      <code class="flex-1 min-w-0 px-2 py-1 rounded bg-slate-100 text-slate-800 text-[11px] truncate">${escapeHtml(currentOrigin)}</code>
                      <button
                        type="button"
                        data-copy-origin="${escapeHtml(currentOrigin)}"
                        class="cn-btn px-2 py-1 rounded border border-slate-300 bg-white text-[11px] font-medium text-slate-700 hover:bg-slate-50 shrink-0"
                      >コピー</button>
                    </div>
                  </li>
                  <li>
                    発行された<strong>クライアント ID</strong>（シークレットは不要）を下に貼って「保存」→ 上の連携ボタンを押す（初回のみ「詳細」→「CanvasNoteに移動」で許可）。
                  </li>
                </ol>

                <form data-client-id-form class="flex items-center gap-1.5">
                  <input
                    type="text"
                    data-client-id-input
                    value="${escapeHtml(clientId)}"
                    placeholder="1234567890-xxxx.apps.googleusercontent.com"
                    class="flex-1 min-w-0 h-9 px-2.5 text-xs rounded-lg border border-slate-300 focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    class="cn-btn h-9 px-3.5 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 shrink-0"
                  >保存</button>
                </form>
                <p class="text-[11px] text-slate-500">
                  ※ GitHub リポジトリの Secrets に <code class="bg-slate-100 px-1 rounded">VITE_GOOGLE_CLIENT_ID</code> を登録しておくと、iPad/PC で毎回入力せず自動反映されます。
                </p>
              </div>
            </details>

            <!-- 省電力自動同期トグル -->
            <div class="pt-3 border-t border-slate-100 flex items-center justify-between gap-3">
              <div class="text-xs">
                <div class="font-medium text-slate-800">省電力自動同期</div>
                <div class="text-slate-500 mt-0.5">起動時・ホーム戻り時・編集30秒後のみ差分同期（描画中の連続通信なし）</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked="${s.autoSyncEnabled}"
                data-toggle-auto-sync
                class="cn-btn shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border ${
                  s.autoSyncEnabled
                    ? 'bg-slate-900 text-white border-transparent'
                    : 'bg-white text-slate-600 border-slate-300'
                }"
              >${s.autoSyncEnabled ? 'ON' : 'OFF'}</button>
            </div>

            <!-- オフラインでも使えるローカルJSONバックアップ -->
            <div class="pt-3 border-t border-slate-100 space-y-2">
              <div class="text-xs font-medium text-slate-700">ローカル完全バックアップ（オフライン対応）</div>
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-export-backup
                  class="cn-btn h-9 px-3 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >JSONを書き出す</button>
                <label class="cn-btn cursor-pointer h-9 px-3 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50 flex items-center justify-center">
                  <span>JSONから復元</span>
                  <input type="file" accept="application/json,.json" data-import-backup class="hidden" />
                </label>
              </div>
              ${
                this.backupMessage
                  ? `<div class="text-xs ${backupMessageClass}"${backupMessageStyle}>${escapeHtml(this.backupMessage)}</div>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `;

    this.bindEvents();
  }

  private bindEvents(): void {
    const el = this.hostEl;

    el.querySelector('[data-sync-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) this.callbacks.onClose();
    });
    el.querySelector('[data-close-sync]')?.addEventListener('click', () => {
      this.callbacks.onClose();
    });
    el.querySelector('[data-connect-sync]')?.addEventListener('click', () => {
      this.callbacks.onConnectAndSync();
    });
    el.querySelector('[data-run-sync]')?.addEventListener('click', () => {
      this.callbacks.onSyncNow();
    });
    el.querySelector('[data-disconnect-sync]')?.addEventListener('click', () => {
      this.callbacks.onDisconnect();
    });
    el.querySelector('[data-toggle-auto-sync]')?.addEventListener('click', () => {
      this.callbacks.onToggleAutoSync(!this.snapshot.autoSyncEnabled);
    });

    const copyOriginBtn = el.querySelector<HTMLButtonElement>('[data-copy-origin]');
    copyOriginBtn?.addEventListener('click', () => {
      const origin = copyOriginBtn.dataset.copyOrigin || '';
      if (!origin) return;
      const copyPromise = navigator.clipboard
        ? navigator.clipboard.writeText(origin)
        : Promise.reject(new Error('Clipboard API is unavailable'));
      void copyPromise
        .then(() => {
          this.setBackupMessage(`URL (${origin}) をコピーしました`, 'success');
          this.render();
        })
        .catch(() => {
          this.setBackupMessage('URLを手動でコピーしてください', 'error');
          this.render();
        });
    });

    const form = el.querySelector<HTMLFormElement>('[data-client-id-form]');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = form.querySelector<HTMLInputElement>('[data-client-id-input]');
      if (!input) return;
      const val = input.value.trim();
      if (val && !val.endsWith('.apps.googleusercontent.com')) {
        this.setBackupMessage(
          'クライアントIDは「xxxx.apps.googleusercontent.com」の形式で入力してください',
          'error',
        );
        this.render();
        return;
      }
      setCustomGoogleClientId(val);
      this.setBackupMessage(
        val
          ? 'クライアントIDを保存しました。上のボタンから連携できます。'
          : 'クライアントIDをクリアしました',
        val ? 'success' : 'info',
      );
      this.render();
    });

    el.querySelector('[data-export-backup]')?.addEventListener('click', () => {
      void exportLocalBackupJson()
        .then(() => {
          this.setBackupMessage('バックアップJSONを書き出しました', 'success');
          this.render();
        })
        .catch(() => {
          this.setBackupMessage('バックアップの書き出しに失敗しました', 'error');
          alert('バックアップの書き出しに失敗しました');
          this.render();
        });
    });

    const importInput = el.querySelector<HTMLInputElement>('[data-import-backup]');
    importInput?.addEventListener('change', () => {
      const file = importInput.files?.[0];
      importInput.value = '';
      if (!file) return;
      void importLocalBackupJson(file)
        .then((res) => {
          this.setBackupMessage(
            `復元完了: ノート ${res.notebooksRestored}冊 / フォルダ ${res.foldersRestored}件`,
            'success',
          );
          this.callbacks.onBackupRestored();
          this.render();
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'バックアップの復元に失敗しました';
          this.setBackupMessage(message, 'error');
          alert(message);
          this.render();
        });
    });
  }
}
