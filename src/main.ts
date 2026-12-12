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
  updateNotebookCover,
} from './storage/db';
import { SyncEngine, type SyncStateSnapshot } from './sync/syncEngine';
import type {
  BackgroundSettings,
  Folder,
  Notebook,
  NotebookCover,
  NotebookMode,
  PageOrientation,
  PageSizePreset,
} from './types/note';
import { CanvasView } from './ui/canvasView';
import { HomeView, type HomeSyncBadge } from './ui/home';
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

// 同期モーダル用ホスト（HomeView の再描画に巻き込まれないよう独立マウント）
const syncModalHost = document.createElement('div');
syncModalHost.className = 'hidden';
document.body.appendChild(syncModalHost);

let activeHomeView: HomeView | null = null;
let activeCanvasView: CanvasView | null = null;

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
    void refreshHomeData();
  },
});

const syncModal = new SyncModal(syncModalHost, syncEngine.getSnapshot(), {
  onClose: () => syncModal.close(),
  onConnectAndSync: () => {
    void syncEngine.connectAndSync();
  },
  onSyncNow: () => {
    void syncEngine.syncNow({ interactive: true });
  },
  onDisconnect: () => {
    syncEngine.disconnect();
  },
  onToggleAutoSync: (enabled) => {
    syncEngine.setAutoSyncEnabled(enabled);
  },
  onBackupRestored: () => {
    void refreshHomeData();
  },
});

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

async function openHome(): Promise<void> {
  await autoSaver.flush();
  // ノート編集からホームへ戻った区切りで未同期差分を省電力送信
  syncEngine.flushIfDirty();
  unmountCurrentView();

  const [notebooks, folders] = await Promise.all([listAllNotebooks(), listAllFolders()]);
  activeHomeView = new HomeView(
    root!,
    {
      onOpenNotebook: (id) => {
        void openNotebookById(id);
      },
      onCreateNotebook: (options) => {
        void handleCreateNotebook(options);
      },
      onRenameNotebook: (id, nextTitle) => {
        void handleRenameNotebook(id, nextTitle);
      },
      onDeleteNotebook: (id) => {
        void handleDeleteNotebook(id);
      },
      onToggleFavorite: (id) => {
        void handleToggleFavorite(id);
      },
      onMoveNotebook: (id, folderId) => {
        void handleMoveNotebook(id, folderId);
      },
      onUpdateCover: (id, cover) => {
        void handleUpdateCover(id, cover);
      },
      onCreateFolder: (options) => {
        void handleCreateFolder(options);
      },
      onUpdateFolder: (folder) => {
        void handleUpdateFolder(folder);
      },
      onDeleteFolder: (folderId) => {
        void handleDeleteFolder(folderId);
      },
      onOpenSyncModal: () => {
        syncModal.open(syncEngine.getSnapshot());
      },
    },
    notebooks,
    folders,
    toSyncBadge(syncEngine.getSnapshot()),
  );
}

async function openNotebookById(id: string): Promise<void> {
  const notebook = await getNotebook(id);
  if (!notebook) {
    await openHome();
    return;
  }
  openCanvas(notebook);
}

function openCanvas(notebook: Notebook): void {
  unmountCurrentView();

  activeCanvasView = new CanvasView(root!, notebook, {
    onBackHome: () => {
      void openHome();
    },
    onNotebookChange: (updated) => {
      activeCanvasView?.setSaveStatus('saving');
      autoSaver.schedule(updated);
    },
  });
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
  const target = await getNotebook(id);
  if (!target) return;
  await saveNotebook({ ...target, title: nextTitle });
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleDeleteNotebook(id: string): Promise<void> {
  await deleteNotebook(id);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleToggleFavorite(id: string): Promise<void> {
  await toggleNotebookFavorite(id);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleMoveNotebook(id: string, folderId: string | null): Promise<void> {
  await moveNotebookToFolder(id, folderId);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleUpdateCover(id: string, cover: NotebookCover): Promise<void> {
  await updateNotebookCover(id, cover);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleCreateFolder(options: {
  name: string;
  parentId: string | null;
  color: string;
}): Promise<void> {
  await createFolder(options);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleUpdateFolder(folder: Folder): Promise<void> {
  await saveFolder(folder);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function handleDeleteFolder(folderId: string): Promise<void> {
  await deleteFolderMoveChildrenToRoot(folderId);
  syncEngine.notifyLocalChange();
  await refreshHomeData();
}

async function bootstrap(): Promise<void> {
  void requestPersistentStorage();

  const existing = await listAllNotebooks();
  if (existing.length === 0) {
    await createNotebook({
      title: 'はじめてのCanvasNote',
      mode: 'infinite',
      background: { theme: 'white', pattern: 'grid', gridSize: 32 },
    });
  }

  await openHome();

  // 起動時自動同期（連携済み＆オンライン時のみサイレント実行）
  const snap = syncEngine.getSnapshot();
  if (snap.linked && snap.autoSyncEnabled && navigator.onLine) {
    void syncEngine.syncNow({ interactive: false });
  }
}

window.addEventListener('beforeunload', () => {
  void autoSaver.flush();
});

void bootstrap();
