# Canvas-note コーディングルール

Canvas-note（TypeScript / Vite / Tailwind CSS / Vanilla DOM / PWA）でコードを追加・変更するときのプロジェクト固有ルールです。

## 1. 責務分離とファイル分割

新機能や修正は、役割に合ったディレクトリへ配置します。

- `src/types/`: データモデル・定数・型定義
- `src/engine/`: キャンバス描画・カメラ・入力処理
- `src/pens/`: ペン定義・手ブレ補正
- `src/tools/`: 消しゴム・投げ縄・履歴管理
- `src/storage/`: IndexedDB・localStorage 永続化
- `src/io/`: インポート・エクスポート・バックアップ・ダウンロード
- `src/sync/`: Google Drive 同期
- `src/ui/`: 画面・モーダル・ツールバー・共通 DOM 補助

### 肥大化の防止

- `src/ui/canvasView.ts` や `src/ui/home.ts` に、新しいモーダル HTML・設定永続化・I/O 処理を直接追加しない。
- 新しい I/O 処理は `src/io/` へ、モーダルや独立した UI 部品は `src/ui/` 配下の専用ファイルへ分離する。
- 1 ファイルは目安として 300〜400 行以内に収め、役割が増えたら早めに分割する。

## 2. 既存ヘルパーの再利用（重複実装の禁止）

以下の処理は自前で書き直さず、既存の共有モジュールを使います。

- ファイルダウンロード: `src/io/download.ts` の `downloadBlob()`（Object URL の破棄漏れを防ぐため）
- `localStorage` 読み書き: `src/storage/localPrefs.ts` の `safeStorage*`（直接 `localStorage` を呼ばない）
- HTML / CSS / 画像 URL の安全処理・用紙プレビュー・向き判定: `src/ui/domUtils.ts`（`escapeHtml`, `sanitizeCssColor`, `sanitizeImageDataUrl`, `buildPaperPreviewCss`, `resolvePageOrientation`）
- テーマ色・インク色の解決: `src/ui/theme.ts`（`getThemeTokens`, `resolveInkColor`）
- ストローク・背景・アセット描画: `src/engine/renderer.ts` および `src/pens/registry.ts` の描画ロジックを再利用し、同じ描画計算を別ファイルに複製しない

## 3. 無駄なコード・リソースリークの防止

- 未使用の関数・型・変数・`export` を残さない。
- 1 箇所からしか呼ばれず意味のない薄いラッパー関数を増やさない。
- デバッグ用の `console.log` や使わなくなった分岐・コメントアウトを残さない。
- `URL.createObjectURL`、イベントリスナー、`requestAnimationFrame`、`setTimeout` / `setInterval` は、必ず対になる解放・解除処理を用意する。

## 4. 安全性と iPadOS / PWA 前提の実装

- `innerHTML` にユーザー入力や保存データを埋め込むときは、必ず `escapeHtml` / `sanitizeCssColor` / `sanitizeImageDataUrl` を通す。
- オフライン PWA として動作させるため、外部 CDN や常時通信を前提にしたライブラリ・アセットを追加しない。
- iPadOS Safari のメモリ上限と Canvas ピクセル上限を意識し、巨大な Canvas を一度に大量生成しない（書き出し時は 1 ページずつ処理して解放する）。

## 5. 実装後の確認

コードを変更したら、最低限以下を実行してエラーがないことを確認します。

```powershell
npm run typecheck
npm run build
```
