# CanvasNote

iPad / Web 向けのオフライン対応手書きノートアプリ（Vite + TypeScript + PWA）。

## ドキュメント

- [タスク別ワークシート・ディレクトリ設計](docs/task-worksheets.md)
- [要件定義書（v1.1）](docs/requirements.md)

## ディレクトリ構成

```text
canvas-note/
├── docs/
│   ├── requirements.md          # 要件定義書（v1.1）
│   └── task-worksheets.md       # ディレクトリ設計＆軽量タスク別ワークシート
├── .github/workflows/           # GitHub Pages 自動デプロイ（Task 6）
├── public/
│   └── icons/                   # PWAアプリアイコン（Task 6）
└── src/
    ├── main.ts                  # エントリポイント
    ├── types/
    │   └── note.ts              # 共通データモデル（唯一の正）
    ├── storage/
    │   └── db.ts                # IndexedDB (Dexie.js) 永続化・ノート一覧
    ├── pens/
    │   ├── registry.ts          # PEN_REGISTRY（ペン種登録）
    │   └── stabilizer.ts        # 速度適応手ブレ補正＋後処理スムージング
    ├── engine/
    │   ├── camera.ts            # 座標変換・ピンチズーム・パン
    │   ├── renderer.ts          # 2枚Canvas描画（確定層 / ライブ層）＋背景
    │   └── input.ts             # Pointer Events・パームリジェクション・ジェスチャー
    ├── tools/
    │   ├── eraser.ts            # ストローク単位消しゴム
    │   ├── lasso.ts             # 投げ縄選択
    │   └── history.ts           # Undo / Redo スタック
    ├── io/
    │   ├── importer.ts          # 画像・複数ページPDFの縦展開読み込み
    │   └── pdfExporter.ts       # 1枚ベクターPDF生成＋共有シート保存
    └── ui/
        ├── toolbar.ts           # 4辺可動ツールバー（誤ズーム抑止付き）
        ├── popovers.ts          # ペン設定・背景設定・PDF出力モーダル
        └── theme.ts             # ライト / クリーム / ダークUI連動
```

> `package.json`、`vite.config.ts`、`index.html` は Task 1、`.github/workflows/deploy.yml` は Task 6 で追加します。
