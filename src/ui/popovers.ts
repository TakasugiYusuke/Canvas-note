import { getAllPens, getPenDefinition } from '../pens/registry';
import { clampStrength, type StabilizerConfig, type StabilizerMode } from '../pens/stabilizer';
import {
  PAGE_SIZE_PRESETS,
  type BackgroundPattern,
  type BackgroundTheme,
  type BuiltinPenId,
  type CoverPattern,
  type NotebookCover,
  type Page,
  type PageOrientation,
  type PageSizePreset,
  type PenId,
} from '../types/note';
import {
  HIGHLIGHTER_WIDTH_PRESETS,
  isBackgroundPattern,
  isBackgroundTheme,
  isBuiltinPenId,
  isCoverPattern,
  isPageOrientation,
  isPageSizePreset,
  isStabilizerMode,
  NORMAL_WIDTH_PRESETS,
  PATTERN_OPTIONS,
  STABILIZER_MODE_OPTIONS,
  THEME_OPTIONS,
  type DockEdge,
  type PopoverKind,
} from './canvasPrefs';
import { COVER_COLORS, COVER_PATTERNS } from './coverDesign';
import { escapeHtml, resolvePageOrientation, sanitizeCssColor } from './domUtils';
import { getThemeTokens } from './theme';

// ---- ポップオーバー位置 ----

export function applyPopoverPosition(
  el: HTMLElement,
  activePopover: PopoverKind,
  dockEdge: DockEdge,
): void {
  el.style.top = '';
  el.style.bottom = '';
  el.style.left = '';
  el.style.right = '';
  el.style.transform = '';

  // 用紙・表紙設定は常に右上ヘッダー直下に出す
  if (activePopover === 'bg') {
    el.style.top = 'calc(54px + var(--safe-top))';
    el.style.right = '12px';
    return;
  }

  if (dockEdge === 'top') {
    el.style.top = 'calc(112px + var(--safe-top))';
    el.style.left = '50%';
    el.style.transform = 'translateX(-50%)';
  } else if (dockEdge === 'bottom') {
    el.style.bottom = 'calc(72px + env(safe-area-inset-bottom, 0px))';
    el.style.left = '50%';
    el.style.transform = 'translateX(-50%)';
  } else if (dockEdge === 'left') {
    el.style.left = 'calc(74px + env(safe-area-inset-left, 0px))';
    el.style.top = 'calc(50% + 22px)';
    el.style.transform = 'translateY(-50%)';
  } else {
    el.style.right = 'calc(74px + env(safe-area-inset-right, 0px))';
    el.style.top = 'calc(50% + 22px)';
    el.style.transform = 'translateY(-50%)';
  }
}

// ---- 1. ペン設定ポップオーバー ----

export interface PenPopoverState {
  penId: PenId;
  penWidth: number;
  penColor: string;
  isAddingCustomPen: boolean;
  customPenDraftName: string;
  customPenDraftStyle: BuiltinPenId;
  customPenDraftWidth: number;
  customPenDraftPressure: number;
  customPenDraftVelocity: number;
  customPenDraftSharpness: number;
}

export interface PenPopoverCallbacks {
  onClose: () => void;
  onSelectPen: (penId: string) => void;
  onDeleteCustomPen: (penId: string) => void;
  onSelectWidth: (width: number) => void;
  onCustomColorChange: (color: string) => void;
  onToggleAddPen: () => void;
  onCustomPenNameChange: (name: string) => void;
  onCustomPenStyleChange: (style: BuiltinPenId) => void;
  onCustomPenWidthChange: (value: number) => void;
  onCustomPenPressureChange: (value: number) => void;
  onCustomPenVelocityChange: (value: number) => void;
  onCustomPenSharpnessChange: (value: number) => void;
  onSubmitCustomPen: () => void;
}

export function renderPenPopover(state: PenPopoverState): string {
  const allPens = getAllPens();
  const builtinPens = allPens.filter((p) => !p.isCustom);
  const customPens = allPens.filter((p) => p.isCustom);
  const safePenColor = escapeHtml(sanitizeCssColor(state.penColor));

  return `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">ペンの種類・太さ</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="grid grid-cols-4 gap-1.5">
          ${builtinPens
            .map((p) => {
              const active = state.penId === p.id;
              return `
                <button
                  type="button"
                  data-select-pen="${escapeHtml(p.id)}"
                  class="cn-btn flex flex-col items-center gap-1 py-2 px-1 rounded-xl border text-[11px] font-medium"
                  style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    active ? 'var(--cn-active-bg)' : 'transparent'
                  }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    ${p.iconSvg}
                  </svg>
                  <span class="truncate max-w-full">${escapeHtml(p.label)}</span>
                </button>
              `;
            })
            .join('')}
        </div>

        ${
          customPens.length > 0
            ? `
              <div class="space-y-1.5">
                <div class="text-[11px] font-medium" style="color: var(--cn-text-muted);">マイペン</div>
                <div class="space-y-1 max-h-28 overflow-y-auto">
                  ${customPens
                    .map((p) => {
                      const active = state.penId === p.id;
                      return `
                        <div class="flex items-center gap-1">
                          <button
                            type="button"
                            data-select-pen="${escapeHtml(p.id)}"
                            class="cn-btn flex-1 flex items-center gap-2 py-1.5 px-2.5 rounded-lg border text-xs font-medium text-left min-w-0"
                            style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                              active ? 'var(--cn-active-bg)' : 'transparent'
                            }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0">${p.iconSvg}</svg>
                            <span class="truncate">${escapeHtml(p.label)}</span>
                          </button>
                          <button
                            type="button"
                            data-delete-custom-pen="${escapeHtml(p.id)}"
                            title="このマイペンを削除"
                            class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center text-xs text-red-500 hover:bg-red-500/10 shrink-0"
                          >✕</button>
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            `
            : ''
        }

        <div class="space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-medium" style="color: var(--cn-text-muted);">太さ</span>
            <span class="font-semibold tabular-nums" style="color: var(--cn-text);">${state.penWidth.toFixed(1)}px</span>
          </div>
          <div class="grid grid-cols-5 gap-1.5">
            ${(getPenDefinition(state.penId).baseStyle === 'highlighter'
              ? HIGHLIGHTER_WIDTH_PRESETS
              : NORMAL_WIDTH_PRESETS
            )
              .map((preset) => {
                const active = Math.abs(state.penWidth - preset.width) < 0.25;
                return `
                  <button
                    type="button"
                    data-select-width="${preset.width}"
                    class="cn-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-xl border text-[11px] font-medium"
                    style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                      active ? 'var(--cn-active-bg)' : 'transparent'
                    }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                  >
                    <span class="h-5 flex items-center justify-center">
                      <span
                        class="rounded-full"
                        style="width: ${preset.dotPx}px; height: ${preset.dotPx}px; background-color: currentColor;"
                      ></span>
                    </span>
                    <span>${preset.label}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="flex items-center justify-between pt-1">
          <span class="text-sm font-medium">自由カラー</span>
          <input
            type="color"
            value="${safePenColor}"
            data-custom-color
            aria-label="インク色を自由に選択"
            class="w-9 h-7 rounded-md cursor-pointer border-0 bg-transparent"
          />
        </div>

        <!-- 自分のペンを追加（カスタムペン作成ビルダー） -->
        <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
          <button
            type="button"
            data-toggle-add-pen
            class="cn-btn w-full py-1.5 px-2.5 rounded-lg border text-xs font-medium flex items-center justify-between"
            style="border-color: var(--cn-border); color: var(--cn-accent);"
          >
            <span>+ 自分のペンを追加</span>
            <span>${state.isAddingCustomPen ? '▲' : '▼'}</span>
          </button>

          ${
            state.isAddingCustomPen
              ? `
                <form data-add-custom-pen-form class="space-y-2.5 text-xs">
                  <input
                    type="text"
                    data-cp-name
                    value="${escapeHtml(state.customPenDraftName)}"
                    placeholder="ペン名（例: 漢字くっきり万年筆）"
                    class="w-full h-8 px-2.5 rounded-lg border bg-transparent text-xs focus:outline-none"
                    style="border-color: var(--cn-border); color: var(--cn-text);"
                  />

                  <div class="grid grid-cols-4 gap-1">
                    ${(
                      [
                        ['fountain', '万年筆'],
                        ['millipen', 'ミリ'],
                        ['highlighter', '蛍光'],
                        ['dashed', '破線'],
                      ] as const
                    )
                      .map(([styleId, label]) => {
                        const active = state.customPenDraftStyle === styleId;
                        return `
                          <button
                            type="button"
                            data-cp-style="${escapeHtml(styleId)}"
                            class="cn-btn py-1 rounded-md border text-[11px] font-medium"
                            style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                              active ? 'var(--cn-active-bg)' : 'transparent'
                            }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                          >${label}</button>
                        `;
                      })
                      .join('')}
                  </div>

                  <div class="space-y-1">
                    <div class="flex justify-between"><span>基準の太さ</span><span data-cp-width-val class="tabular-nums">${state.customPenDraftWidth.toFixed(1)}px</span></div>
                    <input type="range" min="1" max="16" step="0.5" value="${state.customPenDraftWidth}" data-cp-width class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                  </div>

                  ${
                    state.customPenDraftStyle === 'fountain' || state.customPenDraftStyle === 'millipen'
                      ? `
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>筆圧の強弱</span><span data-cp-pressure-val class="tabular-nums">${state.customPenDraftPressure}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${state.customPenDraftPressure}" data-cp-pressure class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                      `
                      : ''
                  }

                  ${
                    state.customPenDraftStyle === 'fountain'
                      ? `
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>速書きの細り（漢字向け）</span><span data-cp-velocity-val class="tabular-nums">${state.customPenDraftVelocity}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${state.customPenDraftVelocity}" data-cp-velocity class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>入り抜きの鋭さ</span><span data-cp-sharpness-val class="tabular-nums">${state.customPenDraftSharpness}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${state.customPenDraftSharpness}" data-cp-sharpness class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                      `
                      : ''
                  }

                  <button
                    type="submit"
                    class="cn-btn w-full h-8 rounded-lg text-xs font-medium"
                    style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
                  >マイペンを作成して使う</button>
                </form>
              `
              : ''
          }
        </div>
      `;
}

export function bindPenPopoverEvents(el: HTMLElement, callbacks: PenPopoverCallbacks): void {
  el.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
    callbacks.onClose();
  });

  el.querySelectorAll<HTMLButtonElement>('[data-select-pen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextId = btn.dataset.selectPen;
      if (!nextId) return;
      callbacks.onSelectPen(nextId);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-delete-custom-pen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.deleteCustomPen;
      if (!id) return;
      callbacks.onDeleteCustomPen(id);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-select-width]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextW = Number(btn.dataset.selectWidth);
      if (!Number.isFinite(nextW)) return;
      callbacks.onSelectWidth(nextW);
    });
  });

  const colorInput = el.querySelector<HTMLInputElement>('[data-custom-color]');
  colorInput?.addEventListener('input', () => {
    callbacks.onCustomColorChange(colorInput.value);
  });

  el.querySelector('[data-toggle-add-pen]')?.addEventListener('click', () => {
    callbacks.onToggleAddPen();
  });

  const cpName = el.querySelector<HTMLInputElement>('[data-cp-name]');
  cpName?.addEventListener('input', () => {
    callbacks.onCustomPenNameChange(cpName.value);
  });

  el.querySelectorAll<HTMLButtonElement>('[data-cp-style]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const style = btn.dataset.cpStyle;
      if (!isBuiltinPenId(style)) return;
      callbacks.onCustomPenStyleChange(style);
    });
  });

  const cpWidth = el.querySelector<HTMLInputElement>('[data-cp-width]');
  const cpWidthVal = el.querySelector<HTMLElement>('[data-cp-width-val]');
  cpWidth?.addEventListener('input', () => {
    const value = Number(cpWidth.value);
    callbacks.onCustomPenWidthChange(value);
    if (cpWidthVal) cpWidthVal.textContent = `${value.toFixed(1)}px`;
  });

  const cpPressure = el.querySelector<HTMLInputElement>('[data-cp-pressure]');
  const cpPressureVal = el.querySelector<HTMLElement>('[data-cp-pressure-val]');
  cpPressure?.addEventListener('input', () => {
    const value = Number(cpPressure.value);
    callbacks.onCustomPenPressureChange(value);
    if (cpPressureVal) cpPressureVal.textContent = `${value}%`;
  });

  const cpVelocity = el.querySelector<HTMLInputElement>('[data-cp-velocity]');
  const cpVelocityVal = el.querySelector<HTMLElement>('[data-cp-velocity-val]');
  cpVelocity?.addEventListener('input', () => {
    const value = Number(cpVelocity.value);
    callbacks.onCustomPenVelocityChange(value);
    if (cpVelocityVal) cpVelocityVal.textContent = `${value}%`;
  });

  const cpSharp = el.querySelector<HTMLInputElement>('[data-cp-sharpness]');
  const cpSharpVal = el.querySelector<HTMLElement>('[data-cp-sharpness-val]');
  cpSharp?.addEventListener('input', () => {
    const value = Number(cpSharp.value);
    callbacks.onCustomPenSharpnessChange(value);
    if (cpSharpVal) cpSharpVal.textContent = `${value}%`;
  });

  const cpForm = el.querySelector<HTMLFormElement>('[data-add-custom-pen-form]');
  cpForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    callbacks.onSubmitCustomPen();
  });
}

// ---- 2. 手ブレ補正ポップオーバー ----

export interface StabilizerPopoverState {
  config: StabilizerConfig;
}

export interface StabilizerPopoverCallbacks {
  onClose: () => void;
  onModeChange: (mode: StabilizerMode) => void;
  onStrengthChange: (strength: number) => void;
}

export function renderStabilizerPopover(state: StabilizerPopoverState): string {
  const cfg = state.config;
  const activeMode =
    STABILIZER_MODE_OPTIONS.find((m) => m.id === cfg.mode) ?? STABILIZER_MODE_OPTIONS[1];

  return `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">手ブレ補正</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="grid grid-cols-3 gap-1.5">
          ${STABILIZER_MODE_OPTIONS.map((m) => {
            const active = cfg.mode === m.id;
            return `
              <button
                type="button"
                data-stab-mode="${escapeHtml(m.id)}"
                class="cn-btn py-2 px-1.5 rounded-xl border text-xs font-semibold"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-active-bg)' : 'transparent'
                }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
              >${escapeHtml(m.label)}</button>
            `;
          }).join('')}
        </div>

        <div class="text-xs leading-relaxed" style="color: var(--cn-text-muted);">${escapeHtml(activeMode.desc)}</div>

        ${
          cfg.mode !== 'off'
            ? `
              <div class="space-y-2 pt-1">
                <div class="flex items-center justify-between text-sm">
                  <label for="stab-strength-slider" class="font-medium">補正の強さ</label>
                  <span data-stab-strength-val class="font-semibold tabular-nums" style="color: var(--cn-accent);">${cfg.strength}%</span>
                </div>
                <input
                  id="stab-strength-slider"
                  type="range"
                  min="5"
                  max="100"
                  step="5"
                  value="${Math.max(5, cfg.strength)}"
                  data-stab-strength-slider
                  style="touch-action: pan-x; accent-color: var(--cn-accent);"
                  class="w-full h-2 rounded-lg cursor-pointer"
                />
                <div class="flex justify-between text-[11px]" style="color: var(--cn-text-muted);">
                  <span>弱め（自然な字）</span>
                  <span>強め（なめらか）</span>
                </div>
              </div>
            `
            : ''
        }
      `;
}

export function bindStabilizerPopoverEvents(
  el: HTMLElement,
  callbacks: StabilizerPopoverCallbacks,
): void {
  el.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
    callbacks.onClose();
  });

  el.querySelectorAll<HTMLButtonElement>('[data-stab-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.stabMode;
      if (!isStabilizerMode(mode)) return;
      callbacks.onModeChange(mode);
    });
  });

  const slider = el.querySelector<HTMLInputElement>('[data-stab-strength-slider]');
  const valEl = el.querySelector<HTMLElement>('[data-stab-strength-val]');
  slider?.addEventListener('input', () => {
    const v = clampStrength(Number(slider.value));
    callbacks.onStrengthChange(v);
    if (valEl) valEl.textContent = `${v}%`;
  });
}

// ---- 3. ピクセル消しゴムポップオーバー ----

export interface EraserPopoverState {
  eraserRadius: number;
}

export interface EraserPopoverCallbacks {
  onClose: () => void;
  onRadiusChange: (radius: number) => void;
}

export function renderEraserPopover(state: EraserPopoverState): string {
  return `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">ピクセル消しゴム</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="space-y-2">
          <div class="flex items-center justify-between text-sm">
            <label for="eraser-size-slider" class="font-medium">消しゴムサイズ</label>
            <span data-eraser-size-value class="font-semibold tabular-nums" style="color: var(--cn-accent);">${state.eraserRadius * 2}px</span>
          </div>
          <input
            id="eraser-size-slider"
            type="range"
            min="6"
            max="50"
            step="2"
            value="${state.eraserRadius}"
            data-eraser-size-slider
            style="touch-action: pan-x; accent-color: var(--cn-accent);"
            class="w-full h-2 rounded-lg cursor-pointer"
          />
          <div class="flex items-center justify-center py-2">
            <span
              data-eraser-preview
              class="rounded-full border-2 inline-block"
              style="width: ${Math.min(56, state.eraserRadius * 2)}px; height: ${Math.min(56, state.eraserRadius * 2)}px; border-color: var(--cn-text-muted);"
            ></span>
          </div>
        </div>
      `;
}

export function bindEraserPopoverEvents(
  el: HTMLElement,
  callbacks: EraserPopoverCallbacks,
): void {
  el.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
    callbacks.onClose();
  });

  const slider = el.querySelector<HTMLInputElement>('[data-eraser-size-slider]');
  const label = el.querySelector<HTMLElement>('[data-eraser-size-value]');
  const preview = el.querySelector<HTMLElement>('[data-eraser-preview]');
  slider?.addEventListener('input', () => {
    const radius = Number(slider.value);
    callbacks.onRadiusChange(radius);
    if (label) label.textContent = `${radius * 2}px`;
    if (preview) {
      const d = Math.min(56, radius * 2);
      preview.style.width = `${d}px`;
      preview.style.height = `${d}px`;
    }
  });
}

// ---- 4. 用紙・表紙・設定ポップオーバー ----

export interface BgPopoverState {
  currentTheme: BackgroundTheme;
  currentPattern: BackgroundPattern;
  pagePatternOverride?: BackgroundPattern;
  isPaged: boolean;
  currentSizePreset: PageSizePreset;
  activePage: Pick<Page, 'orientation' | 'width' | 'height'>;
  cover: NotebookCover;
  strictPalmRejection: boolean;
  multiFingerTapUndo: boolean;
}

export interface BgPopoverCallbacks {
  onClose: () => void;
  onSetTheme: (theme: BackgroundTheme) => void;
  onSetPattern: (pattern: BackgroundPattern) => void;
  onSetPageSize: (preset: Exclude<PageSizePreset, 'infinite' | 'custom'>) => void;
  onSetPageOrientation: (orientation: PageOrientation) => void;
  onSetPagePatternOverride: (override: BackgroundPattern | undefined) => void;
  onToggleCover: () => void;
  /**
   * 表紙カラー変更。実装側（CanvasView）は home.ts と同様に
   * `imageDataUrl: undefined` を併せてクリアすること（カスタム表紙画像が
   * 新しい色/柄を覆い続けるバグの修正）。
   */
  onCoverColorChange: (color: string) => void;
  /** 表紙柄変更。実装側は imageDataUrl: undefined を併せてクリアすること。 */
  onCoverPatternChange: (pattern: CoverPattern) => void;
  onToggleStrictPalm: () => void;
  onToggleMultiTap: () => void;
}

export function renderBgPopover(state: BgPopoverState): string {
  const currentTheme = state.currentTheme;
  const currentPattern = state.currentPattern;
  const pagePatternOverride = state.pagePatternOverride;
  const isPaged = state.isPaged;
  const currentSizePreset = state.currentSizePreset;
  const currentOrientation = resolvePageOrientation(state.activePage);
  const cover = state.cover;

  return `
      <div class="flex items-center justify-between">
        <span class="text-sm font-semibold">用紙・表紙・設定</span>
        <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium" style="color: var(--cn-text-muted);">用紙テーマ</div>
        <div class="grid grid-cols-3 gap-2">
          ${THEME_OPTIONS.map((t) => {
            const tokens = getThemeTokens(t.id);
            const active = currentTheme === t.id;
            return `
              <button
                type="button"
                data-set-theme="${escapeHtml(t.id)}"
                class="cn-btn flex flex-col items-center gap-1 py-2 px-2 rounded-xl border text-xs font-medium"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-hover)' : 'transparent'
                }; color: var(--cn-text);"
              >
                <span class="w-5 h-5 rounded-full border" style="background-color: ${escapeHtml(tokens.canvasBg)}; border-color: var(--cn-border);"></span>
                <span>${escapeHtml(t.label)}</span>
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium" style="color: var(--cn-text-muted);">ノート共通の罫線パターン</div>
        <div class="grid grid-cols-4 gap-1.5">
          ${PATTERN_OPTIONS.map((p) => {
            const active = currentPattern === p.id;
            return `
              <button
                type="button"
                data-set-pattern="${escapeHtml(p.id)}"
                class="cn-btn py-1.5 px-2 rounded-xl border text-xs font-medium"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-active-bg)' : 'transparent'
                }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
              >
                ${escapeHtml(p.label)}
              </button>
            `;
          }).join('')}
        </div>
      </div>

      ${
        isPaged
          ? `
            <!-- このページの用紙サイズ・向き・罫線上書き（Task 7） -->
            <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">このページの用紙サイズ・向き</div>
              <div class="flex items-center gap-1.5">
                <div class="grid grid-cols-3 gap-1 flex-1">
                  ${(['a4', 'b5', 'letter'] as const)
                    .map((preset) => {
                      const active = currentSizePreset === preset;
                      return `
                        <button
                          type="button"
                          data-set-page-size="${escapeHtml(preset)}"
                          class="cn-btn py-1.5 rounded-lg border text-xs font-medium"
                          style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                            active ? 'var(--cn-active-bg)' : 'transparent'
                          }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                        >${escapeHtml(PAGE_SIZE_PRESETS[preset].label)}</button>
                      `;
                    })
                    .join('')}
                </div>
                <div class="grid grid-cols-2 gap-1 shrink-0">
                  ${(['portrait', 'landscape'] as const)
                    .map((ori) => {
                      const active = currentOrientation === ori;
                      return `
                        <button
                          type="button"
                          data-set-page-orientation="${escapeHtml(ori)}"
                          class="cn-btn py-1.5 px-2 rounded-lg border text-xs font-medium"
                          style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                            active ? 'var(--cn-hover)' : 'transparent'
                          }; color: var(--cn-text);"
                        >${ori === 'portrait' ? '縦' : '横'}</button>
                      `;
                    })
                    .join('')}
                </div>
              </div>

              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">このページの罫線（上書き）</div>
              <div class="grid grid-cols-5 gap-1">
                <button
                  type="button"
                  data-set-page-pattern="inherit"
                  class="cn-btn py-1 rounded-lg border text-[11px] font-medium"
                  style="border-color: ${!pagePatternOverride ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    !pagePatternOverride ? 'var(--cn-active-bg)' : 'transparent'
                  }; color: ${!pagePatternOverride ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                >共通</button>
                ${PATTERN_OPTIONS.map((p) => {
                  const active = pagePatternOverride === p.id;
                  return `
                    <button
                      type="button"
                      data-set-page-pattern="${escapeHtml(p.id)}"
                      class="cn-btn py-1 rounded-lg border text-[11px] font-medium"
                      style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                        active ? 'var(--cn-active-bg)' : 'transparent'
                      }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                    >${escapeHtml(p.label)}</button>
                  `;
                }).join('')}
              </div>
            </div>
          `
          : ''
      }

      <!-- 表紙デザイン（ホーム画面表示用） -->
      <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium" style="color: var(--cn-text-muted);">ホームの表紙デザイン</span>
          <button
            type="button"
            role="switch"
            aria-checked="${cover.enabled}"
            data-toggle-cover
            class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border"
            style="${
              cover.enabled
                ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
                : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
            }"
          >${cover.enabled ? '表紙あり' : '表紙なし'}</button>
        </div>

        ${
          cover.enabled
            ? `
              <div class="flex items-center justify-between gap-1.5">
                ${COVER_COLORS.map((c) => {
                  const safeColor = sanitizeCssColor(c.value);
                  const active = cover.color === c.value;
                  return `
                    <button
                      type="button"
                      data-cover-color="${escapeHtml(safeColor)}"
                      title="${escapeHtml(c.label)}"
                      class="cn-btn w-7 h-7 rounded-full ${active ? 'ring-2 ring-offset-1 ring-blue-500 scale-105' : ''}"
                      style="background-color: ${escapeHtml(safeColor)}; border: 1.5px solid var(--cn-border);"
                    ></button>
                  `;
                }).join('')}
              </div>
              <div class="grid grid-cols-4 gap-1.5">
                ${COVER_PATTERNS.map((pt) => {
                  const active = cover.pattern === pt.id;
                  return `
                    <button
                      type="button"
                      data-cover-pattern="${escapeHtml(pt.id)}"
                      class="cn-btn py-1 rounded-lg border text-xs font-medium"
                      style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                        active ? 'var(--cn-hover)' : 'transparent'
                      }; color: var(--cn-text);"
                    >${escapeHtml(pt.label)}</button>
                  `;
                }).join('')}
              </div>
            `
            : ''
        }
      </div>

      <div class="pt-2 border-t flex items-center justify-between gap-2" style="border-color: var(--cn-border);">
        <div class="text-xs">
          <div class="font-medium">パームガード強化</div>
          <div style="color: var(--cn-text-muted);">1本指パンを無効化（2本指で移動・ズーム）</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked="${state.strictPalmRejection}"
          data-toggle-strict-palm
          class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border shrink-0"
          style="${
            state.strictPalmRejection
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >${state.strictPalmRejection ? 'ON' : 'OFF'}</button>
      </div>

      <div class="pt-2 border-t flex items-center justify-between gap-2" style="border-color: var(--cn-border);">
        <div class="text-xs">
          <div class="font-medium">2本指/3本指タップで戻す・進む</div>
          <div style="color: var(--cn-text-muted);">2本指＝戻す / 3本指＝進む</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked="${state.multiFingerTapUndo}"
          data-toggle-multitap
          class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border shrink-0"
          style="${
            state.multiFingerTapUndo
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >${state.multiFingerTapUndo ? 'ON' : 'OFF'}</button>
      </div>
    `;
}

export function bindBgPopoverEvents(el: HTMLElement, callbacks: BgPopoverCallbacks): void {
  el.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
    callbacks.onClose();
  });

  el.querySelectorAll<HTMLButtonElement>('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTheme = btn.dataset.setTheme;
      if (!isBackgroundTheme(nextTheme)) return;
      callbacks.onSetTheme(nextTheme);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-set-pattern]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextPattern = btn.dataset.setPattern;
      if (!isBackgroundPattern(nextPattern)) return;
      callbacks.onSetPattern(nextPattern);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-set-page-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.setPageSize;
      if (!isPageSizePreset(preset) || preset === 'infinite' || preset === 'custom') return;
      callbacks.onSetPageSize(preset);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-set-page-orientation]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextOri = btn.dataset.setPageOrientation;
      if (!isPageOrientation(nextOri)) return;
      callbacks.onSetPageOrientation(nextOri);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-set-page-pattern]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.setPagePattern;
      if (val === 'inherit') {
        callbacks.onSetPagePatternOverride(undefined);
        return;
      }
      if (!isBackgroundPattern(val)) return;
      callbacks.onSetPagePatternOverride(val);
    });
  });

  el.querySelector<HTMLButtonElement>('[data-toggle-cover]')?.addEventListener('click', () => {
    callbacks.onToggleCover();
  });

  el.querySelectorAll<HTMLButtonElement>('[data-cover-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const color = btn.dataset.coverColor;
      if (!color) return;
      callbacks.onCoverColorChange(sanitizeCssColor(color));
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-cover-pattern]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pattern = btn.dataset.coverPattern;
      if (!isCoverPattern(pattern)) return;
      callbacks.onCoverPatternChange(pattern);
    });
  });

  el.querySelector<HTMLButtonElement>('[data-toggle-strict-palm]')?.addEventListener('click', () => {
    callbacks.onToggleStrictPalm();
  });

  el.querySelector<HTMLButtonElement>('[data-toggle-multitap]')?.addEventListener('click', () => {
    callbacks.onToggleMultiTap();
  });
}
