import './style.css';
import {
  createAutoSaver,
  createNotebook,
  deleteNotebook,
  getNotebook,
  listNotebooks,
  requestPersistentStorage,
  type StoragePersistenceStatus,
} from './storage/db';
import {
  computeStrokeBBox,
  generateId,
  type Notebook,
  type NotebookMode,
  type NotebookSummary,
  type Stroke,
  type StrokePoint,
} from './types/note';

/**
 * Task 1 動作確認用エントリポイント
 * IndexedDB へのノート作成・読込・自動保存・削除およびリロード後の復元を確認する。
 * Task 2 以降で本格的なキャンバスUIへ置き換える。
 */

interface AppState {
  persistence: StoragePersistenceStatus;
  summaries: NotebookSummary[];
  activeNotebook: Notebook | null;
  saveStatus: 'idle' | 'saving' | 'saved' | 'error';
}

const state: AppState = {
  persistence: { supported: false, persisted: false },
  summaries: [],
  activeNotebook: null,
  saveStatus: 'idle',
};

const autoSaver = createAutoSaver(300, {
  onSaving: () => {
    state.saveStatus = 'saving';
    updateSaveBadge();
  },
  onSaved: async (saved) => {
    state.activeNotebook = saved;
    state.saveStatus = 'saved';
    state.summaries = await listNotebooks();
    updateSaveBadge();
    renderNotebookList();
  },
  onError: (err) => {
    console.error('[CanvasNote] Auto-save failed:', err);
    state.saveStatus = 'error';
    updateSaveBadge();
  },
});

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function updateSaveBadge(): void {
  const el = document.querySelector<HTMLElement>('[data-save-badge]');
  if (!el) return;
  const labelMap: Record<AppState['saveStatus'], string> = {
    idle: '待機中',
    saving: '保存中...',
    saved: 'IndexedDBに自動保存済み',
    error: '保存エラー',
  };
  el.textContent = labelMap[state.saveStatus];
}

function renderNotebookList(): void {
  const listEl = document.querySelector<HTMLUListElement>('[data-notebook-list]');
  const countEl = document.querySelector<HTMLElement>('[data-notebook-count]');
  if (countEl) {
    countEl.textContent = String(state.summaries.length);
  }
  if (!listEl) return;

  const activeId = state.activeNotebook?.id;
  if (state.summaries.length === 0) {
    listEl.innerHTML =
      '<li class="text-xs text-slate-400 py-4 text-center">ノートがありません</li>';
    return;
  }

  listEl.innerHTML = state.summaries
    .map((nb) => {
      const selected = nb.id === activeId;
      return `
        <li>
          <button
            type="button"
            data-select-id="${nb.id}"
            class="w-full text-left p-2.5 rounded-lg border transition ${
              selected
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-200 hover:bg-slate-50 text-slate-800'
            }"
          >
            <div class="text-sm font-medium truncate">${escapeHtml(nb.title)}</div>
            <div class="text-[11px] mt-1 ${selected ? 'text-slate-300' : 'text-slate-500'}">
              ${nb.mode === 'infinite' ? '無限' : 'ページ型'} ・ ${nb.strokeCount}ストローク ・ ${formatTime(nb.updatedAt)}
            </div>
          </button>
        </li>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('[data-select-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.selectId;
      if (id) void handleSelectNotebook(id);
    });
  });
}

function createSampleStroke(): Stroke {
  const now = Date.now();
  const baseX = Math.round(Math.random() * 400);
  const baseY = Math.round(Math.random() * 300);
  const points: StrokePoint[] = [
    { x: baseX, y: baseY, pressure: 0.5, timestamp: now },
    { x: baseX + 40, y: baseY + 18, pressure: 0.7, timestamp: now + 16 },
    { x: baseX + 90, y: baseY + 6, pressure: 0.6, timestamp: now + 32 },
  ];
  const width = 3;
  return {
    id: generateId('stroke'),
    penId: 'millipen',
    color: '#1e293b',
    width,
    opacity: 1,
    points,
    bbox: computeStrokeBBox(points, width),
    createdAt: now,
    updatedAt: now,
  };
}

async function handleCreateNotebook(mode: NotebookMode): Promise<void> {
  await autoSaver.flush();
  const count = state.summaries.length + 1;
  const label = mode === 'infinite' ? '無限ノート' : 'ページノート';
  const created = await createNotebook({
    title: `${label} #${count}`,
    mode,
  });
  state.activeNotebook = created;
  state.summaries = await listNotebooks();
  state.saveStatus = 'saved';
  render();
}

async function handleSelectNotebook(id: string): Promise<void> {
  await autoSaver.flush();
  const loaded = await getNotebook(id);
  state.activeNotebook = loaded ?? null;
  state.saveStatus = 'idle';
  render();
}

async function handleDeleteNotebook(id: string): Promise<void> {
  autoSaver.cancel();
  await deleteNotebook(id);
  state.summaries = await listNotebooks();
  if (state.activeNotebook?.id === id) {
    state.activeNotebook =
      state.summaries.length > 0 ? ((await getNotebook(state.summaries[0].id)) ?? null) : null;
  }
  state.saveStatus = 'idle';
  render();
}

function handleAddTestStroke(): void {
  if (!state.activeNotebook) return;
  const activePage = state.activeNotebook.pages.find(
    (p) => p.id === state.activeNotebook?.activePageId,
  );
  if (!activePage) return;

  const updatedPage = {
    ...activePage,
    strokes: [...activePage.strokes, createSampleStroke()],
    updatedAt: Date.now(),
  };

  state.activeNotebook = {
    ...state.activeNotebook,
    pages: state.activeNotebook.pages.map((p) => (p.id === updatedPage.id ? updatedPage : p)),
  };

  autoSaver.schedule(state.activeNotebook);
  render();
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const persistText = state.persistence.supported
    ? state.persistence.persisted
      ? '永続ストレージ: 許可済み'
      : '永続ストレージ: 標準（未確定）'
    : '永続ストレージAPI: 非対応';

  const active = state.activeNotebook;
  const activePage = active?.pages.find((p) => p.id === active.activePageId);

  root.innerHTML = `
    <div class="min-h-screen bg-slate-50 text-slate-900 p-4 sm:p-6">
      <div class="max-w-4xl mx-auto space-y-6">
        <header class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4">
          <div>
            <h1 class="text-xl font-bold tracking-tight">CanvasNote — Task 1 ストレージ検証</h1>
            <p class="text-xs text-slate-500 mt-1">${persistText}</p>
          </div>
          <div class="flex items-center gap-2">
            <button
              type="button"
              data-create-mode="infinite"
              class="px-3 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 transition"
            >
              + 無限ノート作成
            </button>
            <button
              type="button"
              data-create-mode="paged"
              class="px-3 py-2 text-sm font-medium rounded-lg bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 transition"
            >
              + ページ型作成
            </button>
          </div>
        </header>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-6">
          <aside class="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
            <h2 class="text-sm font-semibold text-slate-700">
              ノート一覧 (<span data-notebook-count>${state.summaries.length}</span>)
            </h2>
            <ul class="space-y-2" data-notebook-list></ul>
          </aside>

          <main class="md:col-span-2 bg-white rounded-xl border border-slate-200 p-5 space-y-4">
            ${
              active && activePage
                ? `
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs px-2 py-1 rounded bg-slate-100 text-slate-600" data-save-badge></span>
                    <button
                      type="button"
                      data-delete-id="${active.id}"
                      class="text-xs px-2.5 py-1 rounded border border-red-200 text-red-600 hover:bg-red-50 transition"
                    >
                      このノートを削除
                    </button>
                  </div>

                  <div class="space-y-1">
                    <label class="block text-xs font-medium text-slate-500" for="nb-title">ノートタイトル（入力で自動保存）</label>
                    <input
                      id="nb-title"
                      type="text"
                      value="${escapeHtml(active.title)}"
                      class="w-full px-3 py-2 text-base font-medium rounded-lg border border-slate-300 focus:outline-none focus:ring-2 focus:ring-slate-900"
                    />
                  </div>

                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div class="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div class="text-slate-500">モード</div>
                      <div class="font-semibold mt-0.5">${active.mode}</div>
                    </div>
                    <div class="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div class="text-slate-500">背景設定</div>
                      <div class="font-semibold mt-0.5">${active.background.theme} / ${active.background.pattern}</div>
                    </div>
                    <div class="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div class="text-slate-500">ページ数</div>
                      <div class="font-semibold mt-0.5">${active.pages.length}</div>
                    </div>
                    <div class="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div class="text-slate-500">ストローク数</div>
                      <div class="font-semibold mt-0.5">${activePage.strokes.length}</div>
                    </div>
                  </div>

                  <div class="pt-2 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      data-add-stroke
                      class="px-3.5 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition"
                    >
                      テストストロークを追加
                    </button>
                    <span class="text-xs text-slate-500">
                      追加後にブラウザをリロードしても IndexedDB から復元されます
                    </span>
                  </div>
                `
                : '<p class="text-sm text-slate-500 py-8 text-center">左上のボタンからテストノートを作成してください。</p>'
            }
          </main>
        </div>
      </div>
    </div>
  `;

  updateSaveBadge();
  renderNotebookList();

  root.querySelectorAll<HTMLButtonElement>('[data-create-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.createMode as NotebookMode;
      void handleCreateNotebook(mode);
    });
  });

  const deleteBtn = root.querySelector<HTMLButtonElement>('[data-delete-id]');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', () => {
      const id = deleteBtn.dataset.deleteId;
      if (id) void handleDeleteNotebook(id);
    });
  }

  const addStrokeBtn = root.querySelector<HTMLButtonElement>('[data-add-stroke]');
  if (addStrokeBtn) {
    addStrokeBtn.addEventListener('click', handleAddTestStroke);
  }

  const titleInput = root.querySelector<HTMLInputElement>('#nb-title');
  if (titleInput && active) {
    titleInput.addEventListener('input', () => {
      if (!state.activeNotebook) return;
      state.activeNotebook = {
        ...state.activeNotebook,
        title: titleInput.value,
      };
      autoSaver.schedule(state.activeNotebook);
    });
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function bootstrap(): Promise<void> {
  state.persistence = await requestPersistentStorage();
  state.summaries = await listNotebooks();

  if (state.summaries.length === 0) {
    const initial = await createNotebook({
      title: 'はじめてのCanvasNote',
      mode: 'infinite',
    });
    state.activeNotebook = initial;
    state.summaries = await listNotebooks();
  } else {
    state.activeNotebook = (await getNotebook(state.summaries[0].id)) ?? null;
  }

  render();
}

window.addEventListener('beforeunload', () => {
  void autoSaver.flush();
});

void bootstrap();
