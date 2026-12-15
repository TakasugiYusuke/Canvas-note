import type { BackgroundSettings, CameraState, Notebook, Page } from './note';
import type { HistoryCommand } from '../tools/history';

export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 6;
export const MAX_WS_PAYLOAD_BYTES = 900_000;

export interface CreateRoomResponse {
  roomCode: string;
  hostToken: string;
  expiresAt: number;
}

export interface RoomStatusResponse {
  exists: boolean;
  joinable: boolean;
  expiresAt?: number;
}

export type RealtimeRole = 'host' | 'guest';

export type RealtimeConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

/**
 * 第1段階の同期用スナップショット。
 * Notebookから画像・PDFのバイナリデータ（dataUrl）を除去した軽量版。
 */
export interface RealtimeNotebookSnapshot {
  notebook: Notebook;
  /** アセットを含んでいた場合 true（参加側への注意表示用） */
  omittedAssetsCount: number;
}

/** ページ構成の変更種別 */
export type PageStructureOp =
  | { kind: 'add'; page: Page; insertIndex: number; activePageId: string }
  | { kind: 'delete'; pageIds: string[]; nextActivePageId: string }
  | { kind: 'reorder'; pageOrder: string[] }
  | { kind: 'select'; activePageId: string };

/** クライアント → サーバー / サーバー → 相手クライアント */
export type RealtimeMessage =
  | {
      type: 'welcome';
      role: RealtimeRole;
      clientToken: string;
      peerConnected: boolean;
    }
  | {
      type: 'peer_status';
      peerConnected: boolean;
    }
  | {
      type: 'snapshot';
      payload: RealtimeNotebookSnapshot;
    }
  | {
      type: 'request_snapshot';
    }
  | {
      type: 'history_op';
      opId: string;
      pageId: string;
      direction: 'apply' | 'undo' | 'redo';
      command: HistoryCommand;
      updatedAt: number;
    }
  | {
      type: 'page_op';
      opId: string;
      op: PageStructureOp;
      updatedAt: number;
    }
  | {
      type: 'meta_op';
      opId: string;
      title?: string;
      background?: BackgroundSettings;
      pagePatternOverride?: { pageId: string; pattern: BackgroundSettings['pattern'] | null };
      updatedAt: number;
    }
  | {
      type: 'camera';
      pageId: string;
      camera: CameraState;
    }
  | {
      type: 'room_closed';
      reason: 'host_ended' | 'expired';
    }
  | {
      type: 'error';
      code: 'ROOM_FULL' | 'UNAUTHORIZED' | 'PAYLOAD_TOO_LARGE' | 'INVALID_MESSAGE';
      message: string;
    };
