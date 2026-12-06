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
