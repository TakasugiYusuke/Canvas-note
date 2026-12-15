# CanvasNote 第 1 段階（リアルタイム同期）詳細設計書（v1.0）

> 関連ドキュメント：
> - [リアルタイム同期・クラウド同期 要件定義書](./realtime-cloud-sync-requirements.md)
> - [プロジェクト コーディングルール](../AGENTS.md)

このドキュメントは、第 1 段階「Cloudflare Workers + Durable Objects による 1 対 1 リアルタイム同期」を迷わず実装するための詳細設計書および実装タスク手順書である。

---

## 1. 設計方針と守るべき制約

- 既存ルール（`AGENTS.md`）の遵守
    - `src/ui/canvasView.ts` や `src/ui/home.ts` にモーダル HTML や通信ロジックを直接書かない。通信は `src/realtime/`、モーダル UI は `src/ui/realtimeModal.ts` へ分離する。
    - 1 ファイル 300〜400 行以内を目安にする。
    - `innerHTML` にユーザー入力や外部受信データ（ノートタイトル・エラー文・コード等）を埋め込む際は必ず `src/ui/domUtils.ts` の `escapeHtml()` を通す。
    - `localStorage` の読み書きは直接呼ばず `src/storage/localPrefs.ts` の `safeStorage*` を使う。
    - オフライン PWA 前提のため、QR コード生成等に外部 CDN や外部 API を使わない（ローカルバンドルする）。
    - WebSocket、`setTimeout`、イベントリスナーは `destroy()` / `unmount()` で必ず解放する。
- 型定義の共有
    - `src/types/note.ts`、`src/tools/history.ts`、`src/types/realtimeSync.ts` をフロントエンド（`src/`）とバックエンド（`worker/`）の双方から参照する。
- 第 1 段階のスコープ境界
    - 対象：確定ストロークの追加・消去・投げ縄変更・Undo/Redo、ページ追加・削除・並び替え・切替、背景設定変更、カメラ追従トグル、参加側の一時セッション表示＋ワンクリック保存。
    - 対象外：ペン移動中のライブ描画、画像・PDF アセットのバイナリ同期（第 2 段階の R2 導入時に実装）。

---

## 2. ディレクトリ・ファイル構成

### 2.1 新規作成ファイル

| パス | 役割 |
| :--- | :--- |
| `src/types/realtimeSync.ts` | HTTP API・WebSocket メッセージ・接続状態の共通型定義（フロント・Worker 共通） |
| `src/realtime/realtimeClient.ts` | ルーム作成 API 呼び出し、WebSocket 接続管理、指数バックオフ再接続、カメラ送信間引き |
| `src/realtime/sessionApplier.ts` | 受信メッセージの `Notebook` 適用、スナップショット生成（アセットバイナリ除外） |
| `src/ui/realtimeModal.ts` | 「共有開始モーダル（コード・QR・URL コピー・終了）」および「コード参加モーダル」 |
| `worker/package.json` | Worker 専用依存（`wrangler`, `@cloudflare/workers-types`, `typescript`） |
| `worker/tsconfig.json` | `../src/types/` と `../src/tools/history.ts` を参照できる TypeScript 設定 |
| `worker/wrangler.jsonc` | Cloudflare Workers + SQLite-backed Durable Objects 設定 |
| `worker/src/index.ts` | HTTP ルーティング、CORS 制御、`resolveOwnerId()` の先行定義、ルーム生成・参加検証 |
| `worker/src/syncRoom.ts` | Durable Object `SyncRoom`（WebSocket Hibernation API、定員 2 台制御、中継、自動破棄） |

### 2.2 既存変更ファイル（最小限のフックのみ）

| パス | 変更内容 |
| :--- | :--- |
| `package.json` | QR コードローカル生成用 `qrcode` と `@types/qrcode` を追加 |
| `src/tools/history.ts` | `applyHistoryCommand()` を `export` し、`undo()` / `redo()` の戻り値に適用した `command` を追加 |
| `src/ui/canvasNavHeader.ts` | 「ライブ共有」ボタン、接続状態バッジ、「視点追従」トグル、一時セッション時の「この端末に保存」ボタンを追加 |
| `src/ui/canvasView.ts` | `RealtimeClient` 連携（編集確定時の送信、受信メッセージ適用、カメラ追従、モーダル呼び出し、破棄時の切断） |
| `src/ui/home.ts` | ホームヘッダーに「コードで参加」ボタンと `onJoinRealtimeSession` コールバックを追加 |
| `src/main.ts` | 起動時クエリ `?join=XXXXXX` の処理、参加モーダル起動、一時セッションでの `openCanvas()` とローカル保存昇格処理 |

---

## 3. 共通プロトコル・型定義（`src/types/realtimeSync.ts`）

### 3.1 接続コードとロール

- 接続コード形式：誤読しやすい文字（`0, O, 1, I, L`）を除いた英大文字＋数字 6 文字（文字種：`23456789ABCDEFGHJKMNPQRSTUVWXYZ`）。
- 参加ロール：`'host'`（共有を開始した側）または `'guest'`（コードで参加した側）。
- 定員：1 ルームあたり `host` 1 台 + `guest` 1 台の最大 2 台。

### 3.2 HTTP API 仕様

ベース URL はフロントエンドの環境変数 `import.meta.env.VITE_SYNC_API_BASE`（例：`https://canvas-note-sync.xxx.workers.dev`、未設定時は共有 UI に未設定ガイドを表示）から取得する。

1. `POST /api/rooms`
    - 目的：新しい一時共有ルームを作成する。
    - リクエストボディ：なし（空 JSON `{}`）。
    - レスポンス `201 Created`：
      ```ts
      export interface CreateRoomResponse {
        roomCode: string;     // 6桁コード（例: "A7K9M2"）
        hostToken: string;    // ホスト再接続用のランダムトークン（UUID）
        expiresAt: number;    // 初期有効期限（epoch ms、現在 + 3時間）
      }
      ```
2. `GET /api/rooms/:roomCode`
    - 目的：参加前にルームの存在と空き枠を確認する。
    - レスポンス `200 OK`：
      ```ts
      export interface RoomStatusResponse {
        exists: boolean;
        joinable: boolean;    // guest枠が空いているか
        expiresAt?: number;
      }
      ```
3. `GET /api/rooms/:roomCode/ws?role=host|guest&token=...`
    - 目的：WebSocket へアップグレード接続する。
    - `role=host` は `token`（`hostToken`）一致が必須。
    - `role=guest` は初回接続時に `token` 省略可（接続後にサーバーから `guestToken` を発行し、再接続時はその `guestToken` を渡す）。
    - ルーム不在時は `404`、定員超過時は `409 Conflict` を返す。

### 3.3 WebSocket メッセージ型（JSON）

```ts
import type { BackgroundSettings, CameraState, Notebook, Page } from './note';
import type { HistoryCommand } from '../tools/history';

export type RealtimeRole = 'host' | 'guest';

export type RealtimeConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

/**
 * 第1段階の同期用スナップショット。
 * Notebookから画像・PDFのバイナリデータ（dataUrl）を除去した軽量版。
 */
export interface RealtimeNotebookSnapshot {
  notebook: Notebook;
  /** アセットを含んでいた場合 true（参加側への注意表示用） */
  omittedAssetsCount: number;
}

/** ページ構成の変更種別 */
export type PageStructureOp =
  | { kind: 'add'; page: Page; insertIndex: number; activePageId: string }
  | { kind: 'delete'; pageIds: string[]; nextActivePageId: string }
  | { kind: 'reorder'; pageOrder: string[] }
  | { kind: 'select'; activePageId: string };

/** クライアント → サーバー / サーバー → 相手クライアント */
export type RealtimeMessage =
  // 接続確立直後にサーバーから自端末へ通知
  | {
      type: 'welcome';
      role: RealtimeRole;
      clientToken: string;
      peerConnected: boolean;
    }
  // 相手端末の参加・離脱通知
  | {
      type: 'peer_status';
      peerConnected: boolean;
    }
  // 開始側 → サーバー → 参加側：ノート全体の初期同期・再同期
  | {
      type: 'snapshot';
      payload: RealtimeNotebookSnapshot;
    }
  // 参加側 → サーバー → 開始側：再接続時に最新スナップショットを要求
  | {
      type: 'request_snapshot';
    }
  // 差分編集コマンド（ストローク追加・消しゴム・投げ縄・Undo/Redo）
  | {
      type: 'history_op';
      opId: string;
      pageId: string;
      direction: 'apply' | 'undo' | 'redo';
      command: HistoryCommand;
      updatedAt: number;
    }
  // ページ追加・削除・並び替え・アクティブページ切替
  | {
      type: 'page_op';
      opId: string;
      op: PageStructureOp;
      updatedAt: number;
    }
  // 背景設定（テーマ・罫線・グリッド間隔）およびタイトル変更
  | {
      type: 'meta_op';
      opId: string;
      title?: string;
      background?: BackgroundSettings;
      pagePatternOverride?: { pageId: string; pattern: BackgroundSettings['pattern'] | null };
      updatedAt: number;
    }
  // カメラ位置・ページ共有（追従ON時の相手側カメラ連動用、120msスロットル）
  | {
      type: 'camera';
      pageId: string;
      camera: CameraState;
    }
  // 開始側が明示的にセッションを終了したときの通知
  | {
      type: 'room_closed';
      reason: 'host_ended' | 'expired';
    }
  // サーバーからのエラー通知
  | {
      type: 'error';
      code: 'ROOM_FULL' | 'UNAUTHORIZED' | 'PAYLOAD_TOO_LARGE' | 'INVALID_MESSAGE';
      message: string;
    };
```

### 3.4 メッセージサイズ上限とアセット除外ルール

- Cloudflare Workers の WebSocket は 1 メッセージ最大 1 MiB。
- `buildRealtimeSnapshot(notebook)`（`src/realtime/sessionApplier.ts`）では以下を行う：
    - 各ページの `assets` 配列を空 `[]` に置き換え、除外した件数を `omittedAssetsCount` に記録する。
    - `notebook.cover.imageDataUrl` も帯域節約のため除外する。
    - `history_op` で送信する `HistoryCommand` からも `removedAssets` / `addedAssets` を取り除く（第 1 段階ではストロークのみ同期する）。
    - JSON シリアライズ後のバイト長が `900_000` バイト（約 900 KB）を超える場合、クライアント側で送信を抑止して警告を表示する。

---

## 4. バックエンド設計（`worker/`）

### 4.1 Wrangler 設定（`worker/wrangler.jsonc`）

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "canvas-note-sync",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "durable_objects": {
    "bindings": [
      {
        "name": "SYNC_ROOM",
        "class_name": "SyncRoom"
      }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["SyncRoom"]
    }
  ],
  "vars": {
    "ALLOWED_ORIGINS": "https://takasugiyusuke.github.io,http://localhost:5173,http://127.0.0.1:5173"
  }
}
```

- `new_sqlite_classes` を指定し、Workers Free プランでも利用可能な SQLite-backed Durable Objects を使用する。

### 4.2 Workers エントリポイント（`worker/src/index.ts`）

- CORS 処理：
    - `env.ALLOWED_ORIGINS`（カンマ区切り）とリクエストの `Origin` ヘッダーを照合し、一致する場合のみ `Access-Control-Allow-Origin` を返す。
    - `OPTIONS` プリフライトリクエストに `204` で応答する。
- 将来の第 2・第 3 段階を見据えた認証解決フック：
    ```ts
    /**
     * 第1段階では匿名一時セッション（null）を返す。
     * 第2段階では同期パスフレーズから固定 ownerId、第3段階では JWT からユーザー別 ownerId を返す。
     */
    export async function resolveOwnerId(_request: Request, _env: Env): Promise<string | null> {
      return null;
    }
    ```
- ルーティング：
    - `POST /api/rooms`：6 桁の `roomCode` を生成し、`env.SYNC_ROOM.idFromName(roomCode)` の Durable Object へ初期化リクエスト（`POST /internal/init`）を送る。万一既存ルームと衝突した場合は最大 5 回再生成する。
    - `GET /api/rooms/:roomCode`：対応する Durable Object へ `GET /internal/status` を転送する。
    - `GET /api/rooms/:roomCode/ws`：`Upgrade: websocket` ヘッダーを確認し、対応する Durable Object へリクエストをそのまま転送する。

### 4.3 Durable Object `SyncRoom`（`worker/src/syncRoom.ts`）

WebSocket Hibernation API を使用する。メモリ上の変数だけに依存すると休止（Hibernation）復帰時に消えるため、永続が必要なメタ情報は `ctx.storage`（SQLite KV）に保存し、接続ごとのロール情報は `ws.serializeAttachment()` に保存する。

- 永続ストレージキー（`ctx.storage`）：
    - `meta`: `{ roomCode: string; hostToken: string; guestToken: string | null; createdAt: number; expiresAt: number; closed: boolean }`
- WebSocket 添付データ（`ws.serializeAttachment`）：
    - `{ role: 'host' | 'guest'; token: string }`
- 接続受付（`fetch`）：
    1. `meta` が未存在または `closed === true` または `Date.now() > meta.expiresAt` なら `404` を返す。
    2. `role === 'host'` の場合：`token !== meta.hostToken` なら `403` を返す。既存の `host` 接続が残っていれば `ws.close(4001, 'replaced')` で閉じて新しい接続を受け入れる（再接続をスムーズにするため）。
    3. `role === 'guest'` の場合：
        - 既に別の `guest` が接続中かつ `token !== meta.guestToken` なら `409 Conflict`（定員超過）を返す。
        - `meta.guestToken` が未設定なら新規 UUID を発行して保存する。既に設定済みで `guest` が切断状態なら、トークン一致または空き枠として受け入れる。
    4. `const pair = new WebSocketPair()` を作成し、`this.ctx.acceptWebSocket(server)` で登録、`server.serializeAttachment({ role, token })` を保存する。
    5. `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))` を設定し、ハートビートで休止から起きないようにする。
    6. 自端末へ `welcome` を送信し、相手が接続中なら相手へ `peer_status: { peerConnected: true }` を送信する。
    7. 切断後自動破棄アラームが設定されていれば更新する（最終活動から 10 分、または初期有効期限 3 時間）。
- メッセージ中継（`webSocketMessage(ws, message)`）：
    - 文字列長が `1_000_000` バイト超なら `error(PAYLOAD_TOO_LARGE)` を返して無視する。
    - JSON パース失敗時は `error(INVALID_MESSAGE)` を返す。
    - `type === 'room_closed'` かつ送信元が `host` の場合：`meta.closed = true` を保存し、全接続へ `room_closed` を送って閉じ、`ctx.storage.deleteAll()` で即時破棄する。
    - それ以外のメッセージ（`snapshot`, `request_snapshot`, `history_op`, `page_op`, `meta_op`, `camera`）は、`this.ctx.getWebSockets()` から送信元以外の相手ソケットへそのまま転送する。
- 切断処理（`webSocketClose` / `webSocketError`）：
    - 相手ソケットへ `peer_status: { peerConnected: false }` を通知する。
    - 接続中ソケットが 0 件になったら、`this.ctx.storage.setAlarm(Date.now() + 10 * 60 * 1000)`（10 分後に自動破棄）をセットする。
- 自動破棄（`alarm()`）：
    - 接続中ソケットが 0 件、または `Date.now() > meta.expiresAt` なら全接続を閉じて `ctx.storage.deleteAll()` を実行する。

---

## 5. フロントエンド設計

### 5.1 `src/tools/history.ts` の小さな拡張

現在 `HistoryManager.undo()` / `redo()` は `{ strokes, assets }` のみ返している。リモート同期で同じ差分コマンドを送受信できるよう、以下を追加する。

1. 純粋関数 `applyHistoryCommand(currentStrokes, currentAssets, command, direction: 'apply' | 'undo' | 'redo'): HistoryApplyResult` を `export` する。
    - `'apply'` と `'redo'` は同じ順適用ロジック、`direction === 'undo'` は逆適用ロジックを実行する。
    - これにより `HistoryManager` 内部と `sessionApplier.ts` が完全に同一ロジックを共有する。
2. `HistoryApplyResult` に `command?: HistoryCommand` を追加し、`undo()` / `redo()` が適用した `cmd` を返すようにする（既存の呼び出し元は後方互換のまま動作する）。

### 5.2 `src/realtime/realtimeClient.ts`

責務：HTTP API 呼び出し、WebSocket 接続・送受信、指数バックオフ再接続、カメラ送信スロットリング。

- 主要メソッド・プロパティ：
    - `static isConfigured(): boolean`（`VITE_SYNC_API_BASE` が設定されているか）
    - `async createAndConnectAsHost(): Promise<{ roomCode: string; shareUrl: string }>`
    - `async checkRoom(roomCode: string): Promise<RoomStatusResponse>`
    - `async connectAsGuest(roomCode: string): Promise<void>`
    - `send(message: RealtimeMessage): boolean`（900 KB 上限チェック付き）
    - `sendCameraThrottled(pageId: string, camera: CameraState): void`（120ms 間隔に間引き、最後の状態を必ず送る）
    - `endRoom(): void`（ホスト時：`room_closed` を送ってから切断）
    - `disconnect(): void`（手動切断・再接続タイマー停止・全リスナー解放）
- 再接続仕様：
    - 意図しない切断（`close.code !== 1000` かつ `room_closed` 未受信）時、1s → 2s → 4s → 8s → 最大 15s の指数バックオフで自動再接続する（最大 10 回）。
    - `window` の `online` イベントや `visibilitychange`（`visible` 復帰）時に待機中なら即時再接続を試みる。
    - ハートビート：30 秒ごとにテキスト `'ping'` を送信し、サーバーの自動応答 `'pong'` で無通信タイムアウトを防ぐ。
    - 再接続成功時：ゲストは `request_snapshot` を送信し、ホストは相手が接続中なら最新 `snapshot` を送信する。

### 5.3 `src/realtime/sessionApplier.ts`

責務：受信メッセージを `Notebook` に適用する純粋関数群。

- `buildRealtimeSnapshot(notebook: Notebook): RealtimeNotebookSnapshot`
    - 全ページから `assets` を空配列にし、カバーの `imageDataUrl` を除いたコピーと `omittedAssetsCount` を返す。
- `stripAssetsFromHistoryCommand(command: HistoryCommand): HistoryCommand`
    - `replace` コマンドの `removedAssets` / `addedAssets` / `addedAssetIndices` を取り除いて返す。
- `applyRemoteMessage(notebook: Notebook, message: RealtimeMessage): { notebook: Notebook; activePageChanged: boolean; backgroundChanged: boolean } | null`
    - `history_op`：対象 `pageId` のページへ `applyHistoryCommand()` を適用する。
    - `page_op`：ページの追加・削除・並び替え・アクティブページ切替を適用する（既に同じページ ID が存在する場合は重複追加しない）。
    - `meta_op`：タイトル、ノート背景設定、ページ個別罫線の上書きを適用する。

### 5.4 `src/ui/realtimeModal.ts`（`gemini-frontend-design` 準拠）

責務：共有開始モーダル・参加モーダルの描画とイベント管理（`canvasView.ts` / `home.ts` から分離）。

UI 品質・デザイン制約（`gemini-frontend-design` 準拠）：

- 既存テーマトークン尊重：CanvasNote の CSS 変数（`--cn-surface-solid`, `--cn-border`, `--cn-text`, `--cn-muted` 等）に連動させ、白／クリーム／ダークの全テーマで WCAG AA（コントラスト比 4.5:1 以上）を満たす。
- タイポグラフィ規律：新しいフォントファミリー（3 番目の monospace 等）を追加せず、既存フォント＋`font-variant-numeric: tabular-nums` で接続コードを揃える。本文・ラベル・補助テキストの 3 段階スケールに収め、`13px`（`0.8125rem`）未満の極小文字を使わない。
- 装飾的クロームの排除：見出しの上の eyebrow/kicker ラベル、非インタラクティブな装飾バッジ・チップ、偽の `"LIVE"` 演出、カードの中にカードを入れ子にする構造を避ける。情報の区切りは余白と `1px` 区切り線（`--cn-border`）で行う。
- CTA と操作コントロール：各モーダルのプライマリ CTA は 1 つに絞る。モード切替（「相手の視点に追従」等）は独立ボタンの羅列ではなくトグルスイッチとして表現する。
- トランジション規律：`transition-all` は禁止。`transition-colors` / `transition-opacity` / `transition-transform` のようにプロパティを明示し、150〜200ms の滑らかな ease-out（`cubic-bezier(0.22, 1, 0.36, 1)`）で `@media (prefers-reduced-motion: reduce)` を尊重する。

画面仕様：

- 共有開始モーダル（ホスト用）：
    - `<h2>` 見出し「リアルタイム共有」から直接開始する（eyebrow なし）。
    - 6 桁の接続コードを大きく明瞭に表示（3 桁＋3 桁のスペース区切り、`tabular-nums`・広めの字間）。
    - `qrcode` パッケージ（`QRCode.toDataURL(shareUrl, { width: 220, margin: 1 })`）で生成した QR コード画像を、余白を取った単一の清浄な領域へ表示（ダークテーマ時も読み取れるよう白地パディングを確保）。
    - 接続状態は装飾バッジにせず、プレーンなテキスト階層で「相手の参加を待っています」「相手と接続中」を表示する。
    - プライマリ CTA は「接続 URL をコピー」（`navigator.clipboard.writeText`、失敗時は選択可能な入力欄フォールバック）。「共有を終了」は区切り線の下に控えめな破壊的テキストアクションとして配置する。
    - ノートに画像・PDF が含まれている場合、簡潔な 1 行の案内文（「画像・PDF はこの共有では同期されません」）を表示する。
- コード参加モーダル（ゲスト用）：
    - `<h2>` 見出し「共有コードで参加」から直接開始する。
    - 6 桁コード入力欄（大文字自動変換・ハイフン／空白自動除去・`tabular-nums`・Enter 送信）。
    - プライマリ CTA は「参加する」の 1 つのみ（押下後に `checkRoom` で存在・空き枠を確認し、エラー時は入力欄直下に明確なエラー文を表示）。
    - `VITE_SYNC_API_BASE` 未設定時は、接続先サーバー URL の設定が必要である旨を簡潔に表示する。

### 5.5 既存ファイルへの組み込みポイント

1. `src/ui/canvasNavHeader.ts`
    - `CanvasNavHeaderState` に以下を追加：
        ```ts
        realtime?: {
          status: RealtimeConnectionStatus;
          role: RealtimeRole | null;
          roomCode: string | null;
          peerConnected: boolean;
          followPeerCamera: boolean;
          isEphemeral: boolean;
        };
        ```
    - `CanvasNavHeaderCallbacks` に以下を追加：
        - `onOpenRealtimeModal: () => void`
        - `onToggleFollowCamera: () => void`
        - `onSaveEphemeralNotebook?: () => void`
    - 表示仕様（`gemini-frontend-design` 準拠・単一行ヘッダー維持）：
        - 未接続時：「ライブ共有」アイコンボタンを既存ボタンと同じ高さ・余白で配置する。
        - 接続中：クリックでモーダルを開けるインタラクティブな接続状態ボタン（状態インジケータ＋6 桁コード、`tabular-nums`）と、「視点追従」スイッチ（`role="switch"`, `aria-checked`）を配置する。装飾だけの非インタラクティブバッジは置かない。
        - 一時セッション（`isEphemeral === true`）時：「保存」アクションボタンを配置する。
        - デスクトップ幅・モバイル幅（`390px`）の双方でヘッダーが 2 行に折り返したり横溢れしたりしないよう、狭い画面ではテキストを隠してアイコン表示へ切り替える。

2. `src/ui/canvasView.ts`
    - コンストラクタ引数に任意オプション `options?: { isEphemeral?: boolean; realtimeClient?: RealtimeClient; onSaveEphemeral?: (notebook: Notebook) => Promise<void> }` を追加。
    - 送信フック（`isApplyingRemote === true` のときは再送信しない）：
        - ストローク確定（`history.push({ type: 'add', ... })` 箇所）→ `history_op`（`direction: 'apply'`）送信
        - 消しゴム・投げ縄確定（`history.push(cmd)` 箇所）→ `history_op`（`direction: 'apply'`）送信
        - `handleUndo()` / `handleRedo()` → 戻り値の `command` で `history_op`（`direction: 'undo' | 'redo'`）送信
        - `addPageAfterCurrent()` / `deletePagesByIds()` / `reorderPageByDrag()` / ページ切替 → `page_op` 送信
        - 背景・タイトル変更 → `meta_op` 送信
        - `onCameraChange` / `onCameraCommit` → `realtimeClient.sendCameraThrottled(activePage.id, this.camera)` 送信
    - 受信フック：
        - `snapshot` 受信時：`this.notebook` を差し替えて再描画、`omittedAssetsCount > 0` なら控えめなトースト通知を出す。
        - `history_op` / `page_op` / `meta_op` 受信時：`isApplyingRemote = true` で `applyRemoteMessage()` を適用し、再描画（`requestStaticRender` + `flush`）とヘッダー更新を行う。
        - `camera` 受信時：`followPeerCamera === true` のときのみ、必要に応じてページ切替＋`this.camera = { ...msg.camera }` 反映＋再描画を行う。
        - `peer_status` で相手が接続したら（ホスト側）、`snapshot` と現在の `camera` を自動送信する。
        - `request_snapshot` 受信時（ホスト側）：最新 `snapshot` を送信する。
        - `room_closed` 受信時：通知を表示して切断状態へ戻す。
    - `destroy()` 時：一時セッションまたはホスト共有中であれば `realtimeClient.disconnect()` を確実に呼ぶ。

3. `src/ui/home.ts` および `src/main.ts`
    - `HomeViewCallbacks` に `onJoinRealtimeSession?: () => void` を追加し、ホーム上部ツールバーに「コードで参加」ボタンを配置する。
    - `src/main.ts` の `openCanvas(notebook, options)`：
        - `options?.isEphemeral === true` のときは `onNotebookChange` で `autoSaver.schedule()` を呼ばず、ヘッダーに「一時表示中」を示す。
        - 「この端末に保存」が押されたら `saveNotebook(updated)` を実行し、`isEphemeral` を解除して通常の自動保存対象へ切り替える。
    - `src/main.ts` の `bootstrap()`：
        - `new URLSearchParams(window.location.search).get('join')` が存在する場合、ホーム表示後にそのまま参加フローを実行し、URL から `?join=...` を `history.replaceState` で消去する（リロード時の誤再実行を防ぐため）。

---

## 6. 実装タスク分割（順番に実行）

実装は以下の 6 ステップに分け、各ステップ完了ごとに型チェックとビルドを確認してから次へ進む。

### Step 1：共通型定義と `HistoryManager` の拡張
- 対象ファイル：`src/types/realtimeSync.ts`（新規）、`src/tools/history.ts`（変更）
- 内容：
    - 第 3 章の全型を `src/types/realtimeSync.ts` に定義する。
    - `src/tools/history.ts` から `applyHistoryCommand()` を `export` し、`undo()` / `redo()` 戻り値に `command` を含める。
- 確認コマンド：`npm run typecheck`

### Step 2：Cloudflare Workers + Durable Objects の実装（`worker/`）
- 対象ファイル：`worker/package.json`、`worker/tsconfig.json`、`worker/wrangler.jsonc`、`worker/src/index.ts`、`worker/src/syncRoom.ts`（すべて新規）
- 内容：
    - 第 4 章の通り HTTP API（作成・状態確認・WS アップグレード）、CORS、`resolveOwnerId()`、`SyncRoom`（Hibernation API・定員 2 台・中継・10 分自動破棄）を実装する。
- 確認コマンド：
    - `worker/` 内で `npm install`、`npx tsc --noEmit`、`npx wrangler dev` でローカル起動確認。
    - `POST /api/rooms` と `GET /api/rooms/:code` が期待通りの JSON を返すこと。

### Step 3：フロントエンド通信クライアントと状態適用ロジック
- 対象ファイル：`src/realtime/realtimeClient.ts`、`src/realtime/sessionApplier.ts`（新規）
- 内容：
    - 第 5.2・5.3 章の通り通信クライアント、指数バックオフ再接続、900 KB 上限ガード、アセット除外スナップショット、受信メッセージ適用関数を実装する。
- 確認コマンド：`npm run typecheck`

### Step 4：リアルタイム共有モーダルと QR コード生成
- 対象ファイル：`package.json`（`qrcode`, `@types/qrcode` 追加）、`src/ui/realtimeModal.ts`（新規）
- 内容：
    - 共有開始モーダル（6 桁コード・ローカル QR 画像・URL コピー・状態表示・共有終了）と、コード参加モーダル（6 桁入力・バリデーション・エラー表示）を実装する。
- 確認コマンド：`npm run typecheck`

### Step 5：キャンバス画面・ナビヘッダーへの統合
- 対象ファイル：`src/ui/canvasNavHeader.ts`、`src/ui/canvasView.ts`（変更）
- 内容：
    - 第 5.5 章の 1・2 の通り、ヘッダー UI（ライブ共有ボタン・状態バッジ・視点追従トグル・一時保存ボタン）と編集・カメラ・受信フックを接続する。
    - ループ送信防止（`isApplyingRemote` フラグ）と `destroy()` 時の確実な切断を実装する。
- 確認コマンド：`npm run typecheck`、`npm run build`

### Step 6：ホーム画面・URL クエリ参加・一時セッション保存の統合と実機検証
- 対象ファイル：`src/ui/home.ts`、`src/main.ts`（変更）
- 内容：
    - ホーム画面に「コードで参加」ボタンを追加する。
    - `?join=XXXXXX` 起動対応と `history.replaceState` によるクエリ除去、一時セッションからの「この端末に保存」昇格を実装する。
- 確認コマンド：
    - `npm run typecheck`、`npm run build`
    - ブラウザ 2 ウィンドウ（およびローカル `wrangler dev`）でホスト→ゲスト接続、双方向描画、消しゴム・投げ縄・Undo/Redo、ページ切替、視点追従 ON/OFF、一時保存、切断→再接続を通しで確認する。
    - 視覚検証（`gemini-frontend-design` チェック）：デスクトップ幅とモバイル幅（`390x844`）、白・ダークテーマの双方で、ホーム画面・キャンバスヘッダー・共有開始モーダル・コード参加モーダルの崩れ・横溢れ・コントラスト・`transition-all` 不使用を確認する。

---

## 7. Orchestrator 運用ルール（OpenCode 連携）

- 役割分担：
    - Orchestrator（Antigravity）：ステップごとの詳細プロンプト作成、OpenCode 実行、差分レビュー、`npm run typecheck` / `npm run build` 実行、ブラウザでの実機・視覚検証、手戻り修正の判断。
    - 実装ワーカー（OpenCode：`opencode/muse-ember-1.1-free` または `opencode/deepseek-v4.1-flash-free`）：各ステップのコード生成・編集。
- 実行ルール：
    - 1 ステップ単位で `opencode run -m <model> --auto` を実行し、毎回 Orchestrator が変更ファイルと型チェックを確認してから次ステップへ進む。

---

## 8. 実装時の注意点（ハマりやすいポイント）

1. 無限ループ送信の防止
    - 受信メッセージ適用中に `commitPageUpdate()` やカメラ更新が走ると、相手へ送り返す無限ループになる。必ず `isApplyingRemote` フラグで囲み、リモート適用時は送信関数を呼ばないこと。
2. `HistoryCommand` の `replace` に含まれるアセット除外
    - 投げ縄や消しゴムの `HistoryCommand` には `removedAssets` / `addedAssets` フィールドが存在する。送信前に必ず `stripAssetsFromHistoryCommand()` を通し、画像バイナリが WebSocket へ流れ込まないようにすること。
3. Durable Objects の Hibernation 復帰
    - `SyncRoom` のクラスフィールド（インスタンス変数）にルーム情報や接続一覧を保持しない。必ず `ctx.storage` と `ctx.getWebSockets()` + `ws.serializeAttachment()` を使うこと。
4. 既存オフライン動作を壊さない
    - `VITE_SYNC_API_BASE` が未設定でも、従来のノート作成・筆記・PDF 書き出し・オフライン起動が一切エラーにならないこと。
5. ルート `tsconfig.json` と `worker/` の干渉防止
    - ルートの `npm run typecheck` や `vite build` が `worker/` 配下を巻き込んで型エラーを起こさないよう、必要であればルートの `tsconfig.json` の `exclude` に `"worker"` を確認・追加すること。
