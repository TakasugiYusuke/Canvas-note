import './style.css';
import {
  createAutoSaver,
  createFolder,
  createNotebook,
  deleteFolderMoveChildrenToRoot,
  deleteNotebook,
  getNotebook,
  listAllFolders,
  listAllNotebooks,
  moveNotebookToFolder,
  requestPersistentStorage,
  saveFolder,
  saveNotebook,
  toggleNotebookFavorite,
  updateNotebook,
  updateNotebookCover,
} from './storage/db';
import { SyncEngine, type SyncStateSnapshot } from './sync/syncEngine';
import { normalizeRoomCode, RealtimeClient } from './realtime/realtimeClient';
import {
  createEmptyNotebook,
  DEFAULT_GRID_SIZE,
  type BackgroundSettings,
  type Folder,
  type Notebook,
  type NotebookCover,
  type NotebookMode,
  type PageOrientation,
  type PageSizePreset,
} from './types/note';
import { CanvasView } from './ui/canvasView';
import { HomeView, type HomeSyncBadge } from './ui/home';
import { RealtimeModal } from './ui/realtimeModal';
import { SyncModal } from './ui/syncModal';

/**
 * CanvasNote エントリポイント
 * ホーム画面（HomeView）と2枚Canvas描画画面（CanvasView）を切り替え、
 * IndexedDB への自動保存・フォルダ管理・Googleドライブ差分同期を統括する。
 */

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app element not found');
}
const appRoot: HTMLElement = root;

// 同期モーダル用ホスト（HomeView の再描画に巻き込まれないよう独立マウント）
const syncModalHost = document.createElement('div');
syncModalHost.className = 'hidden';
document.body.appendChild(syncModalHost);

// リアルタイム参加モーダル用ホスト（ホーム画面にモーダルHTMLを持たせないため独立マウント）
const realtimeModalHost = document.createElement('div');
realtimeModalHost.className = 'hidden';
document.body.appendChild(realtimeModalHost);

let activeHomeView: HomeView | null = null;
let activeCanvasView: CanvasView | null = null;
// 高速な連打ナビゲーションで古い画面が後からマウントされるのを防ぐ世代カウンタ
let navGeneration = 0;

function toSyncBadge(snapshot: SyncStateSnapshot): HomeSyncBadge {
  switch (snapshot.status) {
    case 'syncing':
      return { status: 'syncing', label: '同期中...' };
    case 'synced':
      return { status: 'synced', label: 'Drive同期済み' };
    case 'offline':
      return { status: 'offline', label: 'オフライン' };
    case 'error':
      return { status: 'error', label: '同期エラー' };
    case 'idle':
      return { status: 'idle', label: 'Drive連携中' };
    default:
      return { status: 'disconnected', label: 'Drive同期' };
  }
}

const syncEngine = new SyncEngine({
  onStateChange: (snapshot) => {
    activeHomeView?.updateSyncBadge(toSyncBadge(snapshot));
    syncModal.updateSnapshot(snapshot);
  },
  onDataChanged: () => {
    void refreshHomeData().catch((err) => console.error('[CanvasNote]', err));
  },
});

const syncModal = new SyncModal(syncModalHost, syncEngine.getSnapshot(), {
  onClose: () => syncModal.close(),
  onConnectAndSync: () => {
    void syncEngine.connectAndSync().catch((err) => console.error('[CanvasNote]', err));
  },
  onSyncNow: () => {
    void syncEngine.syncNow({ interactive: true }).catch((err) => console.error('[CanvasNote]', err));
  },
  onDisconnect: () => {
    syncEngine.disconnect();
  },
  onToggleAutoSync: (enabled) => {
    syncEngine.setAutoSyncEnabled(enabled);
  },
  onBackupRestored: () => {
    void refreshHomeData().catch((err) => console.error('[CanvasNote]', err));
  },
});

/** 画面遷移（一覧⇔別ノート）をまたいでホストのリアルタイム共有を維持する共通クライアント */
const sharedRealtimeClient = new RealtimeClient();

const realtimeJoinModal = new RealtimeModal(realtimeModalHost, {
  onJoin: (roomCode) => joinRealtimeRoom(roomCode),
});

function openJoinRealtimeModal(initialCode?: string): void {
  realtimeJoinModal.openJoinModal({ initialCode });
}

/** ゲスト参加フロー：存在・空き枠を確認し、一時ノートでキャンバスを開く（保存は昇格操作まで行わない）。 */
async function joinRealtimeRoom(rawCode: string): Promise<void> {
  const code = normalizeRoomCode(rawCode);
  const prevState = sharedRealtimeClient.getState();
  if (prevState.status !== 'idle' && prevState.status !== 'disconnected') {
    sharedRealtimeClient.disconnect();
  }
  const status = await sharedRealtimeClient.checkRoom(code);
  if (!status.exists) throw new Error('共有コードが見つかりませんでした。');
  if (!status.joinable) throw new Error('この共有は定員に達しています。');

  // スナップショット受信まで CanvasView を即時表示するための最小限のプレースホルダ
  const placeholderNotebook = createEmptyNotebook({ title: '共有ノート', mode: 'infinite' });
  try {
    await sharedRealtimeClient.connectAsGuest(code);
    sharedRealtimeClient.send({ type: 'request_snapshot' });
    openCanvas(placeholderNotebook, { isEphemeral: true, realtimeClient: sharedRealtimeClient });
  } catch (error) {
    sharedRealtimeClient.disconnect();
    throw error;
  }
}

const autoSaver = createAutoSaver(350, {
  onSaving: () => {
    activeCanvasView?.setSaveStatus('saving');
  },
  onSaved: () => {
    activeCanvasView?.setSaveStatus('saved');
    syncEngine.notifyLocalChange();
  },
  onError: (err) => {
    console.error('[CanvasNote] Auto-save failed:', err);
    activeCanvasView?.setSaveStatus('error');
  },
});

function unmountCurrentView(): void {
  if (activeHomeView) {
    activeHomeView.destroy();
    activeHomeView = null;
  }
  if (activeCanvasView) {
    activeCanvasView.destroy();
    activeCanvasView = null;
  }
}

async function refreshHomeData(): Promise<void> {
  if (!activeHomeView) return;
  const [notebooks, folders] = await Promise.all([listAllNotebooks(), listAllFolders()]);
  activeHomeView.updateData(notebooks, folders);
}

/** ホーム画面の変更操作を共通処理する（保存 → 同期通知 → 一覧再読込。失敗時はログのみ） */
function runHomeMutation(action: () => Promise<unknown>): void {
  const execute = async (): Promise<void> => {
    await action();
    syncEngine.notifyLocalChange();
    await refreshHomeData();
  };
  void execute().catch((err) => console.error('[CanvasNote]', err));
}

async function openHome(): Promise<void> {
  const generation = ++navGeneration;
  await autoSaver.flush();
  if (generation !== navGeneration) return;
  // ノート編集からホームへ戻った区切りで未同期差分を省電力送信
  syncEngine.flushIfDirty();
  // ゲスト参加中に一覧へ戻る場合は一時セッションを切断する（ホスト共有は別ノート切替のため維持）
  if (sharedRealtimeClient.getState().role === 'guest') {
    sharedRealtimeClient.disconnect();
  }
  unmountCurrentView();

  const [notebooks, folders] = await Promise.all([listAllNotebooks(), listAllFolders()]);
  if (generation !== navGeneration) return;
  activeHomeView = new HomeView(
    appRoot,
    {
      onOpenNotebook: (id) => {
        void openNotebookById(id).catch((err) => console.error('[CanvasNote]', err));
      },
      onCreateNotebook: (options) => {
        void handleCreateNotebook(options).catch((err) => console.error('[CanvasNote]', err));
      },
      onRenameNotebook: (id, nextTitle) => {
        void handleRenameNotebook(id, nextTitle).catch((err) => console.error('[CanvasNote]', err));
      },
      onDeleteNotebook: (id) => {
        void handleDeleteNotebook(id).catch((err) => console.error('[CanvasNote]', err));
      },
      onToggleFavorite: (id) => {
        void handleToggleFavorite(id).catch((err) => console.error('[CanvasNote]', err));
      },
      onMoveNotebook: (id, folderId) => {
        void handleMoveNotebook(id, folderId).catch((err) => console.error('[CanvasNote]', err));
      },
      onUpdateCover: (id, cover) => {
        void handleUpdateCover(id, cover).catch((err) => console.error('[CanvasNote]', err));
      },
      onCreateFolder: (options) => {
        void handleCreateFolder(options).catch((err) => console.error('[CanvasNote]', err));
      },
      onUpdateFolder: (folder) => {
        void handleUpdateFolder(folder).catch((err) => console.error('[CanvasNote]', err));
      },
      onDeleteFolder: (folderId) => {
        void handleDeleteFolder(folderId).catch((err) => console.error('[CanvasNote]', err));
      },
      onOpenSyncModal: () => {
        syncModal.open(syncEngine.getSnapshot());
      },
      onJoinRealtimeSession: () => openJoinRealtimeModal(),
    },
    notebooks,
    folders,
    toSyncBadge(syncEngine.getSnapshot()),
  );
}

async function openNotebookById(id: string): Promise<void> {
  const generation = ++navGeneration;
  const notebook = await getNotebook(id);
  if (generation !== navGeneration) return;
  if (!notebook) {
    await openHome();
    return;
  }
  openCanvas(notebook);
}

function openCanvas(
  notebook: Notebook,
  options?: { isEphemeral?: boolean; realtimeClient?: RealtimeClient },
): void {
  let isEphemeral = options?.isEphemeral ?? false;
  unmountCurrentView();

  activeCanvasView = new CanvasView(
    appRoot,
    notebook,
    {
      onBackHome: () => {
        void openHome().catch((err) => console.error('[CanvasNote]', err));
      },
      onNotebookChange: (updated) => {
        // 一時セッション中は IndexedDB を汚染しないよう自動保存へ渡さない
        if (isEphemeral) return;
        activeCanvasView?.setSaveStatus('saving');
        autoSaver.schedule(updated);
      },
    },
    {
      isEphemeral,
      realtimeClient: options?.realtimeClient ?? sharedRealtimeClient,
      onSaveEphemeral: isEphemeral
        ? async (updated) => {
            await saveNotebook(updated);
            isEphemeral = false;
            syncEngine.notifyLocalChange();
            activeCanvasView?.setSaveStatus('saved');
          }
        : undefined,
    },
  );
}

async function handleCreateNotebook(options: {
  title: string;
  mode: NotebookMode;
  background: BackgroundSettings;
  cover: NotebookCover;
  folderId: string | null;
  pageSizePreset?: PageSizePreset;
  pageOrientation?: PageOrientation;
}): Promise<void> {
  const created = await createNotebook(options);
  syncEngine.notifyLocalChange();
  openCanvas(created);
}

async function handleRenameNotebook(id: string, nextTitle: string): Promise<void> {
  runHomeMutation(() => updateNotebook(id, (current) => ({ ...current, title: nextTitle })));
}

async function handleDeleteNotebook(id: string): Promise<void> {
  runHomeMutation(() => deleteNotebook(id));
}

async function handleToggleFavorite(id: string): Promise<void> {
  runHomeMutation(() => toggleNotebookFavorite(id));
}

async function handleMoveNotebook(id: string, folderId: string | null): Promise<void> {
  runHomeMutation(() => moveNotebookToFolder(id, folderId));
}

async function handleUpdateCover(id: string, cover: NotebookCover): Promise<void> {
  runHomeMutation(() => updateNotebookCover(id, cover));
}

async function handleCreateFolder(options: {
  name: string;
  parentId: string | null;
  color: string;
}): Promise<void> {
  runHomeMutation(() => createFolder(options));
}

async function handleUpdateFolder(folder: Folder): Promise<void> {
  runHomeMutation(() => saveFolder(folder));
}

async function handleDeleteFolder(folderId: string): Promise<void> {
  runHomeMutation(() => deleteFolderMoveChildrenToRoot(folderId));
}

async function bootstrap(): Promise<void> {
  void requestPersistentStorage().catch((err) => console.error('[CanvasNote]', err));

  // ?join=XXXXXX の共有リンクで起動した場合は、リロード時の誤再実行を防ぐため先にクエリを除去する
  const joinCode = normalizeRoomCode(
    new URLSearchParams(window.location.search).get('join') ?? '',
  );
  if (joinCode) {
    window.history.replaceState({}, '', window.location.pathname + window.location.hash);
  }

  const existing = await listAllNotebooks();
  if (existing.length === 0) {
    await createNotebook({
      title: 'はじめてのCanvasNote',
      mode: 'infinite',
      background: { theme: 'white', pattern: 'grid', gridSize: DEFAULT_GRID_SIZE },
    });
  }

  await openHome();

  if (joinCode) {
    if (RealtimeClient.isConfigured()) {
      try {
        await joinRealtimeRoom(joinCode);
      } catch {
        openJoinRealtimeModal(joinCode);
      }
    } else {
      openJoinRealtimeModal(joinCode);
    }
  }

  // 起動時自動同期（連携済み＆オンライン時のみサイレント実行）
  const snap = syncEngine.getSnapshot();
  if (snap.linked && snap.autoSyncEnabled && navigator.onLine) {
    void syncEngine.syncNow({ interactive: false }).catch((err) => console.error('[CanvasNote]', err));
  }
}

window.addEventListener('beforeunload', () => {
  void autoSaver.flush().catch((err) => console.error('[CanvasNote]', err));
});

window.addEventListener('pagehide', () => {
  void autoSaver.flush().catch((err) => console.error('[CanvasNote]', err));
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    void autoSaver.flush().catch((err) => console.error('[CanvasNote]', err));
  }
});

void bootstrap().catch((err) => console.error('[CanvasNote]', err));
