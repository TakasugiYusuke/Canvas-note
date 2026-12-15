/**
 * Google Drive API v3 向け軽量 REST クライアント（fetch ベース）
 * Task 9 決定 1: A — マイドライブ直下の `CanvasNote/` フォルダへ保存する。
 */

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

const DRIVE_REQUEST_TIMEOUT_MS = 30_000;
const DRIVE_MAX_RETRIES = 2;
const DRIVE_RETRY_DELAYS_MS = [500, 1500] as const;

export const CANVAS_NOTE_DRIVE_FOLDER_NAME = 'CanvasNote';

export interface DriveFileMeta {
  id: string;
  name: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
}

/** HTTP ステータスを保持する Drive API エラー（404 / 401 / 429 / 5xx の判別用） */
export class DriveApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
    Object.setPrototypeOf(this, DriveApiError.prototype);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isIdempotentMethod(method: string): boolean {
  return (
    method === 'GET' ||
    method === 'HEAD' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE'
  );
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function driveFetch(
  url: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const idempotent = isIdempotentMethod(method);

  for (let attempt = 0; attempt <= DRIVE_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const callerSignal = init?.signal ?? null;
    const onCallerAbort = (): void => {
      controller.abort();
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort();
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, DRIVE_REQUEST_TIMEOUT_MS);

    let resp: Response | null = null;
    let fetchError: unknown = null;
    try {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);
      resp = await fetch(url, { ...init, headers, signal: controller.signal });
    } catch (err) {
      fetchError = err;
    } finally {
      clearTimeout(timeoutId);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }

    if (fetchError !== null) {
      const isAbortError =
        typeof fetchError === 'object' &&
        fetchError !== null &&
        (fetchError as { name?: unknown }).name === 'AbortError';
      const isTimeout = isAbortError && !callerSignal?.aborted;
      const message = isTimeout
        ? `Google Drive API Error (0): Request timed out after ${DRIVE_REQUEST_TIMEOUT_MS}ms`
        : fetchError instanceof Error
          ? fetchError.message
          : 'Google Drive API Error (0): Network request failed';
      // ネットワークエラーは冪等な呼び出しのみリトライする（自前のタイムアウトは即座に失敗させる）
      const canRetryNetwork = idempotent && !isTimeout && !callerSignal?.aborted;
      if (attempt < DRIVE_MAX_RETRIES && canRetryNetwork) {
        await delay(DRIVE_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw new DriveApiError(message, 0);
    }

    if (!resp) {
      throw new DriveApiError('Google Drive API Error (0): Empty response', 0);
    }

    if (resp.ok) {
      return resp;
    }

    const errText = await resp.text().catch(() => '');
    if (attempt < DRIVE_MAX_RETRIES && isRetryableStatus(resp.status)) {
      await delay(DRIVE_RETRY_DELAYS_MS[attempt]);
      continue;
    }
    throw new DriveApiError(
      `Google Drive API Error (${resp.status}): ${errText.slice(0, 200)}`,
      resp.status,
    );
  }

  // 到達しないはず（ループ末尾で必ず return / throw する）
  throw new DriveApiError('Google Drive API Error (0): Request failed', 0);
}

/** マイドライブ直下に `CanvasNote` フォルダを検索し、無ければ作成してフォルダIDを返す */
export async function ensureCanvasNoteFolder(token: string): Promise<string> {
  const q = encodeURIComponent(
    `name = '${CANVAS_NOTE_DRIVE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and trashed = false`,
  );
  const searchUrl = `${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name)&pageSize=5`;
  const resp = await driveFetch(searchUrl, token);
  const data = (await resp.json()) as { files?: { id: string; name: string }[] };

  if (data.files && data.files.length > 0) {
    return data.files[0].id;
  }

  const createResp = await driveFetch(`${DRIVE_API_BASE}/files?fields=id`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: CANVAS_NOTE_DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['root'],
    }),
  });
  const created = (await createResp.json()) as { id: string };
  return created.id;
}

/** 指定フォルダ内の全ファイルメタデータを一覧取得する（ページネーション対応） */
export async function listDriveFilesInFolder(
  token: string,
  folderId: string,
): Promise<DriveFileMeta[]> {
  const files: DriveFileMeta[] = [];
  let pageToken: string | undefined;

  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const url = `${DRIVE_API_BASE}/files?q=${q}&fields=nextPageToken,files(id,name,modifiedTime,appProperties)&pageSize=200${tokenParam}`;
    const resp = await driveFetch(url, token);
    const data = (await resp.json()) as {
      files?: DriveFileMeta[];
      nextPageToken?: string;
    };
    if (data.files) {
      files.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return files;
}

/** Drive上の JSON ファイルをダウンロードしてパースする */
export async function downloadJsonFile<T>(token: string, fileId: string): Promise<T> {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const resp = await driveFetch(url, token);
  return (await resp.json()) as T;
}

/** Drive上の JSON ファイルを multipart upload で新規作成または上書き更新する */
export async function upsertJsonFile(
  token: string,
  params: {
    folderId: string;
    existingFileId?: string;
    fileName: string;
    content: unknown;
    appProperties?: Record<string, string>;
  },
): Promise<DriveFileMeta> {
  const boundary = `canvasnote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const metadata: Record<string, unknown> = {
    name: params.fileName,
    mimeType: 'application/json',
  };
  if (!params.existingFileId) {
    metadata.parents = [params.folderId];
  }
  if (params.appProperties) {
    metadata.appProperties = params.appProperties;
  }

  const bodyParts = [
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(metadata),
    `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(params.content),
    `\r\n--${boundary}--`,
  ];
  const body = bodyParts.join('');

  const url = params.existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(params.existingFileId)}?uploadType=multipart&fields=id,name,modifiedTime,appProperties`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime,appProperties`;

  const resp = await driveFetch(url, token, {
    method: params.existingFileId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  return (await resp.json()) as DriveFileMeta;
}

/** Drive上のファイルを削除する */
export async function deleteDriveFile(token: string, fileId: string): Promise<void> {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`;
  try {
    await driveFetch(url, token, { method: 'DELETE' });
  } catch (err) {
    // 既に削除済み（404）は冪等な成功として扱う
    if (err instanceof DriveApiError && err.status === 404) {
      return;
    }
    throw err;
  }
}
