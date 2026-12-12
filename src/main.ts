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
import { HomeView } from './ui/home';

/**
 * CanvasNote エントリポイント
 * ホーム画面（HomeView）と2枚Canvas描画画面（CanvasView）を切り替え、
 * IndexedDB への自動保存・フォルダ管理・永続ストレージ要求を管理する。
 */

const root = document.getElementById('app');
if (!root) {
  throw new Error('#app element not found');
}

let activeHomeView: HomeView | null = null;
let activeCanvasView: CanvasView | null = null;

const autoSaver = createAutoSaver(350, {
  onSaving: () => {
    activeCanvasView?.setSaveStatus('saving');
  },
  onSaved: () => {
    activeCanvasView?.setSaveStatus('saved');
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
  const [notebooks, folders] = await Promise.all([listAllNotebooks(), listAllFolders()]);
  activeHomeView?.updateData(notebooks, folders);
}

async function openHome(): Promise<void> {
  await autoSaver.flush();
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
    },
    notebooks,
    folders,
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
  openCanvas(created);
}

async function handleRenameNotebook(id: string, nextTitle: string): Promise<void> {
  const target = await getNotebook(id);
  if (!target) return;
  await saveNotebook({ ...target, title: nextTitle });
  await refreshHomeData();
}

async function handleDeleteNotebook(id: string): Promise<void> {
  await deleteNotebook(id);
  await refreshHomeData();
}

async function handleToggleFavorite(id: string): Promise<void> {
  await toggleNotebookFavorite(id);
  await refreshHomeData();
}

async function handleMoveNotebook(id: string, folderId: string | null): Promise<void> {
  await moveNotebookToFolder(id, folderId);
  await refreshHomeData();
}

async function handleUpdateCover(id: string, cover: NotebookCover): Promise<void> {
  await updateNotebookCover(id, cover);
  await refreshHomeData();
}

async function handleCreateFolder(options: {
  name: string;
  parentId: string | null;
  color: string;
}): Promise<void> {
  await createFolder(options);
  await refreshHomeData();
}

async function handleUpdateFolder(folder: Folder): Promise<void> {
  await saveFolder(folder);
  await refreshHomeData();
}

async function handleDeleteFolder(folderId: string): Promise<void> {
  await deleteFolderMoveChildrenToRoot(folderId);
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
}

window.addEventListener('beforeunload', () => {
  void autoSaver.flush();
});

void bootstrap();
