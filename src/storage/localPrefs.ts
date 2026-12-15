/**
 * localStorage への安全なアクセス用ユーティリティ。
 * プライベートモードや容量超過などでストレージ操作が例外を投げても、
 * アプリ全体が落ちないよう、すべての操作を try/catch で包む。
 */

/** localStorage から文字列を取得する（失敗時は null） */
export function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** localStorage へ文字列を保存する（成功すれば true） */
export function safeStorageSet(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** localStorage からキーを削除する（失敗しても例外を投げない） */
export function safeStorageRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

/** localStorage から JSON を取得する（未保存・パース失敗時は fallback） */
export function safeStorageGetJson<T>(key: string, fallback: T): T {
  const raw = safeStorageGet(key);
  if (raw === null) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** localStorage へ JSON を保存する（成功すれば true） */
export function safeStorageSetJson(key: string, value: unknown): boolean {
  try {
    return safeStorageSet(key, JSON.stringify(value));
  } catch {
    return false;
  }
}
