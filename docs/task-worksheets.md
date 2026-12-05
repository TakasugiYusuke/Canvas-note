# CanvasNote 本番ディレクトリ設計＆軽量タスク別ワークシート

## 1. 本番リポジトリ構成（Vite + TypeScript + PWA）

1機能＝1モジュールに分離し、どのファイルを触れば何が変わるかを常に把握できる構造にする。

```text
canvas-note/
├── docs/
│   ├── requirements.md          # 要件定義書（v1.1）
│   └── task-worksheets.md       # 本ドキュメント
├── .github/workflows/
│   └── deploy.yml               # GitHub Pages 自動デプロイ
├── public/
│   └── icons/                   # PWAアプリアイコン
├── src/
│   ├── main.ts                  # エントリポイント
│   ├── types/
│   │   └── note.ts              # 共通データモデル（唯一の正）
│   ├── storage/
│   │   └── db.ts                # IndexedDB (Dexie.js) 永続化・ノート一覧
│   ├── pens/
│   │   ├── registry.ts          # PEN_REGISTRY（1件追加でペン種を増やせる）
│   │   └── stabilizer.ts        # 速度適応手ブレ補正＋後処理スムージング
│   ├── engine/
│   │   ├── camera.ts            # 座標変換・ピンチズーム・パン
│   │   ├── renderer.ts          # 2枚Canvas描画（確定層 / ライブ層）＋背景
│   │   └── input.ts             # Pointer Events・パームリジェクション・ジェスチャー
│   ├── tools/
│   │   ├── eraser.ts            # ストローク単位消しゴム
│   │   ├── lasso.ts             # 投げ縄選択（移動・拡縮・複製・色変更・削除）
│   │   └── history.ts           # Undo / Redo スタック
│   ├── io/
│   │   ├── importer.ts          # 画像・複数ページPDFの縦展開読み込み
│   │   └── pdfExporter.ts       # 1枚ベクターPDF生成＋共有シート保存
│   └── ui/
│       ├── toolbar.ts           # 4辺可動ツールバー（誤ズーム抑止付き）
│       ├── popovers.ts          # ペン設定・背景設定・PDF出力モーダル
│       └── theme.ts             # ライト / クリーム / ダークUI連動
├── index.html
├── package.json
└── vite.config.ts               # vite-plugin-pwa 設定
```

### メンテナンスを守る3つのルール
1. **1タスク＝1コミット（または1ブランチ）**：一度に複数タスクをAIへ投げず、1枚ずつ動作確認してから次へ進む。
2. **`src/types/note.ts` を唯一の正にする**：保存形式・描画・PDF出力のすべてがこの型を参照し、データ構造のズレを防ぐ。
3. **UIと描画エンジンを混ぜない**：`src/ui/` はボタン操作を受け取って `engine` / `tools` の関数を呼ぶだけにし、描画ロジックを書かない。

---

## 2. 軽量タスク別ワークシート（MVP：Task 1 〜 Task 6）

### Task 1：プロジェクト初期化・データモデル・IndexedDB保存

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 無限キャンバスと将来のページ型ノートの両方を扱えるデータ土台と、オフライン自動保存を作る |
| **対象ファイル** | `package.json`, `vite.config.ts`, `src/types/note.ts`, `src/storage/db.ts` |
| **実装内容** | Vite + TypeScript + Tailwind CSS を初期化。`Notebook`（`mode: 'infinite' \| 'paged'`）, `Page`, `Stroke`, `Asset` の型を定義。`Dexie.js` でノート一覧の作成・読込・自動保存・削除を実装し、`navigator.storage.persist()` を呼び出す |
| **完了条件** | `npm run dev -- --host` で起動でき、リロードしても保存したテストノートがIndexedDBから復元される |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 1** のみ実装して。完了後に型チェック（`tsc --noEmit`）とローカル起動を確認して報告して。

---

### Task 2：2枚Canvas描画エンジン・カメラ・背景（ダーク最適化）

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 120Hz実機でも引っかからない2層Canvas構造と、見やすい背景テーマ・パターンを作る |
| **対象ファイル** | `src/engine/camera.ts`, `src/engine/renderer.ts`, `src/engine/input.ts`, `src/ui/theme.ts` |
| **実装内容** | `staticCanvas`（背景・画像・確定済みストローク）と `liveCanvas`（描画中の1本＋選択枠）を2枚重ねで分離。画面外ストロークをスキップするBBoxカリングを実装。2本指ピンチズーム・パン、Apple Pencil専用モードを実装。背景（白／クリーム／ダーク × 無地／方眼／ドット／罫線）を描画し、**ダーク時はUI・方眼線・インク色のコントラストを最適化**する |
| **完了条件** | iPad ProのSafari（120Hz）で数百本描いても描画中の遅延が増えず、ダークモードでも方眼とツールバーが見やすい |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 2** のみ実装して。既存の `src/types/note.ts` を崩さず、`staticCanvas` と `liveCanvas` の2層分離を徹底して。

---

### Task 3：拡張可能なペン基盤（`PEN_REGISTRY`）＆低遅延手ブレ補正

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 後から1オブジェクト足すだけでペンを増やせる仕組みと、遅れを感じにくい手ブレ補正を組み込む |
| **対象ファイル** | `src/pens/registry.ts`, `src/pens/stabilizer.ts` |
| **実装内容** | `PEN_REGISTRY` に `millipen`（ミリペン）, `highlighter`（背面半透明マーカー）, `dashed`（破線）, `pencil`（えんぴつ風）を登録。`getCoalescedEvents()` による高頻度取得＋速度適応フィルタ＋ペン先リアルタイム追従＋ペン離し後スムージングを実装 |
| **完了条件** | ペン種を切替えて描画でき、手ブレ補正スライダー（0%〜90%）を変えてもペン先の追従遅れが気にならない |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 3** のみ実装して。`src/pens/registry.ts` は新規ペンを1オブジェクト追加するだけでUIと描画の両方に自動反映される設計にして。

---

### Task 4：編集ツール＆4辺可動ツールバー（誤ズーム抑止）

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 実用ノートに必要な編集操作と、iPadで誤動作しない可動ツールバーを作る |
| **対象ファイル** | `src/tools/eraser.ts`, `src/tools/lasso.ts`, `src/tools/history.ts`, `src/ui/toolbar.ts`, `src/ui/popovers.ts` |
| **実装内容** | ストローク単位消しゴム、投げ縄選択（移動・右下ハンドル拡縮・複製・色変更・削除）、Undo/Redo（ボタン＋2本指／3本指タップ）を実装。ツールバーを**上・左・右・下の4辺にドック移動**（縦横レイアウト自動切替）できるようにする。**UI全体へ `touch-action: none` と `gesturestart`/`gesturechange` の抑止**を適用し、ツールバー付近のピンチでSafari側が拡大される現象を防ぐ |
| **完了条件** | iPad実機でツールバーを左右に動かして描け、ツールバー上でピンチしてもページ全体が拡大されない |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 4** のみ実装して。iPadOS Safariでツールバー周辺のピンチズームが絶対に暴発しないようイベント抑止も入れて。

---

### Task 5：画像・PDF読み込み＆1枚まるごとベクターPDF書き出し（保存先指定）

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 講義資料PDFの縦展開と、色化け・レイアウト崩れのない1枚PDF出力（保存先選択付き）を実装する |
| **対象ファイル** | `src/io/importer.ts`, `src/io/pdfExporter.ts` |
| **実装内容** | 画像読み込み配置、複数ページPDF（`pdfjs-dist`）の縦展開配置を実装。`pdf-lib` でバウンディングボックス＋余白の**1枚まるごとベクターPDF**を生成（見たまま出力／白背景・印刷向け出力を切替可能）。書き出し時は **`navigator.share({ files })`（iPadOS共有シート）** を優先して呼び出し、「"ファイル"に保存」等から保存先フォルダを指定できるようにする（非対応ブラウザは通常ダウンロードへフォールバック） |
| **完了条件** | 複数ページPDFを読み込んで上から手書きでき、書き出し時にiPadの共有シートが開いて好きなフォルダへ色化けゼロのPDFを保存できる |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 5** のみ実装して。PDF出力は `navigator.share` による共有シート優先＋通常ダウンロードフォールバックにして。

---

### Task 6：完全オフラインPWA化＆GitHub Pages自動デプロイ

| 項目 | 内容 |
| :--- | :--- |
| **目的** | 機内モードでも動くPWAとして仕上げ、GitHubへプッシュするだけでiPad版を更新できるようにする |
| **対象ファイル** | `vite.config.ts`, `public/icons/*`, `.github/workflows/deploy.yml` |
| **実装内容** | `vite-plugin-pwa` を導入し、JS/CSS/PDFライブラリ一式をService Workerで事前キャッシュ（完全オフライン動作）。Web App Manifest（`display: "standalone"`）とアイコンを設定。`main` ブランチへのプッシュでGitHub Pagesへ自動ビルド＆公開するWorkflowを作成 |
| **完了条件** | iPad ProのSafariから公開URLを開き「ホーム画面に追加」→ **機内モードON** の状態で起動・描画・保存・PDF出力がすべて動く |

> **AIへの指示テンプレ**
> `docs/task-worksheets.md` の **Task 6** のみ実装して。CDN依存を残さず、オフライン時に `pdfjs-dist` のworkerも含めてローカルバンドルから動くようにして。

---

## 3. Phase 2 ワークシート予約枠（MVPが実機で常用できてから）

| タスク | 内容 |
| :--- | :--- |
| **Task 7：ページ型ノートモード** | GoodNotes的な定型ページ（A4/B5等）の追加・並び替え・サムネイル一覧・ページ単位PDF書き出し |
| **Task 8：フォルダ・表紙管理** | フォルダ階層、ノート表紙・サムネイル、お気に入り・検索 |
| **Task 9：Googleドライブ同期** | Google OAuth 2.0ログイン、専用フォルダへの自動バックアップ／差分同期 |
