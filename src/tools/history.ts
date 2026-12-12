import type { Stroke } from '../types/note';

/**
 * 差分コマンド型（ストローク追加・部分消去・投げ縄移動/拡縮/複製/色変更/削除を統一管理）
 */
export type HistoryCommand =
  | {
      type: 'add';
      stroke: Stroke;
    }
  | {
      type: 'replace';
      /** 変更・削除前のストローク（元の順序復元用インデックス付き） */
      removed: { index: number; stroke: Stroke }[];
      /** 新しく追加・置き換えられたストローク */
      added: Stroke[];
    };

/** Undo履歴の最大保持数（Task 4 決定 2: A — 50回） */
export const DEFAULT_MAX_HISTORY = 50;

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

  /** 1手戻し、更新後のストローク配列を返す */
  public undo(currentStrokes: Stroke[]): Stroke[] | null {
    const cmd = this.undoStack.pop();
    if (!cmd) return null;

    this.redoStack.push(cmd);

    if (cmd.type === 'add') {
      return currentStrokes.filter((s) => s.id !== cmd.stroke.id);
    }

    // replace の逆適用: added を取り除き、removed を元のインデックス順で戻す
    const addedIds = new Set(cmd.added.map((s) => s.id));
    const next = currentStrokes.filter((s) => !addedIds.has(s.id));
    const sortedRemoved = [...cmd.removed].sort((a, b) => a.index - b.index);
    for (const item of sortedRemoved) {
      const insertAt = Math.min(item.index, next.length);
      next.splice(insertAt, 0, item.stroke);
    }
    return next;
  }

  /** 1手やり直し、更新後のストローク配列を返す */
  public redo(currentStrokes: Stroke[]): Stroke[] | null {
    const cmd = this.redoStack.pop();
    if (!cmd) return null;

    this.undoStack.push(cmd);

    if (cmd.type === 'add') {
      return [...currentStrokes, cmd.stroke];
    }

    // replace の順適用: removed を取り除き、added を追加
    const removedIds = new Set(cmd.removed.map((r) => r.stroke.id));
    const next = currentStrokes.filter((s) => !removedIds.has(s.id));
    next.push(...cmd.added);
    return next;
  }
}
