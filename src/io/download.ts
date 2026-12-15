/**
 * Blob をブラウザの通常ダウンロードとして保存する共有ヘルパー。
 * 生成した Object URL は try/finally で必ず破棄予約されるため、
 * ダウンロード失敗やクリック例外時にも URL がリークしない。
 */
export function downloadBlob(blob: Blob, filename: string): void {
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    if (anchor) {
      try {
        if (anchor.parentNode) {
          anchor.parentNode.removeChild(anchor);
        } else {
          document.body.removeChild(anchor);
        }
      } catch {
        // anchor が既に DOM から外れている場合は無視する
      }
    }
    if (url) {
      const objectUrl = url;
      setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
    }
  }
}
