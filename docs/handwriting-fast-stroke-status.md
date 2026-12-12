# CanvasNote 手書き描画・手振れ補正 現状整理および高速筆記対策ドキュメント

## 概要と基本情報

| 項目 | 内容 |
| :--- | :--- |
| 更新日 | 2026-12-13 |
| 対象リポジトリ | `TakasugiYusuke/Canvas-note`（`main` ブランチ） |
| 最新コミット | `52f69da`（`fix(stabilizer): prevent hiragana loop polygonization and preserve sharp corners`） |
| ターゲット環境 | iPad + Apple Pencil（Safari / ホーム画面 PWA） |
| 確認済みの実機設定 | 「Apple Pencil → スクリブル」OFF、Safari Feature Flags の `Prefer Page Rendering Updates near 60fps` OFF |
| 理想の書き味基準 | `AI相談メモ.pdf`（Goodnotes の方眼ノートに、小さな漢字・仮名を速いテンポで詰めて書くスタイル。折れ角が潰れず、丸いループが滑らかで、線幅が太りすぎない） |

現在の CanvasNote は、通常速度での描画負荷低減とひらがなの丸ループ破綻対策までは完了している。一方で、**非常に速い速度でペンを動かしたとき（超速筆）に、事前（リアルタイム）・事後（あとから）の両モードで字形が崩れる問題**が残っている。iPad 側の OS／Safari 設定はすでに最適化済みのため、残るボトルネックは CanvasNote のコード側（入力処理・曲線復元・手振れ補正・描画・UI 更新）の改修で解消する必要がある。

## 1. ここまでの実施履歴と到達点

| コミット | 主な変更ファイル | 実施内容 | 結果・残課題 |
| :--- | :--- | :--- | :--- |
| `4750e45` | （ベースライン） | ペン・線幅・色の永続化、線幅5段階プリセット化 | 1画ごとの全再描画が重く、手振れ補正と線幅制御により文字書き性能が低い状態だった |
| `e0bc0f5` | `input.ts`, `renderer.ts`, `registry.ts`, `stabilizer.ts` | 1画追記時の静的 Canvas 差分追記（`tryIncrementalStrokeAppend`）、時間基準 1€ Filter、OS 予測点（`getPredictedEvents()`）、ライブ中終端テーパー抑止、線幅レンジの `0.68〜1.16` 制限 | 線のボテ付きと通常時の重さは改善。ただし事後補正の角分割＋Ramer-Douglas-Peucker 簡略化で「あ」のループが三角形に角張り、事前補正の速度計算ミスで「え」の角が丸まった |
| `52f69da` | `stabilizer.ts` | 事前補正を生変位ベースの 1€ Filter＋真の折れ頂点追従へ修正。事後補正を等弧長リサンプリング＋局所曲率比角ピン留め＋無収縮 Taubin 平滑化（`λ = 0.55`, `μ = -0.568`）へ刷新 | 240Hz/60Hz シミュレーション上の丸ループ角張りは解消したが、**実機で非常に速くペンを動かすと事前・事後ともに破綻する**ことが判明 |

## 2. 技術調査の結論：他アプリが超速筆で崩れない4つの仕組み

ネイティブ iPadOS アプリ、WebKit／iPadOS Safari 仕様、Web／オープンソース系インクエンジンの3方向で一次情報を調査した結果、超速筆を成立させている要因は次の4層に分かれる。

| 層 | ネイティブ勢（Apple PencilKit / Goodnotes / Procreate / ibisPaint） | Web／OSS 勢（tldraw / Excalidraw / Xournal++ / Krita） | 現在の CanvasNote の不足点 |
| :--- | :--- | :--- | :--- |
| **1. 高頻度入力** | UIKit `coalescedTouches` で 240Hz（約 4.17ms）を取得し、Apple Pencil のみジェスチャー待機なしで 0ms 開始（[Apple Developer](https://developer.apple.com/documentation/uikit/getting-high-fidelity-input-with-coalesced-touches)） | `getCoalescedEvents()` を利用するが、**tldraw は iOS のみ意図的に無効化**（[useCanvasEvents.ts](https://github.com/tldraw/tldraw/blob/4ef85f2787670b6eaaf5e4f94786dac1bac9bd93/packages/editor/src/lib/hooks/useCanvasEvents.ts)） | iPad Safari の座標順序逆転バグや欠落へのガードがなく、抜け救済も未実装 |
| **2. 疎点からの曲線復元** | PencilKit は **Uniform Cubic B-spline** を弧長補間（[PKStrokePath](https://developer.apple.com/documentation/pencilkit/pkstrokepath-swift.struct)）。Krita は3次ベジェ描画（[Krita](https://github.com/KDE/krita/blob/3e209ff68cdfbfda7826d52fdd0a02d711d628ce/libs/ui/tool/kis_tool_freehand_helper.cpp)） | 鋭角（内積が負の折り返し等）のみ分割し、**通過型の Centripetal Catmull-Rom（α = 0.5）** で3次ベジェ復元 | 描画が近似型の二次ベジェ中点補間。事後補正も直線リサンプリング前提のため疎点が多角形のまま固定される |
| **3. 速度適応フィルタ** | ibisPaint v14.1.0 は `常時補正` と `高速時補正` を分離（[ibisPaint](https://ibispaint.com/newFeature.jsp)）。Procreate は速度非依存の `Motion Filtering` を分離（[Procreate](https://help.procreate.com/procreate/handbook/brushes/brush-studio-settings)） | **Xournal++** は累積速度ガウスで高速時の位置遅れを自動解除し、折り返し（cusp）を検知保護（[StrokeStabilizer.cpp](https://github.com/xournalpp/xournalpp/blob/8ef0d5d760aa655d1f96ed5be25833794dab0bf1/src/core/control/tools/StrokeStabilizer.cpp)） | 高速域でも位置平均化の遅れが残り、小ループの縮みと急折り返しの遅れが発生 |
| **4. 描画遅延と連続画** | 予測タッチ（Goodnotes は 2025年6月に `Reduce Latency` 導入、[Goodnotes Blog](https://www.goodnotes.com/blog/features-fixes-updates-june-2025)）＋ Bluetooth 筆圧の非同期後埋め（[WWDC19 221](https://developer.apple.com/videos/play/wwdc2019/221/)） | 作業層 Canvas 分離（[Excalidraw](https://github.com/excalidraw/excalidraw/blob/a0351b808cc3c41286da8f0f0cc5e746dc7cccca/packages/excalidraw/components/canvases/NewElementCanvas.tsx)）、`pointerup` 時の UI 再描画・保存の完全非同期化 | 1画終了ごとに `renderToolbar()` が DOM 全体を再構築。`desynchronized: true` も未指定 |

### iPadOS Safari 固有の制約と既知バグ

- **`getCoalescedEvents()` の順序逆転・1点化**：Safari 18.2（2024年12月）で `getCoalescedEvents()` と `getPredictedEvents()` が追加された（[Safari 18.2 Release Notes](https://developer.apple.com/documentation/safari-release-notes/safari-18_2-release-notes)）が、iPad Safari の Apple Pencil で座標順序が前後逆転する報告（[WebKit/standards-positions #374](https://github.com/WebKit/standards-positions/issues/374)）や、1フレームあたり1点しか返らないケースがある。
- **高速連打での `pointerdown` 抜け**：ペン離し直後にすぐ次画を接地すると `pointerdown` が発火せず `pointermove` だけ流れる現象が報告されている（[WebKit Bug 217430](https://bugs.webkit.org/show_bug.cgi?id=217430)、2026年にも Safari で再発報告あり）。スクリブル OFF に加えて、アプリ側でも `orphan-pointermove`（`pointerdown` 抜け直後の筆圧付き `pointermove` から線を自動開始する救済）が有効。
- **60fps 制限と PWA 120Hz**：Safari の既定 60fps 制限は [WebKit Bug 173434](https://bugs.webkit.org/show_bug.cgi?id=173434) で追跡されており、iPadOS 26 のホーム画面 PWA では設定解除時に 120fps 到達の報告がある（[WebKit Bug 294338](https://www2.webkit.org/show_bug.cgi?id=294338)）。本件のユーザー実機ではすでに解除済み。

## 3. 現在の CanvasNote コード上の具体的ボトルネック

現在の最新コミット（`52f69da`）のコードベースを精査した結果、超速筆を破綻させている箇所は以下の5ファイルに特定された。

### `src/pens/registry.ts`（434行）
- `drawSmoothConstantWidth` および `drawSmoothVariableWidth` が「二次ベジェ中点補間（`quadraticCurveTo(prev, mid)`）」を採用している。
- 近似型スプラインは元の入力点を通らないため、速筆で点間隔が 8〜20px に開くと、25px 程度の「あ」のループが内側へ大きく縮み、「え」の角も削れる。

### `src/pens/stabilizer.ts`（668行）
- **事前（`realtime`）**：高速域（400〜1200px/s）でも 1€ Filter の位置遅れがゼロになりきらず、急な折り返しで頂点へ追従する前に次方向へ流れてしまう。
- **事後（`after`）**：`resampleUniformArcLength` が疎な入力点の間を**直線で線形補間**してから無収縮 Taubin 平滑化をかけている。超速筆で 5〜6 点しか取れなかったループは、直線リサンプリングによって多角形の辺が確定してしまい、そのまま角張った字形が残る。

### `src/engine/input.ts`（737行）
- `handlePointerMove` が `e.getCoalescedEvents()` の要素を順序検証なしで処理しているため、WebKit の逆順・異常逆行ポイントが混ざると線が大きく乱れる。
- `drawingPointerId === null` の状態で筆圧付きのペン `pointermove` が届いたときにすべて捨てており、高速連打時の `pointerdown` 抜けを救済できていない。

### `src/engine/renderer.ts`（635行）
- `liveCanvas.getContext('2d', { alpha: true })` に `{ desynchronized: true }` の低遅延ヒントが未指定。
- `tryIncrementalStrokeAppend` の条件が `page.strokes.length === this.lastStaticStrokeCount + 1` と厳密に1本増に限定されている。超速で短い画（「い」「シ」「ツ」や点画など）を1フレーム内に2画連続確定すると条件から外れ、背景と全ストロークの再描画へフォールバックしてしまう。

### `src/ui/canvasView.ts`（3,419行）
- `handleToolPointerEnd` の末尾で、1画書き終えるたびに `this.renderToolbar()` を同期呼び出ししている。これにより毎画 `innerHTML` の全再構築と全ボタンのイベント再バインドが発生し、高速連続筆記時のメインスレッド停止（次画の接地抜け・引っ掛かり）を引き起こす。
- 上部ナビゲーションのノートタイトル `<input>` が常時 DOM に存在している。

## 4. 次の改修計画（コード側5施策）

| 優先度 | 対象ファイル | 改修内容 | 期待される効果 |
| :--- | :--- | :--- | :--- |
| **1** | `src/pens/registry.ts` | 描画カーブを **角保護つき Centripetal Catmull-Rom（α = 0.5）→ 3次ベジェ（`bezierCurveTo`）** へ刷新。鋭角（`dot < 0.25`、約75°超の折り返し）のみ接線をリセットし、通常カーブは全入力点を正確に通過させる | 疎な高速入力（5〜6点の「あ」等）でもループが縮まず多角形化しない。オフ／事前／事後の全モードでベース書き味が底上げされ、ライブ描画と確定描画の見た目ズレもゼロになる |
| **2** | `src/pens/stabilizer.ts` | **事前**：220〜620px/s の高速域で位置フィルタの遅れを滑らかにゼロへ抜く速度バイパスを追加し、高速域は生座標＋Catmull-Rom 曲線復元へ委ねる。<br>**事後**：直線リサンプリングをやめ、疎区間（画面上 3.5px 超）を **Centripetal Catmull-Rom 曲線上で先に細分化** してから角ピン留め Taubin 平滑化を行う | 超速で書いても事前モードで角遅れ・ループ潰れが起きず、事後モードでも疎な多角形がそのまま残らなくなる |
| **3** | `src/engine/input.ts` | `getCoalescedEvents()` のタイムスタンプ単調性ソート・古いバッチ棄却・逆行スパイク除去ガードを追加。さらにペン接地中の `orphan-pointermove`（`buttons & 1` または `pressure > 0.01`）を検知して即座に `startDrawing` する救済パスを実装 | iPadOS Safari の coalesced 逆順バグによるジグザグ乱れと、高速連続筆記時の書き出し抜けを防止する |
| **4** | `src/engine/renderer.ts` | `liveCanvas` に `{ alpha: true, desynchronized: true }`（非対応環境はフォールバック）を指定。`tryIncrementalStrokeAppend` を **複数画一括の差分追記**（`page.strokes.length > lastStaticStrokeCount`）へ拡張 | 描画パイプラインの遅延ヒントを有効化し、超速で点画を連続入力した際の全画面再描画スパイクを根絶する |
| **5** | `src/ui/canvasView.ts` | 1画終了時の `renderToolbar()` 全再構築を廃止し、Undo／Redo ボタンの `disabled` 状態だけを軽量更新する専用メソッドへ分離。タイトル `<input>` はクリック時のみ編集状態にする（※ファイルが 3,419 行 / 約 137KB と大きいため、ツールバー更新処理の切り出しまたは別ファイル分割とセットで実施する） | `pointerup` から次の `pointerdown` までのメインスレッド停止時間をほぼゼロにし、連続した高速漢字筆記の引っ掛かりをなくす |

## 5. 実装後の実機テスト観点と未確認事項

### 実機テストチェックリスト（改修プッシュ後）
- [ ] **オフ / リアルタイム（25〜40）/ あとから（10〜40）** の3モードで、普段の最速ペースで「あいうえお」「かきくけこ」「監・睡・習・慣」を連続筆記し、「あ」の丸ループが角張らない・縮まないこと
- [ ] 「え」「く」「口」「レ」の急な折り返しが丸まらず、変な飛び出し（オーバーシュート）や逆行スパイクが出ないこと
- [ ] 画数の多い漢字や「い」「シ」「ツ」を連続で速く書いたとき、書き出しの1画目が抜けたり引っ掛かったりしないこと
- [ ] ペンを離した直後に線がガクッと形を変えないこと

### 未確認・技術的制約として残っている事項
- Goodnotes・Notability・OneNote・FigJam はクローズドソースのため、内部の正確なスプライン数式や速度閾値は非公開。
- iPadOS 26 の実機 Safari／PWA で `getCoalescedEvents()` が実際に何 Hz で返っているか、および 2D Canvas の `{ desynchronized: true }` が WebKit の Metal コンポジタ上でどの程度遅延を短縮できるかは、公開資料だけでは確定できず実機検証が必要（必要であれば簡易診断オーバーレイで実測 Hz と平均点間隔を表示できるようにする選択肢もある）。
