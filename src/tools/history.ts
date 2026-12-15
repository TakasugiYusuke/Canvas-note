import type { Asset, Stroke } from '../types/note';

/**
 * 差分コマンド型（ストロークおよび配置アセットの追加・消去・移動/拡縮/複製/色変更/削除を統一管理）
 */
export type HistoryCommand =
  | {
      type: 'add';
      stroke: Stroke;
      /** Redo時に挿入する位置（省略時は末尾＝従来動作） */
      index?: number;
    }
  | {
      type: 'replace';
      /** 変更・削除前のストローク（元の順序復元用インデックス付き） */
      removed: { index: number; stroke: Stroke }[];
      /** 新しく追加・置き換えられたストローク */
      added: Stroke[];
      /**
       * `added` と並行する、コマンド適用後配列における各追加ストロークの位置。
       * 省略した旧来のコマンドでも入替順序を推定できるようフォールバックする。
       */
      addedIndices?: number[];
      /** 変更・削除前のアセット（元の順序復元用インデックス付き） */
      removedAssets?: { index: number; asset: Asset }[];
      /** 新しく追加・置き換えられたアセット */
      addedAssets?: Asset[];
      /** `addedAssets` と並行する、コマンド適用後配列における各追加アセットの位置 */
      addedAssetIndices?: number[];
    };

/** Undo / Redo 適用結果 */
export interface HistoryApplyResult {
  strokes: Stroke[];
  assets: Asset[];
  command?: HistoryCommand;
}

/** Undo履歴の最大保持数（Task 4 決定 2: A — 50回） */
export const DEFAULT_MAX_HISTORY = 50;

/** Redo時に added を挿入すべき位置を決定する（明示インデックス優先、次に removed から推定） */
function resolveAddedInsertionIndicesGeneric(
  removedIndices: number[],
  addedCount: number,
  explicitIndices?: number[],
): number[] | null {
  if (explicitIndices && explicitIndices.length === addedCount) {
    const valid = explicitIndices.every((i) => Number.isFinite(i) && i >= 0);
    if (valid) return explicitIndices.map((i) => Math.floor(i));
  }

  if (addedCount === 0) return [];
  if (removedIndices.length === 0) return null; // 末尾追加が正しい（複製・新規追加など）

  const sortedRemoved = [...removedIndices].sort((a, b) => a - b);
  // 1対1置換（色変更・移動・拡縮）: 各 added は対応する removed の位置へ
  if (addedCount === sortedRemoved.length) {
    return sortedRemoved;
  }
  // 1対多置換（部分消去の分割など）/ 多対少: 先頭の removed 位置へ順に挿入
  const firstIndex = sortedRemoved[0];
  return Array.from({ length: addedCount }, (_, i) => firstIndex + i);
}

/** 要素配列に replace の逆適用（Undo）を行う */
function undoReplaceItems<T extends { id: string }>(
  current: T[],
  removed: { index: number; item: T }[],
  added: T[],
): T[] {
  if (removed.length === 0 && added.length === 0) return current;
  const addedIds = new Set(added.map((x) => x.id));
  const next = current.filter((x) => !addedIds.has(x.id));
  const sortedRemoved = [...removed].sort((a, b) => a.index - b.index);
  for (const entry of sortedRemoved) {
    const insertAt = Math.min(entry.index, next.length);
    next.splice(insertAt, 0, entry.item);
  }
  return next;
}

/** 要素配列に replace の順適用（Redo）を行う */
function redoReplaceItems<T extends { id: string }>(
  current: T[],
  removed: { index: number; item: T }[],
  added: T[],
  explicitIndices?: number[],
): T[] {
  if (removed.length === 0 && added.length === 0) return current;
  const removedIds = new Set(removed.map((r) => r.item.id));
  const next = current.filter((x) => !removedIds.has(x.id));
  const indices = resolveAddedInsertionIndicesGeneric(
    removed.map((r) => r.index),
    added.length,
    explicitIndices,
  );
  if (!indices) {
    next.push(...added);
    return next;
  }
  const insertions = added
    .map((item, i) => ({ item, index: indices[i] }))
    .sort((a, b) => a.index - b.index);
  for (const { item, index } of insertions) {
    next.splice(Math.min(Math.max(0, index), next.length), 0, item);
  }
  return next;
}

/**
 * 差分コマンドを現在のストローク・アセット配列へ適用する純粋関数。
 * 'apply' / 'redo' は順適用、'undo' は逆適用を行う。
 */
export function applyHistoryCommand(
  currentStrokes: Stroke[],
  currentAssets: Asset[],
  command: HistoryCommand,
  direction: 'apply' | 'undo' | 'redo',
): HistoryApplyResult {
  if (direction === 'undo') {
    if (command.type === 'add') {
      return {
        strokes: currentStrokes.filter((s) => s.id !== command.stroke.id),
        assets: currentAssets,
        command,
      };
    }
    const nextStrokes = undoReplaceItems(
      currentStrokes,
      command.removed.map((r) => ({ index: r.index, item: r.stroke })),
      command.added,
    );
    const nextAssets = undoReplaceItems(
      currentAssets,
      (command.removedAssets ?? []).map((r) => ({ index: r.index, item: r.asset })),
      command.addedAssets ?? [],
    );
    return { strokes: nextStrokes, assets: nextAssets, command };
  }

  if (command.type === 'add') {
    if (command.index === undefined || !Number.isFinite(command.index)) {
      return {
        strokes: [...currentStrokes, command.stroke],
        assets: currentAssets,
        command,
      };
    }
    const next = [...currentStrokes];
    next.splice(Math.min(Math.max(0, Math.floor(command.index)), next.length), 0, command.stroke);
    return { strokes: next, assets: currentAssets, command };
  }

  const nextStrokes = redoReplaceItems(
    currentStrokes,
    command.removed.map((r) => ({ index: r.index, item: r.stroke })),
    command.added,
    command.addedIndices,
  );
  const nextAssets = redoReplaceItems(
    currentAssets,
    (command.removedAssets ?? []).map((r) => ({ index: r.index, item: r.asset })),
    command.addedAssets ?? [],
    command.addedAssetIndices,
  );
  return { strokes: nextStrokes, assets: nextAssets, command };
}

/**
 * 軽量な差分ベース Undo / Redo スタック
 */
export class HistoryManager {
  private readonly maxSize: number;
  private undoStack: HistoryCommand[] = [];
  private redoStack: HistoryCommand[] = [];

  constructor(maxSize = DEFAULT_MAX_HISTORY) {
    this.maxSize = Math.max(1, maxSize);
  }

  public push(command: HistoryCommand): void {
    this.undoStack.push(command);
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  /** 1手戻し、更新後のストローク配列とアセット配列を返す */
  public undo(currentStrokes: Stroke[], currentAssets: Asset[]): HistoryApplyResult | null {
    const cmd = this.undoStack.pop();
    if (!cmd) return null;

    this.redoStack.push(cmd);
    return applyHistoryCommand(currentStrokes, currentAssets, cmd, 'undo');
  }

  /** 1手やり直し、更新後のストローク配列とアセット配列を返す */
  public redo(currentStrokes: Stroke[], currentAssets: Asset[]): HistoryApplyResult | null {
    const cmd = this.redoStack.pop();
    if (!cmd) return null;

    this.undoStack.push(cmd);
    return applyHistoryCommand(currentStrokes, currentAssets, cmd, 'redo');
  }
}
