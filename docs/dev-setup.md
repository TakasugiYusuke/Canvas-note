# ローカル開発・起動メモ

本番（GitHub Pages）とは別の、ローカルPCおよびiPad実機（同一Wi-Fi）で動作確認するための手順メモ。

## 1. 初回セットアップ（PCにリポジトリがない場合）

作業用フォルダでターミナルを開き、以下を実行する。

```bash
git clone https://github.com/TakasugiYusuke/Canvas-note.git
cd Canvas-note
npm install
```

## 2. 開発サーバの起動（2回目以降）

リポジトリフォルダ（`Canvas-note`）内で実行する。

```bash
git pull
npm install
npm run dev -- --host
```

> `package.json` が変わっていない場合は `npm install` を省略してもよい。

## 3. ブラウザで開く

起動するとターミナルに URL が表示される。

- **PCから確認する**：`Local: http://localhost:5173/` をブラウザで開く
- **iPadから確認する**：PCと同じWi-Fiに接続し、`Network: http://192.168.x.x:5173/` を Safari で開く

終了するときはターミナルで `Ctrl + C` を押す。

## 4. よく使うチェックコマンド

```bash
# TypeScript の型チェック
npm run typecheck

# 本番ビルド確認
npm run build
```

## 5. Googleドライブ同期の初回セットアップ（5ステップ）

CanvasNote はサーバーレスPWAのため、Googleドライブ同期を使う場合は自分の Google Cloud プロジェクトで OAuth クライアントID を1回だけ発行する（完全無料・個人利用ならGoogleの審査不要）。

1. [Google Cloud Console](https://console.cloud.google.com/apis/library/drive.googleapis.com) を開き、プロジェクトを新規作成（例：`CanvasNote`）して **Google Drive API** を「有効にする」。
2. 左メニュー「APIとサービス」→「OAuth 同意画面」→ ユーザータイプ **外部** を選択し、アプリ名（`CanvasNote`）とメールアドレスを入力して保存。
3. 同じ画面の **テストユーザー** に、自分が使う Google アカウントのメールアドレスを追加する。
4. 「認証情報」→「＋認証情報を作成」→「OAuth クライアント ID」→ アプリケーションの種類 **ウェブ アプリケーション** を選択。
   - **承認済みの JavaScript 生成元** に、使うURL（例：`https://takasugiyusuke.github.io`、ローカル検証もするなら `http://localhost:5173`）を追加。
   - 承認済みのリダイレクト URI は空欄のままでOK。
5. 発行されたクライアントID（`xxxxx.apps.googleusercontent.com`）を設定する：
   - **おすすめ（自動反映）**：GitHub リポジトリの `Settings → Secrets and variables → Actions → New repository secret` で、名前 `VITE_GOOGLE_CLIENT_ID`・値にクライアントIDを登録し、再デプロイする（iPad・PC どの端末でも入力不要になる）。
   - **すぐ試す場合**：CanvasNote のホーム画面右上「Drive同期」モーダルの入力欄に直接貼り付けて「保存」→「Googleドライブと連携して同期」を押す。
