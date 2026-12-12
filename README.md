# CanvasNote

完全オフラインで動作する個人向け手書きノートPWA（iPad / Android / PC対応）。  
Vite + TypeScript + Tailwind CSS + IndexedDB（Dexie.js）で構築し、機内モード環境でも起動・描画・自動保存・PDF入出力まで完結する。

- **公開URL（GitHub Pages）**: https://takasugiyusuke.github.io/Canvas-note/

## 主な機能

- **2つのノート形式と表紙管理**
  - **ノート（複数ページ）**: 表紙デザイン（6色×4柄）と複数ページ管理（ページ追加・切替・サムネイル一覧での並び替え／複製／削除）に対応。開くと最後に書いたページ・位置から即再開できる。
  - **無限キャンバス**: ページ境界のない広大なキャンバス。ホーム画面では描いた内容のライブSVGサムネイルを表示する。
- **120Hz対応 2枚Canvas描画エンジン＆自由なカメラ操作**
  - 確定層（`staticCanvas`）とライブ層（`liveCanvas`）を分離し、BBoxビューポートカリングで描画遅延を抑える。
  - 10%〜500%のピンチズーム、自由パン、0°/90°/180°スナップ付きの2本指回転、スタイラス専用モード（初期ON）・パームリジェクションに対応。
  - 用紙テーマは **白／クリーム／ダーク**、罫線は **無地／方眼／ドット／罫線** を切替可能。ダーク時は黒インクを白系へ自動反転表示する（印刷用PDF出力時は本来の黒で出力）。
- **ペン基盤＆5段階手ブレ補正**
  - `PEN_REGISTRY` による拡張可能なペン構造（ミリペン・マーカー・破線の3種）。
  - 速度適応フィルタ＋後処理スムージングによる低遅延手ブレ補正を5段階（オフ 0% / 弱 25% / 標準 50% / 強 70% / 最強 90%）からワンタップで選択できる。
- **編集ツール＆4辺可動ツールバー**
  - **ピクセル消しゴム**: なぞった範囲だけを部分消去（ストローク分割・トリミング方式でベクターPDF出力と両立）。
  - **投げ縄選択**: 囲んだストロークの移動・拡縮・複製・色変更・削除。
  - **Undo / Redo**: 最大50回の差分履歴。ボタン・キーボードショートカット・2本指／3本指タップ（設定でON/OFF可）に対応。
  - **4辺可動ツールバー**: 上・下・左・右の4辺へドラッグ移動し、縦横レイアウトを自動切替する。
- **画像・PDF読み込み＆完全ベクターPDF書き出し**
  - 画像ファイルおよび複数ページPDF（`pdfjs-dist`・workerローカルバンドル）を縦方向に展開配置し、上から手書きできる。
  - `pdf-lib` で手書きストロークを二次ベジェ曲線のPDFベクターパスとして書き出す（白背景・印刷向け／見たまま出力を切替可能）。iPad等ではOS標準の共有シートから保存先フォルダを指定できる。
- **完全オフラインPWA＆自動デプロイ**
  - `vite-plugin-pwa` により、PDFワーカーを含む全アセットを Service Worker で事前キャッシュする。
  - `main` ブランチへのプッシュで GitHub Actions が自動ビルドし、GitHub Pages へ公開する。

## ローカル起動・ビルド

```bash
npm install
npm run dev -- --host   # ローカルPC・同一Wi-FiのiPadからアクセス可能
npm run typecheck       # TypeScript 型チェック
npm run build           # 型チェック＋本番PWAビルド
```

iPad実機での確認手順の詳細は [docs/dev-setup.md](docs/dev-setup.md) を参照。

## 技術スタック

| 領域 | 採用技術 |
| :--- | :--- |
| ビルド / 言語 | Vite + TypeScript |
| スタイリング | Tailwind CSS |
| オフライン / PWA | `vite-plugin-pwa`（Workbox） |
| ローカル永続化 | IndexedDB（`Dexie.js`） |
| PDF読み込み | `pdfjs-dist`（ローカルworkerバンドル） |
| ベクターPDF書き出し | `pdf-lib` |
| デプロイ | GitHub Actions + GitHub Pages |

## ディレクトリ構成

```text
canvas-note/
├── docs/
│   ├── requirements.md          # 要件定義書
│   ├── task-worksheets.md       # タスク別ワークシート・設計決定記録
│   └── dev-setup.md             # ローカル起動・iPad実機確認メモ
├── .github/workflows/
│   └── deploy.yml               # GitHub Pages 自動デプロイ
├── public/
│   └── icons/                   # PWAアプリアイコン（SVG / PNG）
├── src/
│   ├── main.ts                  # エントリポイント（ホーム⇔キャンバス遷移・自動保存）
│   ├── style.css                # ベーススタイル・PWAセーフエリア対策
│   ├── types/
│   │   └── note.ts              # 共通データモデル（唯一の正）
│   ├── storage/
│   │   └── db.ts                # IndexedDB (Dexie.js) 永続化・自動保存
│   ├── pens/
│   │   ├── registry.ts          # PEN_REGISTRY（ミリペン・マーカー・破線）
│   │   └── stabilizer.ts        # 速度適応手ブレ補正＋後処理スムージング
│   ├── engine/
│   │   ├── camera.ts            # 座標変換・ズーム・パン・回転
│   │   ├── renderer.ts          # 2枚Canvas描画・BBoxカリング・背景・オーバーレイ
│   │   └── input.ts             # Pointer Events・パームリジェクション・ジェスチャー
│   ├── tools/
│   │   ├── eraser.ts            # ピクセル消しゴム（部分消去）
│   │   ├── lasso.ts             # 投げ縄選択（移動・拡縮・複製・色変更・削除）
│   │   └── history.ts           # 差分ベース Undo / Redo スタック
│   ├── io/
│   │   ├── importer.ts          # 画像・複数ページPDFの縦展開読み込み
│   │   └── pdfExporter.ts       # 完全ベクターPDF生成＋共有シート保存
│   └── ui/
│       ├── home.ts              # ホーム画面（表紙カード・検索・フィルタ・新規作成）
│       ├── canvasView.ts        # キャンバス画面（固定ヘッダー・4辺可動ツールバー・各種モーダル）
│       └── theme.ts             # 白 / クリーム / ダークテーマ連動・黒インク反転
├── index.html
├── package.json
└── vite.config.ts               # Vite + vite-plugin-pwa 設定
```

## 関連ドキュメント

- [要件定義書（docs/requirements.md）](docs/requirements.md)
- [タスク別ワークシート（docs/task-worksheets.md）](docs/task-worksheets.md)
- [ローカル起動・実機確認メモ（docs/dev-setup.md）](docs/dev-setup.md)
