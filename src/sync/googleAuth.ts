/**
 * Google Identity Services (GIS) Token Client によるサーバーレス OAuth 2.0 認証。
 * - 最小権限スコープ `drive.file` のみ要求（CanvasNote が作成したファイル以外へアクセスしない）
 * - オフライン時は外部スクリプトを読み込まず、ローカル専用モードを妨げない
 */

import { safeStorageGet, safeStorageRemove, safeStorageSet } from '../storage/localPrefs';

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const STORAGE_CLIENT_ID_KEY = 'canvasnote:googleClientId';
const STORAGE_LINKED_KEY = 'canvasnote:googleDriveLinked';

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GoogleTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: '' | 'consent' | 'select_account' }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: GoogleTokenResponse) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => GoogleTokenClient;
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

let gisLoadPromise: Promise<void> | null = null;
let cachedAccessToken: string | null = null;
let tokenExpiresAt = 0;
const inFlightTokenRequests = new Map<string, Promise<string>>();

/** 環境変数またはローカル設定から Google OAuth クライアントIDを取得する */
export function getGoogleClientId(): string {
  const custom = safeStorageGet(STORAGE_CLIENT_ID_KEY)?.trim();
  if (custom) return custom;
  const envVal = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim();
  return envVal || '';
}

export function setCustomGoogleClientId(clientId: string): void {
  const trimmed = clientId.trim();
  if (trimmed) {
    safeStorageSet(STORAGE_CLIENT_ID_KEY, trimmed);
  } else {
    safeStorageRemove(STORAGE_CLIENT_ID_KEY);
  }
}

export function isDriveLinkedFlag(): boolean {
  return safeStorageGet(STORAGE_LINKED_KEY) === 'true';
}

export function setDriveLinkedFlag(linked: boolean): void {
  if (linked) safeStorageSet(STORAGE_LINKED_KEY, 'true');
  else safeStorageRemove(STORAGE_LINKED_KEY);
}

export function hasValidAccessToken(): boolean {
  return Boolean(cachedAccessToken && Date.now() < tokenExpiresAt - 60_000);
}

/** オンライン時のみ GIS スクリプトを動的ロードする */
function ensureGisScriptLoaded(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('ブラウザ環境ではありません'));
  }
  if (!navigator.onLine) {
    return Promise.reject(new Error('オフラインのためGoogle認証に接続できません'));
  }
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (gisLoadPromise) return gisLoadPromise;

  gisLoadPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${GIS_SCRIPT_URL}"]`,
    );
    if (existing) {
      if (window.google?.accounts?.oauth2) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => {
        gisLoadPromise = null;
        reject(new Error('Google認証スクリプトの読み込みに失敗しました'));
      }, {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoadPromise = null;
      reject(new Error('Google認証スクリプトの読み込みに失敗しました'));
    };
    document.head.appendChild(script);
  });

  return gisLoadPromise;
}

/**
 * アクセストークンを取得する。
 * - `interactive: false` の場合はサイレント取得（起動時・バックグラウンド自動同期向け）
 * - `interactive: true` の場合は必要に応じてGoogleログイン/同意ポップアップを表示
 * - 同一の対話モードに対する並行呼び出しは単一フライト化し、OAuthポップアップの多重起動を防ぐ
 */
export function acquireAccessToken(options?: {
  interactive?: boolean;
  forceConsent?: boolean;
}): Promise<string> {
  if (!options?.forceConsent && hasValidAccessToken() && cachedAccessToken) {
    return Promise.resolve(cachedAccessToken);
  }
  const key = `${Boolean(options?.interactive)}:${Boolean(options?.forceConsent)}`;
  const existing = inFlightTokenRequests.get(key);
  if (existing) return existing;

  const promise = acquireAccessTokenInternal(options);
  inFlightTokenRequests.set(key, promise);
  promise.then(
    () => {
      if (inFlightTokenRequests.get(key) === promise) {
        inFlightTokenRequests.delete(key);
      }
    },
    () => {
      if (inFlightTokenRequests.get(key) === promise) {
        inFlightTokenRequests.delete(key);
      }
    },
  );
  return promise;
}

async function acquireAccessTokenInternal(options?: {
  interactive?: boolean;
  forceConsent?: boolean;
}): Promise<string> {
  if (!options?.forceConsent && hasValidAccessToken() && cachedAccessToken) {
    return cachedAccessToken;
  }

  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error(
      'Google OAuth クライアントIDが未設定です。同期設定からクライアントIDを入力してください。',
    );
  }

  await ensureGisScriptLoaded();

  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error('Google Identity Services の初期化に失敗しました');
  }

  return new Promise<string>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_FILE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error_description || resp.error || '認証がキャンセルされました'));
          return;
        }
        cachedAccessToken = resp.access_token;
        const expiresInSec = Number(resp.expires_in) || 3500;
        tokenExpiresAt = Date.now() + expiresInSec * 1000;
        setDriveLinkedFlag(true);
        resolve(resp.access_token);
      },
      error_callback: (err) => {
        reject(new Error(err.message || err.type || 'Google認証ポップアップが閉じられました'));
      },
    });

    const prompt = options?.forceConsent
      ? 'consent'
      : options?.interactive
        ? 'select_account'
        : '';
    client.requestAccessToken({ prompt });
  });
}

/** サインアウトしてローカルの連携状態を解除する */
export function signOutGoogleDrive(): void {
  const token = cachedAccessToken;
  cachedAccessToken = null;
  tokenExpiresAt = 0;
  inFlightTokenRequests.clear();
  setDriveLinkedFlag(false);

  if (token && window.google?.accounts?.oauth2) {
    try {
      window.google.accounts.oauth2.revoke(token);
    } catch {
      // ignore
    }
  }
}
