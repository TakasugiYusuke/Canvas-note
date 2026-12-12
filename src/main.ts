import './style.css';
import {
  createAutoSaver,
  createNotebook,
  deleteNotebook,
  getNotebook,
  listAllNotebooks,
  requestPersistentStorage,
  saveNotebook,
} from './storage/db';
import type {
  BackgroundSettings,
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
 * IndexedDB への自動保存と永続ストレージ要求を管理する。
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

async function openHome(): Promise<void> {
  await autoSaver.flush();
  unmountCurrentView();

  const notebooks = await listAllNotebooks();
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
    },
    notebooks,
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
  const notebooks = await listAllNotebooks();
  activeHomeView?.updateNotebooks(notebooks);
}

async function handleDeleteNotebook(id: string): Promise<void> {
  await deleteNotebook(id);
  const notebooks = await listAllNotebooks();
  activeHomeView?.updateNotebooks(notebooks);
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
