import type { Notebook, Page } from '../types/note';
import type { RealtimeMessage, RealtimeNotebookSnapshot } from '../types/realtimeSync';
import { applyHistoryCommand, type HistoryCommand } from '../tools/history';

/**
 * リアルタイム同期用の軽量スナップショットを生成する。
 * 元の Notebook は変更せず、画像・PDF アセットと表紙画像を除外したコピーを返す。
 */
export function buildRealtimeSnapshot(notebook: Notebook): RealtimeNotebookSnapshot {
  const clone = structuredClone(notebook);
  let omittedAssetsCount = 0;

  for (const page of clone.pages) {
    omittedAssetsCount += page.assets.length;
    page.assets = [];
  }
  if (clone.cover) {
    delete clone.cover.imageDataUrl;
  }

  return { notebook: clone, omittedAssetsCount };
}

/** 履歴コマンドからアセット関連フィールドを取り除く（第1段階ではストロークのみ同期） */
export function stripAssetsFromHistoryCommand(command: HistoryCommand): HistoryCommand {
  if (command.type === 'add') {
    return command;
  }
  return {
    type: 'replace',
    removed: command.removed,
    added: command.added,
    ...(command.addedIndices !== undefined ? { addedIndices: command.addedIndices } : {}),
  };
}

/** ノート内の全アセット数を数える（未同期注意表示用） */
export function countNotebookAssets(notebook: Notebook): number {
  return notebook.pages.reduce((total, page) => total + page.assets.length, 0);
}

/**
 * 受信したリアルタイムメッセージを Notebook に適用する純粋関数。
 * notebook を直接変更せず、適用結果の新しい Notebook を返す。
 */
export function applyRemoteMessage(
  notebook: Notebook,
  message: RealtimeMessage,
): { notebook: Notebook; activePageChanged: boolean; backgroundChanged: boolean } | null {
  switch (message.type) {
    case 'history_op': {
      const pageIndex = notebook.pages.findIndex((page) => page.id === message.pageId);
      if (pageIndex === -1) return null;

      const page = notebook.pages[pageIndex];
      const command = stripAssetsFromHistoryCommand(message.command);
      const applied = applyHistoryCommand(page.strokes, page.assets, command, message.direction);
      const updatedPage: Page = {
        ...page,
        strokes: applied.strokes,
        assets: applied.assets,
        updatedAt: message.updatedAt,
      };
      const pages = notebook.pages.slice();
      pages[pageIndex] = updatedPage;
      return {
        notebook: { ...notebook, pages, updatedAt: message.updatedAt },
        activePageChanged: false,
        backgroundChanged: false,
      };
    }

    case 'page_op': {
      const op = message.op;

      if (op.kind === 'add') {
        if (notebook.pages.some((page) => page.id === op.page.id)) {
          return { notebook, activePageChanged: false, backgroundChanged: false };
        }
        const insertIndex = Math.min(Math.max(0, Math.floor(op.insertIndex)), notebook.pages.length);
        const pages = notebook.pages.slice();
        pages.splice(insertIndex, 0, op.page);
        const activePageId = pages.some((page) => page.id === op.activePageId)
          ? op.activePageId
          : notebook.activePageId;
        return {
          notebook: { ...notebook, pages, activePageId, updatedAt: message.updatedAt },
          activePageChanged: activePageId !== notebook.activePageId,
          backgroundChanged: false,
        };
      }

      if (op.kind === 'delete') {
        const deleteIds = new Set(op.pageIds);
        const remaining = notebook.pages.filter((page) => !deleteIds.has(page.id));
        if (remaining.length === 0 || remaining.length === notebook.pages.length) {
          return { notebook, activePageChanged: false, backgroundChanged: false };
        }
        const nextActivePageId = remaining.some((page) => page.id === op.nextActivePageId)
          ? op.nextActivePageId
          : remaining.some((page) => page.id === notebook.activePageId)
            ? notebook.activePageId
            : remaining[0].id;
        return {
          notebook: { ...notebook, pages: remaining, activePageId: nextActivePageId, updatedAt: message.updatedAt },
          activePageChanged: nextActivePageId !== notebook.activePageId,
          backgroundChanged: false,
        };
      }

      if (op.kind === 'reorder') {
        const pageById = new Map(notebook.pages.map((page) => [page.id, page] as const));
        const ordered: Page[] = [];
        const seen = new Set<string>();
        for (const pageId of op.pageOrder) {
          if (seen.has(pageId)) continue;
          const page = pageById.get(pageId);
          if (!page) continue;
          seen.add(pageId);
          ordered.push(page);
        }
        for (const page of notebook.pages) {
          if (!seen.has(page.id)) ordered.push(page);
        }
        const pages = ordered.map((page, index) => (page.order === index ? page : { ...page, order: index }));
        return {
          notebook: { ...notebook, pages, updatedAt: message.updatedAt },
          activePageChanged: false,
          backgroundChanged: false,
        };
      }

      if (!notebook.pages.some((page) => page.id === op.activePageId)) {
        return { notebook, activePageChanged: false, backgroundChanged: false };
      }
      const activePageChanged = notebook.activePageId !== op.activePageId;
      return {
        notebook: activePageChanged
          ? { ...notebook, activePageId: op.activePageId, updatedAt: message.updatedAt }
          : notebook,
        activePageChanged,
        backgroundChanged: false,
      };
    }

    case 'meta_op': {
      let nextNotebook: Notebook = { ...notebook };
      let changed = false;
      let backgroundChanged = false;

      if (message.title !== undefined) {
        nextNotebook.title = message.title;
        changed = true;
      }

      if (message.background !== undefined) {
        nextNotebook.background = { ...message.background };
        backgroundChanged = true;
        changed = true;
      }

      if (message.pagePatternOverride !== undefined) {
        const { pageId, pattern } = message.pagePatternOverride;
        const pageIndex = notebook.pages.findIndex((page) => page.id === pageId);
        if (pageIndex !== -1) {
          const updatedPage: Page = { ...notebook.pages[pageIndex] };
          if (pattern === null) {
            delete updatedPage.backgroundPatternOverride;
          } else {
            updatedPage.backgroundPatternOverride = pattern;
          }
          const pages = notebook.pages.slice();
          pages[pageIndex] = updatedPage;
          nextNotebook.pages = pages;
          backgroundChanged = true;
          changed = true;
        }
      }

      if (!changed) {
        return { notebook, activePageChanged: false, backgroundChanged: false };
      }
      return {
        notebook: { ...nextNotebook, updatedAt: message.updatedAt },
        activePageChanged: false,
        backgroundChanged,
      };
    }

    default:
      return null;
  }
}
