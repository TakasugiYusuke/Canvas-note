# CanvasNote 手書き描画・手振れ補正 開発経緯および高速筆記対策ドキュメント

## 概要と基本情報

| 項目 | 内容 |
| :--- | :--- |
| 更新日 | 2026-12-13 |
| 対象リポジトリ | `TakasugiYusuke/Canvas-note`（`main` ブランチ） |
| 反映済み主要コミット | `cfada07`, `4184e1c`, `82c4a1f`（高速筆記対策 優先度 1〜4 完了） |
| ターゲット環境 | iPad Pro 11インチ（120Hz ProMotion）+ Apple Pencil（第2世代）、Safari / ホーム画面 PWA、および PC ブラウザ |
| 確認済みの実機設定 | 「Apple Pencil → スクリブル」OFF、Safari Feature Flags の `Prefer Page Rendering Updates near 60fps` OFF |
| 理想の書き味基準 | `AI相談メモ.pdf`（Goodnotes の方眼ノートに、小さな漢字・仮名を速いテンポで詰めて書くスタイル。折れ角が潰れず、丸いループが滑らかで、線幅が太りすぎない） |
| 現在の到達状況 | 優先度 1〜4 の改修と PWA の最新版反映により、実機で良好な書き味・追従性に到達 |

本ドキュメントは、CanvasNote の超速筆記対応において実施した技術調査・コード改修の内容と、その途中で遭遇した切り分けの悩み・PWA キャッシュの落とし穴・iPad ブラウザ制約の検証過程を後から振り返れる形で記録したものである。

## 1. ここまでの実施履歴と到達点

| コミット | 主な変更ファイル | 実施内容 | 結果・気づき |
| :--- | :--- | :--- | :--- |
| `4750e45` | （ベースライン） | ペン・線幅・色の永続化、線幅5段階プリセット化 | 1画ごとの全再描画が重く、手振れ補正と線幅制御により文字書き性能が低い状態だった |
| `e0bc0f5` | `input.ts`, `renderer.ts`, `registry.ts`, `stabilizer.ts` | 1画追記時の静的 Canvas 差分追記（`tryIncrementalStrokeAppend`）、時間基準 1€ Filter、OS 予測点（`getPredictedEvents()`）、ライブ中終端テーパー抑止、線幅レンジの `0.68〜1.16` 制限 | 線のボテ付きと通常時の重さは改善。ただし事後補正の角分割＋Ramer-Douglas-Peucker 簡略化で「あ」のループが三角形に角張り、事前補正の速度計算ミスで「え」の角が丸まった |
| `52f69da` | `stabilizer.ts` | 事前補正を生変位ベースの 1€ Filter＋真の折れ頂点追従へ修正。事後補正を等弧長リサンプリング＋局所曲率比角ピン留め＋無収縮 Taubin 平滑化（`λ = 0.55`, `μ = -0.568`）へ刷新 | 240Hz/60Hz シミュレーション上の丸ループ角張りは解消したが、実機で非常に速くペンを動かすと事前・事後ともに破綻する現象に直面 |
| `cfada07` | `docs/handwriting-fast-stroke-status.md` | 調査結果とコード改修計画（優先度 1〜5）をリポジトリへ保存 | 設計方針を文書化 |
| `4184e1c` | `src/pens/registry.ts`, `src/pens/stabilizer.ts` | 描画カーブを角保護つき Centripetal Catmull-Rom（α = 0.5）3次ベジェへ刷新。事前補正に高速ゼロ遅延バイパス、事後補正に曲線復元ファーストを導入 | 60Hz・8点・約 880px/s の疎ループでも縮み・多角形化なし、角誤差 1px 前後を数値確認 |
| `82c4a1f` | `src/engine/input.ts`, `src/engine/renderer.ts` | iPadOS Safari の `getCoalescedEvents()` 逆順・スパイク除去、`orphan-pointermove` 救済、重なり画の確定保護、`desynchronized: true`、複数画一括差分追記を実装 | **PWA のキャッシュ更新後に実機確認したところ、良好な動作に到達** |

## 2. 悩んだ点・ハマった落とし穴と切り分けの過程

今回の改善では、描画アルゴリズムだけでなく「実機環境・ブラウザ仕様・PWA 更新挙動」が複雑に絡み合い、次の4段階で切り分けを行った。

### 過程 1：「事前も事後も超速筆で崩れる」原因の特定
- 当初は手振れ補正の強度や 1€ Filter のパラメータ調整で改善しようとしたが、「あ」の丸ループと「え」の急折り返しを非常に速く書くと、事前（`realtime`）・事後（`after`）の両方で字形が崩れた。
- iPad の設定（スクリブル OFF、`Prefer Page Rendering Updates near 60fps` OFF）はすでに最適化済みだったため、コード側の構造要因を調査した結果、以下の4点が複合していたことが判明した。
  1. `registry.ts` の描画が近似型の2次ベジェ中点補間（`quadraticCurveTo`）で、疎な高速入力の丸ループが内側へ縮んでいた。
  2. `stabilizer.ts` の事前補正が高速度域でも位置遅れを完全には抜いておらず、事後補正も疎な点列を直線リサンプリングしてから平滑化していたため多角形が固定されていた。
  3. `input.ts` で iPadOS Safari の `getCoalescedEvents()` の順序逆転・スパイクや、高速連打時の `pointerdown` 抜け・`pointerup` 遅延への保護がなかった（遅延時に `onStrokeCancel()` で直前の画を消していた）。
  4. `renderer.ts` の差分追記が「厳密に1画増」限定だったため、1フレーム内に2画連続確定すると全画面再描画にフォールバックしていた。

### 過程 2：「PC で触るとすごくいい感じ」の違和感から発覚した PWA キャッシュの罠
- 改修の途中で公開中の GitHub Pages（`https://takasugiyusuke.github.io/Canvas-note/`）を PC（Vivaldi）で触ったところ、「すごく書き心地がいい、FPS が高いからか？」という現象が起きた。
- しかし画面のツールバーを確認すると **「ミリペン」「補正:標準」** と表示されており、万年筆追加（`e48aca2`）や事前／事後補正の分離（`971122f`）より前の**かなり古いビルド**が動いていたことが判明した。
- 原因を `vite.config.ts` で確認したところ、PWA 設定が次のようになっていた。
  - `registerType: 'autoUpdate'` だが、Workbox 側で `skipWaiting: false`・`clientsClaim: false` を指定していた。
  - この設定では、**同じオリジンのタブが1つでも開いたまま（PC のタブバーに複数残っている状態など）だと、リロードしても新しい Service Worker が `waiting` 状態のまま有効化されない**。
- なお、古いビルドでも PC で快適に感じたのは、PC 側のマウス／画面の更新頻度が高く、iPadOS Safari 固有の入力欠落や順序逆転が起きないためと整理できた。

### 過程 3：「iPad で Safari 以外のブラウザなら改善するか？」の検証
- PC での快適さを受け、「iPad でも Chrome や Vivaldi など Safari 以外のブラウザなら良くなるのでは？」という疑問を検証した。
- 調査結果（2026年12月時点）：
  - 日本でも 2025年12月のスマートフォンソフトウェア競争促進法（スマホ新法）と iOS 26.2 により制度上は WebKit 以外のブラウザエンジンが解禁された（[Apple Developer](https://developer.apple.com/support/alternative-browser-engines-jp/)）が、配布要件の壁もあり、2026年11〜12月時点でも Blink や Gecko を搭載した正式版 iOS／iPadOS ブラウザは1本もリリースされていない（[GIGAZINE](https://gigazine.net/news/20261212firefox-on-ios/)、[Chrome for Developers](https://developer.chrome.com/docs/web-platform/blink?hl=ja)）。
  - さらに、Safari 設定の `Prefer Page Rendering Updates near 60fps` OFF は Safari 本体には効いて 120fps になる一方、他社ブラウザが内部で使う `WKWebView` は 60fps 固定のまま（[WebKit Bug 294338](https://www2.webkit.org/show_bug.cgi?id=294338)）。
- 結論として、**iPad で Web アプリとして動かす限り他ブラウザへ変えるとむしろ悪化する可能性が高く、Safari 本体（または適切に更新されたホーム画面 PWA）が最善環境**と確認できた。

### 過程 4：「PWA だと動作が悪いかも？」の切り分けと解決
- 続いて「iPad でもホーム画面 PWA だと Safari タブより動きが悪いのでは？」という仮説を検討した。
- 調査の結果、エンジン（WebKit と JavaScriptCore の JIT）自体は同じであるものの（[DZone](https://dzone.com/articles/ios-pwa-performance-optimization)）、ホーム画面 PWA には次の2つの落とし穴があると整理できた。
  1. `Prefer Page Rendering Updates near 60fps` OFF が環境によってはホーム画面 PWA に反映されず 60fps 上限のままになる報告がある（一方で iOS 26 の PWA で 120fps を確認した報告もあり挙動が割れる）。
  2. `skipWaiting: false` の影響で、**ホーム画面 PWA はアプリスイッチャーから完全に終了（スワイプキル）して再起動しない限り新しい Service Worker へ切り替わらない**。
- 実際に PWA の更新反映をやり直して最新版（`82c4a1f`）を動かしたところ、**「PWA がちゃんと更新されていなかった可能性が高く、更新後は良い動きになった」**ことが実機で確認できた。

### 今回の開発プロセスから得た運用上の教訓
- **デプロイ確認時のバージョン可視化が必須**：Service Worker（`skipWaiting: false`）を使っている PWA では、GitHub Actions のデプロイ成功後に端末側で「古いビルドを検証し続けてしまう」事故が極めて起きやすい。ツールバーや設定画面に短いコミット／ビルド識別子を出すか、更新待機時にワンタップで再読み込みできる通知を出す設計にしておくと検証ロスをなくせる。
- **「実機で急に挙動が変わらない／悪化する」ときはまずビルド一致を疑う**：アルゴリズム改修の成否を判断する前に、新しい UI やバージョン表記が実機に出ているかを必ず確認する。

## 3. 技術調査の結論：他アプリが超速筆で崩れない4つの仕組み

ネイティブ iPadOS アプリ、WebKit／iPadOS Safari 仕様、Web／オープンソース系インクエンジンの3方向で一次情報を調査した結果、超速筆を成立させている要因は次の4層に分かれる。

| 層 | ネイティブ勢（Apple PencilKit / Goodnotes / Procreate / ibisPaint） | Web／OSS 勢（tldraw / Excalidraw / Xournal++ / Krita） | CanvasNote での対応状況 |
| :--- | :--- | :--- | :--- |
| **1. 高頻度入力** | UIKit `coalescedTouches` で 240Hz（約 4.17ms）を取得し、Apple Pencil のみジェスチャー待機なしで 0ms 開始（[Apple Developer](https://developer.apple.com/documentation/uikit/getting-high-fidelity-input-with-coalesced-touches)） | `getCoalescedEvents()` を利用するが、**tldraw は iOS のみ意図的に無効化**（[useCanvasEvents.ts](https://github.com/tldraw/tldraw/blob/4ef85f2787670b6eaaf5e4f94786dac1bac9bd93/packages/editor/src/lib/hooks/useCanvasEvents.ts)） | `input.ts` に順序ソート・古いバッチ棄却・4点スパイク除去・`orphan-pointermove` 救済を実装済み（`82c4a1f`） |
| **2. 疎点からの曲線復元** | PencilKit は **Uniform Cubic B-spline** を弧長補間（[PKStrokePath](https://developer.apple.com/documentation/pencilkit/pkstrokepath-swift.struct)）。Krita は3次ベジェ描画（[Krita](https://github.com/KDE/krita/blob/3e209ff68cdfbfda7826d52fdd0a02d711d628ce/libs/ui/tool/kis_tool_freehand_helper.cpp)） | 鋭角（内積が負の折り返し等）のみ分割し、**通過型の Centripetal Catmull-Rom（α = 0.5）** で3次ベジェ復元 | `registry.ts` と `stabilizer.ts`（事後補正）の双方へ導入済み（`4184e1c`） |
| **3. 速度適応フィルタ** | ibisPaint v14.1.0 は `常時補正` と `高速時補正` を分離（[ibisPaint](https://ibispaint.com/newFeature.jsp)）。Procreate は速度非依存の `Motion Filtering` を分離（[Procreate](https://help.procreate.com/procreate/handbook/brushes/brush-studio-settings)） | **Xournal++** は累積速度ガウスで高速時の位置遅れを自動解除し、折り返し（cusp）を検知保護（[StrokeStabilizer.cpp](https://github.com/xournalpp/xournalpp/blob/8ef0d5d760aa655d1f96ed5be25833794dab0bf1/src/core/control/tools/StrokeStabilizer.cpp)） | `stabilizer.ts` に 220〜620px/s の高速ゼロ遅延バイパス＋疎ステップ即追従を実装済み（`4184e1c`） |
| **4. 描画遅延と連続画** | 予測タッチ（Goodnotes は 2025年6月に `Reduce Latency` 導入、[Goodnotes Blog](https://www.goodnotes.com/blog/features-fixes-updates-june-2025)）＋ Bluetooth 筆圧の非同期後埋め（[WWDC19 221](https://developer.apple.com/videos/play/wwdc2019/221/)） | 作業層 Canvas 分離（[Excalidraw](https://github.com/excalidraw/excalidraw/blob/a0351b808cc3c41286da8f0f0cc5e746dc7cccca/packages/excalidraw/components/canvases/NewElementCanvas.tsx)）、`pointerup` 時の UI 再描画・保存の完全非同期化 | `renderer.ts` の `desynchronized: true` と複数画差分追記は実装済み（`82c4a1f`）。`canvasView.ts` のツールバー軽量更新は次段で対応予定 |

### iPadOS Safari 固有の制約と既知バグ

- **`getCoalescedEvents()` の順序逆転・1点化**：Safari 18.2（2024年12月）で `getCoalescedEvents()` と `getPredictedEvents()` が追加された（[Safari 18.2 Release Notes](https://developer.apple.com/documentation/safari-release-notes/safari-18_2-release-notes)）が、iPad Safari の Apple Pencil で座標順序が前後逆転する報告（[WebKit/standards-positions #374](https://github.com/WebKit/standards-positions/issues/374)）や、1フレームあたり1点しか返らないケースがある。
- **高速連打での `pointerdown` 抜け**：ペン離し直後にすぐ次画を接地すると `pointerdown` が発火せず `pointermove` だけ流れる現象が報告されている（[WebKit Bug 217430](https://bugs.webkit.org/show_bug.cgi?id=217430)、2026年にも Safari で再発報告あり）。スクリブル OFF に加えて、アプリ側でも `orphan-pointermove` 救済が有効。
- **60fps 制限と PWA / WKWebView**：Safari の既定 60fps 制限は [WebKit Bug 173434](https://bugs.webkit.org/show_bug.cgi?id=173434)、`WKWebView` の 60fps 固定は [WebKit Bug 294338](https://www2.webkit.org/show_bug.cgi?id=294338) で追跡されている。

## 4. 改修計画のステータス（実装済みと残タスク）

| 優先度 | 状態 | 対象ファイル | 改修内容 | 効果 |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **実装済み**（`4184e1c`） | `src/pens/registry.ts` | 描画カーブを角保護つき Centripetal Catmull-Rom（α = 0.5）→ 3次ベジェ（`bezierCurveTo`）へ刷新。鋭角（`dot < 0.25`、約 75.5°超）のみ接線をリセットし、制御ハンドルを `0.55 * d12` で安全クランプ | 疎な高速入力でもループが縮まず多角形化しない。ライブ描画と確定描画の見た目ズレも解消 |
| **2** | **実装済み**（`4184e1c`） | `src/pens/stabilizer.ts` | **事前**：220〜620px/s の高速ゼロ遅延バイパスと疎ステップ（5px 以上）即追従を追加。<br>**事後**：疎区間（3.2px 超）を Centripetal Catmull-Rom 曲線上で先に細分化してから等弧長リサンプリング＋角ピン留め＋無収縮 Taubin 平滑化 | 超速筆でも事前・事後ともに丸ループ維持と鋭角保護を両立 |
| **3** | **実装済み**（`82c4a1f`） | `src/engine/input.ts` | `sanitizeCoalescedSamples`（タイムスタンプ単調性ソート・古いバッチ棄却・4点構造の逆行／スパイク除去）、ペン接地中の `orphan-pointermove` 救済、重なり画の `onStrokeEnd()` 確定保護を実装 | iPadOS Safari の coalesced 逆順乱れ・書き出し抜け・前画消失を防止 |
| **4** | **実装済み**（`82c4a1f`） | `src/engine/renderer.ts` | `liveCanvas` に `{ alpha: true, desynchronized: true }`（フォールバック付き）を指定。`tryIncrementalStrokeAppend` を最大16画までの一括差分追記へ拡張 | 低遅延ヒントを有効化し、短画連打時の全画面再描画スパイクを回避 |
| **5** | **未着手（次段）** | `src/ui/canvasView.ts` | 1画終了時の `renderToolbar()` 同期全再構築を廃止し、Undo／Redo ボタンの `disabled` 状態だけを軽量更新する専用メソッドへ分離。タイトル `<input>` はクリック時のみ編集化（※3,419 行 / 約 137KB のためモジュール分割とセットで実施） | `pointerup` から次画 `pointerdown` までのメインスレッド停止時間をさらに削減 |
| **6** | **未着手（教訓より追加）** | `vite.config.ts`, `src/ui/*` | PWA の更新反映フロー改善（新ビルド待機時の更新バナー表示または `skipWaiting` 方針見直し＋設定画面へのビルド識別子表示） | 端末側で古いキャッシュ版を検証し続ける事故を防止 |

## 5. 検証結果と残る未確認事項

### 実施済みの自動検証（`82c4a1f` 時点）
- `tsc --noEmit && vite build`：エラーなしでビルド・PWA 生成完了。
- 60Hz・8点・約 880px/s の超速「あ」ループ（半径 14px）シミュレーション：
  - `registry.ts` 単体（オフ相当）：曲線半径 最小 13.15px / 平均 13.80px / 最大 14.00px
  - 事前補正（強度 35）：最小 13.89px / 平均 14.10px / 最大 14.64px
  - 事後補正（強度 30）：最小 13.20px / 平均 13.79px / 最大 14.00px（48点へ滑らかに復元）
- 超速「く」「え」「口」の鋭角シミュレーション：事前・事後ともに頂点誤差 0.02〜1.03px に収束。
- `sanitizeCoalescedSamples` 単体テスト：タイムスタンプ逆順ソート・古いバッチ棄却・逆行スワップ除去・1点スパイク除去のすべてを通過しつつ、本物のヘアピン折り返しと「く」の鋭角を 100% 保持することを確認。

### 実機確認状況と未確認・技術的制約
- **実機確認済み**：PWA を最新版へ更新した状態で動作が良好に改善。
- **今後の細部確認ポイント**：画数の多い漢字を長時間連続筆記した際の `pointerup` 引っ掛かり（優先度 5 の必要性判断）と、Safari タブ vs ホーム画面 PWA の実測 FPS／入力 Hz 差。
- **未確認・クローズド仕様**：Goodnotes・Notability・OneNote・FigJam はクローズドソースのため内部数式は非公開。iPadOS 実機での `{ desynchronized: true }` の Metal コンポジタ上の正確な遅延短縮ミリ秒数は公開資料では確定できず、必要であれば簡易診断オーバーレイで実測する構成とする。
