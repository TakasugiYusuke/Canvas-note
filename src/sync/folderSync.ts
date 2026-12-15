import {
  deleteFolderRaw,
  listAllFolders,
  listDeletedItems,
  putFolderRaw,
} from '../storage/db';
import { NOTE_SCHEMA_VERSION, type Folder } from '../types/note';
import {
  downloadJsonFile,
  DriveApiError,
  upsertJsonFile,
  type DriveFileMeta,
} from './driveApi';

export const FOLDERS_FILE_NAME = 'folders.json';

export interface RemoteFoldersPayload {
  schemaVersion: number;
  updatedAt: number;
  folders: Folder[];
  deletedFolders: { id: string; deletedAt: number }[];
}

function emptyRemoteFoldersPayload(): RemoteFoldersPayload {
  return {
    schemaVersion: NOTE_SCHEMA_VERSION,
    updatedAt: 0,
    folders: [],
    deletedFolders: [],
  };
}

function normalizeFolders(folders: Folder[] | undefined): Folder[] {
  return [...(folders ?? [])].sort((a, b) => a.id.localeCompare(b.id));
}

function normalizeDeletedFolders(
  deletedFolders: RemoteFoldersPayload['deletedFolders'] | undefined,
): RemoteFoldersPayload['deletedFolders'] {
  return [...(deletedFolders ?? [])].sort((a, b) => a.id.localeCompare(b.id));
}

function foldersPayloadsEqual(
  a: RemoteFoldersPayload,
  b: RemoteFoldersPayload,
): boolean {
  return (
    JSON.stringify(normalizeFolders(a.folders)) ===
      JSON.stringify(normalizeFolders(b.folders)) &&
    JSON.stringify(normalizeDeletedFolders(a.deletedFolders)) ===
      JSON.stringify(normalizeDeletedFolders(b.deletedFolders))
  );
}

/**
 * フォルダ一覧の双方向マージ同期。
 * リモートファイルが存在しない（未作成 / 404）の場合のみ空の初期ペイロードとして扱い、
 * ネットワーク・認証・サーバエラーは呼び出し元へ伝播させてリモート上書きを防ぐ。
 */
export async function syncFolders(
  token: string,
  driveFolderId: string,
  remoteFile?: DriveFileMeta,
): Promise<{ mutatedLocal: boolean; uploaded: boolean }> {
  const [localFolders, deletedList] = await Promise.all([
    listAllFolders(),
    listDeletedItems(),
  ]);
  const localDeletedFolders = new Map<string, number>(
    deletedList.filter((d) => d.kind === 'folder').map((d) => [d.id, d.deletedAt]),
  );

  let remotePayload: RemoteFoldersPayload;
  let remoteMissing = !remoteFile;
  if (!remoteFile) {
    remotePayload = emptyRemoteFoldersPayload();
  } else {
    try {
      const downloaded = await downloadJsonFile<RemoteFoldersPayload>(token, remoteFile.id);
      remotePayload = {
        schemaVersion: downloaded?.schemaVersion ?? NOTE_SCHEMA_VERSION,
        updatedAt: downloaded?.updatedAt ?? 0,
        folders: Array.isArray(downloaded?.folders) ? downloaded.folders : [],
        deletedFolders: Array.isArray(downloaded?.deletedFolders)
          ? downloaded.deletedFolders
          : [],
      };
    } catch (err) {
      const status =
        err instanceof DriveApiError
          ? err.status
          : typeof err === 'object' && err !== null
            ? (err as { status?: unknown }).status
            : undefined;
      if (status === 404) {
        remoteMissing = true;
        remotePayload = emptyRemoteFoldersPayload();
      } else {
        throw err;
      }
    }
  }

  const remoteDeletedMap = new Map<string, number>(
    (remotePayload.deletedFolders ?? []).map((d) => [d.id, d.deletedAt]),
  );
  const mergedDeleted = new Map<string, number>(localDeletedFolders);
  for (const [id, ts] of remoteDeletedMap) {
    const existing = mergedDeleted.get(id) ?? 0;
    if (ts > existing) mergedDeleted.set(id, ts);
  }

  const localMap = new Map<string, Folder>(localFolders.map((f) => [f.id, f]));
  const remoteMap = new Map<string, Folder>(
    (remotePayload.folders ?? []).map((f) => [f.id, f]),
  );

  const mergedFolders: Folder[] = [];
  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  let mutatedLocal = false;

  for (const id of allIds) {
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    const delAt = mergedDeleted.get(id) ?? 0;

    const latest = l && r ? (l.updatedAt >= r.updatedAt ? l : r) : (l ?? r)!;

    if (delAt >= latest.updatedAt) {
      if (l) {
        await deleteFolderRaw(id);
        mutatedLocal = true;
      }
      continue;
    }

    mergedFolders.push(latest);
    if (!l || latest.updatedAt > l.updatedAt) {
      await putFolderRaw(latest);
      mutatedLocal = true;
    }
  }

  const nextPayload: RemoteFoldersPayload = {
    schemaVersion: NOTE_SCHEMA_VERSION,
    updatedAt: Date.now(),
    folders: mergedFolders,
    deletedFolders: [...mergedDeleted.entries()].map(([id, deletedAt]) => ({
      id,
      deletedAt,
    })),
  };

  const needsUpload = remoteMissing || !foldersPayloadsEqual(remotePayload, nextPayload);

  if (needsUpload) {
    await upsertJsonFile(token, {
      folderId: driveFolderId,
      existingFileId: remoteMissing ? undefined : remoteFile?.id,
      fileName: FOLDERS_FILE_NAME,
      content: nextPayload,
      appProperties: {
        localUpdatedAt: String(nextPayload.updatedAt),
      },
    });
  }

  return { mutatedLocal, uploaded: needsUpload };
}
