import type { CoverPattern, NotebookCover } from '../types/note';
import { escapeHtml, sanitizeCssColor, sanitizeImageDataUrl } from './domUtils';

/** ノート表紙カラープリセット（8色） */
export const COVER_COLORS = [
  { label: 'ネイビー', value: '#1e293b' },
  { label: 'ブルー', value: '#1d4ed8' },
  { label: 'ティール', value: '#0f766e' },
  { label: 'フォレスト', value: '#166534' },
  { label: 'アンバー', value: '#b45309' },
  { label: 'ローズ', value: '#9f1239' },
  { label: 'パープル', value: '#6d28d9' },
  { label: 'ストーン', value: '#57534e' },
] as const;

/** フォルダカラープリセット */
export const FOLDER_COLORS = [
  { label: 'ブルー', value: '#2563eb' },
  { label: 'ティール', value: '#0d9488' },
  { label: 'グリーン', value: '#16a34a' },
  { label: 'アンバー', value: '#d97706' },
  { label: 'ローズ', value: '#e11d48' },
  { label: 'パープル', value: '#7c3aed' },
  { label: 'スレート', value: '#475569' },
] as const;

export const COVER_PATTERNS: { id: CoverPattern; label: string }[] = [
  { id: 'band', label: '帯' },
  { id: 'solid', label: '無地' },
  { id: 'grid', label: '方眼' },
  { id: 'minimal', label: '枠' },
];

/**
 * ノート表紙プレビューHTMLを生成（Goodnotes風の背表紙＋表紙デザイン／カスタム画像対応）
 */
export function renderCoverPreviewHtml(
  cover: NotebookCover,
  title: string,
  pageCount: number,
): string {
  const safeImageDataUrl = sanitizeImageDataUrl(cover.imageDataUrl);
  if (safeImageDataUrl) {
    return `
      <div class="absolute inset-0 bg-slate-900">
        <img
          src="${escapeHtml(safeImageDataUrl)}"
          alt=""
          class="absolute inset-0 w-full h-full object-cover"
        />
        <div class="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-slate-950/20 to-transparent"></div>
        <!-- 背表紙ライン -->
        <div class="absolute inset-y-0 left-0 w-3 bg-black/25 border-r border-white/20"></div>
        <div class="absolute inset-x-0 bottom-0 pl-5 pr-3.5 pb-3 pt-6 flex flex-col justify-end">
          <div class="text-sm font-semibold text-white drop-shadow-sm line-clamp-2">${escapeHtml(title)}</div>
          <div class="text-xs text-white/80 tabular-nums mt-0.5">${pageCount}ページ</div>
        </div>
      </div>
    `;
  }

  const gridOverlay =
    cover.pattern === 'grid'
      ? 'background-image: linear-gradient(to right, rgba(255,255,255,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.12) 1px, transparent 1px); background-size: 16px 16px;'
      : '';

  const innerDesign =
    cover.pattern === 'band'
      ? `
        <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 bg-white/95 px-4 py-2.5 shadow-xs">
          <div class="text-sm font-semibold text-slate-900 truncate">${escapeHtml(title)}</div>
          <div class="text-xs text-slate-500 mt-0.5 tabular-nums">${pageCount}ページ</div>
        </div>
      `
      : cover.pattern === 'minimal'
        ? `
          <div class="absolute inset-3.5 left-5 border border-white/40 rounded-md p-3 flex flex-col justify-between">
            <div class="text-sm font-semibold text-white line-clamp-2">${escapeHtml(title)}</div>
            <div class="text-xs text-white/75 tabular-nums">${pageCount}ページ</div>
          </div>
        `
        : `
          <div class="absolute inset-0 pl-6 pr-4 py-4 flex flex-col justify-between">
            <div class="text-sm font-semibold text-white line-clamp-2">${escapeHtml(title)}</div>
            <div class="text-xs text-white/75 tabular-nums">${pageCount}ページ</div>
          </div>
        `;

  const safeColor = sanitizeCssColor(cover.color);
  return `
    <div class="absolute inset-0" style="background-color: ${escapeHtml(safeColor)}; ${gridOverlay}">
      <!-- 背表紙ライン -->
      <div class="absolute inset-y-0 left-0 w-3 bg-black/20 border-r border-white/15"></div>
      ${innerDesign}
    </div>
  `;
}

/**
 * 端末から選んだカスタム表紙画像を最大幅 800px へリサイズ＆JPEG圧縮して DataURL で返す（Task 8 決定 3: A）。
 */
export async function compressCoverImageFile(file: File, maxSide = 800): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('画像の読み込みに失敗しました'));
    reader.readAsDataURL(file);
  });

  return new Promise<string>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const natW = img.naturalWidth || 1;
      const natH = img.naturalHeight || 1;
      const scale = Math.min(1, maxSide / Math.max(natW, natH));
      const w = Math.max(1, Math.round(natW * scale));
      const h = Math.max(1, Math.round(natH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => reject(new Error('画像のデコードに失敗しました'));
    img.src = dataUrl;
  });
}
