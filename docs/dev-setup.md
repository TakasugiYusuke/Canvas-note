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

## 5. Googleドライブ同期の初回セットアップ（Google Auth Platform 新UI対応）

CanvasNote はサーバーレスPWAのため、Googleドライブ同期を使う場合は自分の Google Cloud プロジェクトで OAuth クライアントID を1回だけ発行する（完全無料・個人利用ならGoogleの審査不要）。

1. **Google Drive API を有効化**
   - [Google Drive API ページ](https://console.cloud.google.com/apis/library/drive.googleapis.com) を開き、プロジェクトを選択（または新規作成：`CanvasNote`）して **「有効にする」** を押す。
2. **Google Auth Platform の初期設定**
   - [Google Auth Platform（概要）](https://console.cloud.google.com/auth/overview) を開き、**「開始」** をクリック。
   - アプリ名（`CanvasNote`）・ユーザーサポートメール・対象 **「外部」**・連絡先メールを入力して **「作成」**。
3. **テストユーザーに自分の Gmail を追加**
   - Google Auth Platform の左メニュー **「対象」** → テストユーザー欄の **「+ Add users」** から、自分が使う Google アカウント（Gmail）を追加して保存。
   - （任意）左メニュー **「データアクセス」** →「スコープを追加または削除」から `.../auth/drive.file` を追加しておくと確実。
4. **OAuth クライアント ID を作成**
   - 左メニュー **「クライアント」** → **「+ クライアントを作成」** をクリック。
   - アプリケーションの種類で **「ウェブ アプリケーション」** を選択。
   - **「承認済みの JavaScript 生成元」** に、公開URL（例：`https://takasugiyusuke.github.io`、ローカル検証もするなら `http://localhost:5173`）を追加。
   - **「承認済みのリダイレクト URI」** は空欄のままでOK → **「作成」**。
5. **クライアント ID をアプリへ設定**
   - 発行された **クライアント ID**（`xxxxx.apps.googleusercontent.com`）をコピーする（クライアント シークレットは不要）。
   - **おすすめ（iPad/PC どこでも入力不要になる）**：GitHub リポジトリの `Settings → Secrets and variables → Actions → New repository secret` で、名前 `VITE_GOOGLE_CLIENT_ID`・値にクライアントIDを登録し、再デプロイ。
   - **すぐ試す場合**：CanvasNote のホーム画面右上「Drive同期」モーダルの入力欄に直接貼り付けて「保存」→「Googleドライブと連携して同期」を押す。
   - ※ 初回ログイン時のみ「このアプリは Google で確認されていません」という警告画面が出るため、左下の **「詳細」→「CanvasNote（安全ではないページ）に移動」** を押して許可する。
