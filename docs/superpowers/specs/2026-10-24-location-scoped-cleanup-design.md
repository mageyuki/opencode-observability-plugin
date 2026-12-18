# location の終了処理を、その location が受け持つ session だけに限る（`0.5.2-mageyuki.4`）

**状態：設計 rev4（designer-critical、2026-10-24）。rev5 の注記（2026-10-24、実装の最終 review の F1 による Controller の決定）を D3、D4、§5、§10 に足した。rev6 の注記（2026-10-24、再 review の RR1、RR2 による Controller の決定）で rev5 の (b) を置き換えた（D3、§5、§10）。** 範囲はユーザーが 2026-10-24 に承認した 3 点（下の「決まっている範囲」）。本書はその範囲の中の作り方を決める。rev2 は builder check を反映した（§8）。rev3 は plan-reviewer-critical の指摘 B1、B2、N1、N2 を直した（§9）。rev4 は再 review の 2 つの blocking を直した（§10）：受け持ちを、OpenCode が出す「session の今の location」（`session.moved`）にいる instance だけが取れるようにした。親への link などの 1 回きりの事実は、受け持ちに関係なく記録する。実装・commit・publish・config の変更・再起動はどれも行っていない。調査は read-only（fork の source、upstream の枝、OpenCode 2.1.4 の bundle の該当箇所、`@opencode/schema` の型、local の `opencode.log` と `opencode.db` の件数、Issue #223 の debugger の報告）。

## 0. 先に読むこと

- **現在の判断：** OpenCode 2 の plugin instance（location ごとに 1 つ）が、process で共有している client の中で「自分が今受け持っている session」を登録する（hold）。受け持ちは、session の今の location（`session.moved` で記録）にいる、生きている instance だけが取れる。event で session の状態を変えてよいのは受け持つ instance だけで、破棄の後の callback と、受け持っていない instance の event は何もしない。親への link などの 1 回きりの事実は、受け持ちに関係なく記録する。instance の終了処理は、自分が受け持っている session だけを終える・片付ける。他の session の observation と、すべての session の版の履歴と親の session への link には触れない。版の履歴が無い・消えた窓には `agentsMdStatus=unavailable` を付け、全体の reset（`clearTraceState`）では履歴の coverage を無効にする。
- **なぜ：** Issue #223 の D8（task の 90% 以上に release、空のものはすべて status で説明）を満たしていない。160 件中 38 件が空で、そのうち 32 件はこの不具合（location の破棄が process 全体の状態を消す）による（§2 E1）。
- **次の actor：** Controller が rev4 の修正を直接確かめる（§10）。その後、計画（`writing-plans`）か実装。
- **ユーザーに残る行為（設計の問いではない）：** publish の承認、fork と config の PR の merge（host の規則どおり）、再起動の時刻。設計についてユーザーに聞くことは無い（§7）。

### 決まっている範囲（ユーザー承認、2026-10-24）

1. location の cleanup は、共有 client の中の他の session の active な observation と、版の履歴を終えない・消さない（主な修正）。
2. 窓の履歴が無い・消えたときは説明の status（例：`unavailable`）を付け、その窓の coverage を無効にする。説明の無い空と、誤った帰属を無くす。
3. task の emit の時点で generation が未確定の 5 件は、今回は受け入れる限界（`onStart` の時点の再設計はしない）。

範囲外：evaluation-grains の変更、`promptVersions` の option の schema の変更、upstream への提案。

## 1. 目的・非目的・反目標

**目的。** 複数の location（directory、worktree）を持つ OpenCode server で、1 つの location が破棄されても、他の location の session の trace（turn、generation、tool）と、task・turn の版の帰属が壊れないようにする。D8 の受け入れを満たす。

**非目的。**

- task の帰属の時点（`onStart` で 1 回、待たない）を変えること。pending の 5 件は限界のまま。
- OpenCode 1 の entry（`src/v1.ts`）の終了処理を変えること（§3 D7）。
- plugin を reload したときに nesting を保つこと（upstream main の `c7f3a20` の storage 方式）。
- upstream に提案すること。

**反目標（動いても失敗とみなすもの）。**

- 他の location の session の observation を終えること、版の履歴を消すこと。
- 終了処理の範囲を狭めた結果、放置された observation が永久に開いたまま（export されない）になること、session ごとの状態が process の寿命まで解放されないこと。
- 誤った版を付けること。部分的な履歴から値を作ること。
- tracer provider を止めること、instance の破棄の後に export が止まること。
- span processor の数・型、option の schema、metadata の key と値の種類、`promptVersionsSchema` が変わること。
- 共有 client が別の build のものでも、hook が例外を投げるようになること。

## 2. 根拠（2026-10-24、read-only）

| #   | 根拠                                                                                                                                  | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1  | Issue #223 の debugger の報告（[comment 6382240288](https://github.com/mageyuki/opencode-config/issues/223#issuecomment-6382240288)） | 2026-10-21 14:48Z 以降の `opencode.task` 160 件のうち 38 件で `langfuse.release` が空。32 件は location の破棄で履歴が消えたもの（29 件は eviction の 16〜33 ms 後に turn が強制終了、3 件は turn の終了後・task の emit の前に eviction）で、status も無い。1 件は再起動をまたぐ窓（`unavailable`、設計どおり）、5 件は emit の時点で pending（`unavailable`、受け入れた限界）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E2  | `src/v2.ts` L305–L318（`6aca6fa`）                                                                                                    | setup の cleanup が session を指定せずに `endActiveToolObservations()`、`endActiveGenerationSteps()`、`endActiveTurnObservations()`、`clearTraceState()` を呼ぶ。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E3  | `src/langfuse.ts` L83–L103、`src/prompt-version-history.ts` L213–L254、`src/langfuse.ts` L2137–L2159、`src/runtime.ts` L134–L166      | `clearTraceState()` は `versionHistory.clear()` を含め、全 session の状態を消す。`clear()` は `coverageCompleteSinceMs` を進めないので、`summarize()` は `none` を返し、`historyAttributes` は何も付けない。client は `globalThis.langfuseOpencodeRuntimeState` で process 全体に 1 つ。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| E4  | OpenCode 2.1.4 の bundle（`~/.opencode/bin/opencode`、`@opencode/LocationActivity`）                                                  | location は、最後の event から `location_idle_timeout`（既定 60 分。この環境は未設定）を過ぎると 1 分ごとの sweep で破棄される（`location services evicted`、`invalidate`）。**active な session、または実行中の background（shell、子 session と親 session）がある location は破棄しない。** つまり、破棄される location の session はふつう idle で、破棄の直後に強制終了された turn は**他の location** の session のもの。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| E5  | 同じ bundle の service の範囲と、event・hook の配り方（rev2 で確かめた）                                                              | **service の範囲：** `Py = Hme({location: ["global"], global: []})`、`Nt = Py.make("global")`、`Ct = Py.make("location")`。location の service は `ME(...)`（`location services booted` を出す関数）が location ごとに `rD(bE, { shared: Py.values.global })` で組み立てる。`Nt` の service は process で 1 つ、`Ct` の service は location ごとに 1 つ。**hook：** `@opencode/PluginHooks`（`A1`、`ZT = Ct(...)`）は location ごと。中身は `Map` の登録簿で、`register` と `trigger` だけ。`PluginHost.make` は自分の location の `A1` に `session.hook`、`tool.hook` を登録する。呼び出し側もすべて location ごとの service にある：`session.prompt` は `SessionPrompt.prepare` の中で、`.pipe(Hu.provide(session))`（その session の location の service）で呼ぶ。`tool.execute.before`／`after` は `@opencode/Tool`（`FP = Ct(...)`、deps に `ZT`）。`session.context` は `@opencode/SessionModelRequest`（`Kue = Ct(...)`、deps に `ZT`）。したがって、ある session の hook は、その session の location の instance にだけ届く。**event：** `@opencode/Bus`（`yn`）は `Nt`（process で 1 つ）。`subscribe` は、購読した側の context の `Location.Service` で絞る：session の event はその session の location に配られる（session の表から求めた route）。`session.moved` は移動前と移動後の**両方**に配られる。location の無い event は全員に配られる。plugin の `event.subscribe` は `Plugin.Event.makeStreams` が setup の時の runtime（`$t()`）で stream を回すので、絞り込みにはその instance の location が使われる。**版：** 読んだのは disk 上の binary の v2.1.4。いま動いている server（run `82e0612a`、2026-10-23 03:48Z 起動）は v2.1.3 で、その binary は置き換わっていて読めない。修正は再起動で有効になり、そのときは disk 上の binary が動く |
| E6  | `~/.local/share/opencode/log/opencode.log`（2026-10-21 09:36Z〜）                                                                     | `location services evicted` が 467 回（10 個の directory）。ほぼ毎回、同じ directory の `location services booted` と plugin の読込みが 50〜200 ms 後に続く。破棄はおよそ 10 分に 1 回、どこかの location で起きている。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| E7  | upstream（`langfuse/opencode-observability-plugin`）                                                                                  | 枝 `Ha02hen/fix/keep-exporting-after-dispose`（`48ab040`、`a8d699e`）は「client を共有し、instance の破棄では provider を止めず flush だけ」にする変更で、`v0.5.1` の #45 として入り、この fork の土台（`v0.5.2`）に含まれている。終了処理の範囲は狭めていない。upstream main（`v0.6.0`、`1e1f075`）も同じ無差別の終了処理のまま。`c7f3a20` は reload をまたいで nesting を保つため、親の span context を `ctx.storage` に保存する別の変更。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| E8  | `src/langfuse.ts` の trace state（`LangfuseTraceState`、L1799–L1823）                                                                 | 多くの map は session か message で引く。終わった generation の span（input／output の JSON を属性に持つ）が `generationSpansByMessageId` に残る。v2 では `clearSessionTraceState` もこれを消さない（session を引く手がかりが無い）。今は「どこかの location の破棄のたびの全消去」が、結果としてこれを回収している。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| E9  | 同じ bundle の `PluginModule.load` と、`opencode.log`（rev2 で確かめた）                                                              | OpenCode 2 の loader は、package の default export を `{ id, effect }` か `{ id, setup }` として検証し、`setup` を adapter（`MZ`）で呼ぶ。setup が返した関数は、location の scope を閉じる時に呼ばれる。default export の `server` の property（この package の `src/index.ts` が付ける v1 の entry）は使われない。bundle に `server.instance.disposed` の文字列は無い。log にも v1 の entry が出す行（`OTEL tracing initialized`）は無い。**v1 の entry は live の経路ではない**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E10 | 同じ bundle、`@opencode/schema` 2.0.4 と `@opencode/plugin` 2.0.4 の型、`opencode.db`（rev4 で確かめた。件数だけを数えた）            | **`session.moved`：** data は `sessionID`、`location`（行き先。`directory` と任意の `workspaceID`）、`projectID`、`subpath`。durable の event なので `durable.seq`（session ごとに増える番号）を持つ。bundle の定義（`pB = BH({ type: "session.moved", … })`）は `session.created` などと同じ session の event の群 `YZ` に入り、`YZ` → `St` → `yde` → `Fe` → `DZ` の順で、plugin に配る event の集合に含まれる。API の説明は「Move a session to another project directory at the requested delivery boundary」。**instance の location：** plugin の `ctx.location` は `Location.Info`（`directory`、任意の `workspaceID`、`project`）。OpenCode は location を `directory` と `workspaceID` の組で区別する（`LocationActivity` の key）。**移動の頻度：** `session_message` の `type = 'location-switched'`（移動ごとに 1 行）は、2026-09-22〜2026-10-23 の 31 日で 81 行、26 の session。debugger の期間（2026-10-21 14:48Z〜10-24 08:26Z）では 1 行（1 session）で、同じ期間の `user`（prompt）は 529 行、session は 180                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 3. 決定

### D1. 持ち主の区分

| もの                                                                                             | 持ち主                                      | 終わり方                                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| tracer provider、span processor、export の queue                                                 | process（共有 client）                      | instance の破棄では止めない。flush だけ（今のまま。E7 と同じ契約）                              |
| prompt link の cache、options の持ち主の規則                                                     | process                                     | 今のまま                                                                                        |
| 版の履歴（`SessionVersionHistory`）                                                              | process                                     | session の削除（`session.deleted`）と LRU でだけ減る。instance の破棄では消さない               |
| 親の session への link（`sessionParentIds`、子 → 親。rev2）                                      | process                                     | 子の session の削除と、上限（2000 件、古い順）でだけ減る。instance の破棄では消さない（D5）     |
| session の今の location（`session.moved` の行き先。rev4）                                        | process                                     | session の削除と、上限（2000 件、古い順）でだけ減る。instance の破棄では消さない（D3 の F、D5） |
| trace state（turn、generation、tool の map、重複を防ぐ set など）                                | process（共有。session ごとに片付けられる） | session の受け持ちの解放（D4）か削除で、その session の分だけ片付ける                           |
| session の受け持ち（hold）                                                                       | 共有 client の中の表、値は instance         | hook を受けた生きている instance に移る。event では、誰も持っていないときだけ受け持つ（D3）     |
| hook の登録、event の購読、`v2.ts` の instance 内の map（`userMessageIDs`、`generationDetails`） | instance                                    | instance の破棄で捨てる（今のまま）                                                             |

trace state を instance ごとに分けず、process で共有したままにする理由：session は location をまたいで続く（location の再作成、`session.moved`）。親と子の session の nesting も共有の map で引いている。共有をやめると、それが切れる（D2 の案 D）。

### D2. 方式の比較

| 案                                                                                | 内容                                                                                                                                                                                        | 判断                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. session の受け持ち（hold）を共有 client で管理し、解放はその分だけ（採用）** | session を今処理している instance がその session を持ち、持っている instance だけがその session の状態を変える。破棄では、自分が持つ session だけを終え、片付ける。履歴と親への link は残す | 他の location に触れない。location の再作成や移動で受け持ちが移っても正しい。放置された observation は今どおり終える。片付けは session ごと（D5）                                                               |
| B. instance の参照数を数え、最後の instance の破棄でだけ全体を消す                | 破棄で何もしない。0 になったら今の全消去                                                                                                                                                    | 不採用。E6 のとおり、破棄された location はすぐ作り直されるので 0 にはほぼならない。放置された observation は export されず、session の状態は process の寿命まで解放されない（E8 の generation の span を含む） |
| C. instance の中だけで「見た session」を覚え、破棄でその分を終える                | 共有の表を持たない                                                                                                                                                                          | 不採用。location の再作成や `session.moved` の後、別の instance が扱っている session を、古い instance の破棄が終えてしまう（同じ種類の不具合が狭く残る）。A はこれに共有の表を 1 つ足したもの                  |
| D. trace state を instance ごとに分ける（provider と履歴だけ共有）                | instance ごとに `LangfuseTraceState` を持ち、破棄では自分の分を全部消す                                                                                                                     | 不採用。移動した session や、別の location の親子の session で nesting が切れる（子の turn が root になり、Helpfulness の母集団が変わる）。client と runtime の分け方の大きな作り直しになる                     |
| E. 破棄では何もしない（flush だけ）                                               | 終了も片付けもしない                                                                                                                                                                        | 不採用。放置された observation が export されない。状態が解放されない                                                                                                                                           |

upstream との整合：E7 の「client を共有し、破棄では flush だけで provider を止めない」という契約は保つ。upstream にはこの不具合の修正が無いので、合わせる先は無い。`c7f3a20`（storage）は reload の nesting の問題で、本件には要らない。

### D3. 受け持ち（hold）の規則（rev3、rev4）

**原則（rev4）：受け持ちは、session の今の location にいる、生きている instance だけが取れる。event で session の状態を変えてよいのは、その session を受け持つ instance だけ。** 古い location の instance に遅れて届いた callback は、受け持ちを取れず、受け持っていない instance の event は何もしない。順序をそろえる仕組みは持たず、OpenCode が出す「session の今の location」（`session.moved`）という事実だけを使う。

- 共有 client に「session → 受け持ちの instance」の表を置く。値は instance ごとに 1 つの token（setup の中で作るもの）で、token はその instance の location（`ctx.location` の `directory` と `workspaceID`。E10）を持つ。2 つの location は、`directory` と `workspaceID` の両方が等しいとき同じとみなす。`ctx.location` が無い instance（テストの mock など）は、自分の location が分からないので、下の「今の location と同じか」の比較を常に満たすものとして扱う。
- **R1（破棄の後は何もしない）：** instance は、cleanup の最初（`abort.abort()` の前）に自分の `disposed` の印を立てる。印が立った後の hook と event は、入口で何もせずに戻る。受け持ちも取らず、client も呼ばない。OpenCode の `PluginHooks.trigger` は、先に取り出した callback の配列を回すので（`register` の `dispose` は登録簿から外すだけ）、破棄した instance の hook が後で呼ばれることがある（B2）。それを入口で止める。
- **rev5（2026-10-24、reviewer-critical の F1。Controller が決定）：** 次の 2 つの例外・回復を足した。
  - **(a) R1 の例外：** `disposed` の印の後も、event の loop が終わるまでに届いた F の事実（`session.created` の親への link、`session.moved`、`session.deleted`）は処理する。どれも turn や observation を作らない。印の後の hook と run の event は、今どおり何もしない。印の後の instance は `session.moved` で今の location を記録し、行き先と違う受け持ちを外すが、自分では受け持たない。
  - **(b) 確かめられない記録からの回復（R2、R3。rev6 で置き換えた。下の rev6 を見よ）：** 記録された今の location に、生きている（印の立っていない）instance が 1 つも無いとき、その記録は誰にも確かめられない。そのときは、誰も受け持っていない session を、別の location の instance も受け持てる。記録された location に生きている instance があれば、別の location の instance は今どおり受け持てない（B1 の保護は残す）。生きている instance は、受け持ちの表を開いた時から、cleanup の最初（印を立てる時）までのもの。location が分からない instance は、どの記録も確かめない。
  - 理由：location の記録が `/a` で、`/b` への移動が A に届いたとき、A の event の loop が `forceFlush` を待っている間に A の cleanup が始まると、移動は捨てられ、記録は `/a` のまま残る（解放は記録を残す）。後で作られた B（`session.moved` を受け取っていない）は受け持てず、B の run の event は捨てられ、turn は終わらない。一時的ではなく、ずっと続く。(a) で、loop の中に残っていた移動は記録される。(b) で、移動が loop に届かずに失われても回復する。
- **rev6（2026-10-24、再 review の RR1、RR2。Controller が決定。rev5 の (b) を置き換える）：**
  - **回復の条件は「その session に今の受け持ちが無い」こと**（「記録された location に生きている instance が無い」ではない）。
  - **R2（hook）：** 受け持ちが無ければ、どの location の instance も受け持つ。受け持ちがあれば、記録された今の location が無いか自分と同じときだけ、自分に移す（B1 の保護は変えない）。
  - **R3（run の event）：** 自分が受け持っていれば処理する。受け持ちが無ければ受け持って処理する（どの location でも）。それ以外は何もしない。
  - 破棄の印の後の instance は受け持たない。rev5 の生きている instance の集合は無くした（setup が途中で失敗した instance が回復を止めるリスクも無くなった）。印は instance の中に持つ（`close()`）。
  - **RR2：** 印の後の instance が、自分の location を行き先とする `session.moved` を処理したときも、行き先と違う location の受け持ちを外す（自分では受け持たない）。
  - 理由：受け持ちが無いのは、どの生きている instance もその session を trace していないということなので、古い location の instance が受け持っても、他の instance の turn を終えることは無い。行き先の instance は、最初の hook で R2 によって取り返す（記録された location が自分と同じ）か、F の `session.moved` で受け持つ。rev5 の条件では、移動が失われた後に古い location が作り直される（E6 のふつうの順序）と、作り直された instance がいるために行き先の instance が受け持てず、run の event が捨てられ、turn が終わらなかった（RR1）。
- **F（session の事実は、受け持ちに関係なく記録する。rev4）：** 次の event は、生きている instance なら、受け持っていなくても処理する。どれも、active な observation を終えたり変えたりしない。
  - `session.created`：親への link（`parentID` があるとき）。1 回しか出ないので、捨てると取り戻せない（rev4 の指摘 2）。
  - `session.moved`：その session の**今の location**（`data.location`。E10）。同じ session について、前に記録したものより新しい event（`durable.seq` が大きい）だけを記録する。記録した instance は、受け持ちを次のように直す：自分の location が行き先なら、自分が受け持つ。そうでなければ、今の受け持ちの location が行き先と違うときに、受け持ちを外す。
  - `session.deleted`：R4。
  - `v2.ts` が扱う、ほかの 1 回きりの事実は無い（ほかの event は run ごとに何度も出るもので、R3 に従う）。
- **R2（hook は記録を書き、受け持ちは今の location でだけ移す）：** hook（`session.prompt`、`session.context`、`tool.execute.before`、`tool.execute.after`。`input.sessionID`）は、client の処理を必ず行う。hook の内容（prompt、context、tool の入出力）は、遅れて呼ばれても本物だから。そのうえで、その session の今の location が記録されていないか、自分の location と同じときだけ、自分を受け持ちにする（他の instance が持っていても移す）。記録された今の location が自分と違えば、受け持ちは変えない。
- **R3（event は受け持つ instance だけが処理する）：** `v2.ts` が処理する event のうち F 以外（`session.step.started`、`session.text.ended`、`session.reasoning.ended`、`session.step.ended`、`session.step.failed`、`session.retry.scheduled`、`session.execution.failed`、`session.execution.succeeded`、`session.execution.interrupted`。`event.data.sessionID`）は、自分がその session を持っているときか、誰も持っておらず今の location が記録されていないか自分と同じとき（このときは受け持つ）だけ処理する。それ以外は丸ごと何もしない（client を呼ばない）。
  - 理由（rev3 の B1）：event の loop は `forceFlush` を待つ（`src/v2.ts` L276、L291）ので、古い location の instance A には、session が B に移った後でも古い event が遅れて届き得る。R3 によって、その event は B の turn を終えず、受け持ちも取り返さない。
  - 理由（rev4 の指摘 1）：`Session.prompt` は取ってきた session の object の location で `SessionPrompt.prepare` を動かし、`PluginHooks.trigger` は callback を順に待つ。だから、生きている A の hook が、session が B に移った後に遅れて呼ばれることがある。R2 では、`session.moved` が記録された後の A の hook は受け持ちを取れない。記録の前に A が受け持っても、`session.moved` を記録した時点で外れる（F）。
  - **B の event は落ちない：** OpenCode は `session.moved` を移動の時に出し、B での処理の event はその後に出る。B の event の列は 1 本で順番どおりなので、B は自分の最初の移動後の event より先に `session.moved` を処理し、F で受け持つ。移動の時に B の instance がまだ無かった（後で作られた）場合は、B は `session.moved` を受け取らないが、A が記録して自分の受け持ちを外すので、B は「誰も持っておらず、今の location が自分と同じ」session として受け持つ。
  - A がまだ受け持っている間に届いた A の event は、移る前の A の run の event なので、そのまま処理してよい。B が受け持った後に届いた、移る前の A の event は捨てる（下の「移る時の取りこぼし」）。
- **R4（削除）：** `session.deleted` は、生きている instance なら、受け持ちに関係なくその session を全部片付ける（履歴、親への link、今の location も消す）。受け持ちも消す（D5）。session が無くなった後に続く event は無いので、遅れても害が無い。
- `session.forked` は受け持ちに使わない。
- 表の大きさは、生きている instance が受け持つ session の数まで（解放と削除で消える）。受け持つ操作は `Map` の参照と更新だけで、hot path で待つものは無い。
- **v2.ts の callback が途中で待たないこと：** hook の callback は同期的で、event の処理も client を呼んだ後に `forceFlush` を待つだけ。だから、R1〜R3 と F の判定と client の呼び出しの間に、他の instance の処理や cleanup が割り込むことは無い（JavaScript の実行は 1 本）。cleanup は event の loop が終わるのを待ってから解放する（D4）。
- **規則が閉じていることの確認（rev4）：** 受け持ちを取れるのは R2、R3、F の 3 か所だけで、どれも「今の location が記録されていないか、自分と同じ」を条件にする。外れるのは F（行き先と違う）、解放、削除だけ。したがって、`session.moved` が記録された後は、行き先の location の instance しか受け持てない。process の間に動いていない session では、すべての callback がその session のただ 1 つの location から来る（E5）。動いたがまだ記録されていない間に古い A が受け持っても、記録した時点で直る（R3 の理由、rev4 の指摘 1）。
- **移る時の取りこぼし（受け入れる）：** 次の 2 つの場合だけ、event が R3 で捨てられる（§5）。
  - 実行中の session がある location が作り直されるとき（config の変更など）：破棄の途中の instance がまだ持っている間に、作り直された instance に届いた event。次の hook か、古い instance の解放で終わる。idle で破棄される location（E4）では起きない。
  - session が移ったとき：B が受け持った後に A に遅れて届いた、移る前の A の run の event（その run の最後の step の出力など）。移動は少ない（E10：31 日で 81 回、debugger の期間では 1 回）。

**前提（rev2。E5 で確かめた事実）と、崩れたときの規則：**

- OpenCode 2.1.4 では、ある session の hook（`session.prompt`、`session.context`、`tool.execute.before`／`after`）も、`v2.ts` が処理する event も、**その session の location の instance にだけ届く**（`session.moved` は移動前と移動後の両方に届く。F で使う）。ただし、届く**時刻**は遅れ得る：event の loop は待ち、hook も、取ってきた session の object の location で、callback を順に待ちながら呼ばれる（rev4 の指摘 1）。だから、届く先が正しいことだけには頼らず、受け持ちは「記録された今の location」でも絞る（R2、R3、F）。計画に、この確認のための関門は要らない。
- **再起動の時の binary が v2.1.4 でなければ**（OpenCode が更新されていたら）、有効化の前に Controller が E5 と同じ read-only の確認をやり直す。確かめる箇所：`Py.make("location")` の service に `@opencode/PluginHooks` が入っていること、`SessionPrompt.prepare` が `Hu.provide(session)` の中で `trigger("session","prompt")` を呼ぶこと、`@opencode/Tool` と `@opencode/SessionModelRequest` が location の service で `ZT` を使うこと、bus の `subscribe` が `Location.Service` で絞ること、`Plugin.Event.makeStreams` が setup の時の runtime で stream を回すこと。`session.moved` が plugin に配られる event の集合（`DZ`）に入っていて、`data.location`（行き先）と `durable.seq` を持つこと。plugin の `ctx.location` が `directory` と `workspaceID` を持つこと（E10）。
- **崩れていたとき**（1 つの session の hook か、処理する event が、複数の location の instance に届く）：builder も Controller も、その場で別の方式（event だけで受け持つ、hook の入力で location を絞る、など）に切り替えない。設計に戻す。理由：hook の入力には location が無いので、hook の側では絞れない。event だけで受け持つ案では、hook が作った状態（`session.prompt` の turn、`session.context` の snapshot）に、最初の event までの間、持ち主がいない。どの案で足りるかは、破れ方（hook だけか、event もか）によるので、その時点の事実で設計し直す。
- live では D10 の 3 が、この前提の破れを検出する（OpenCode の更新の後に再実行する）。

### D4. 終了処理（解放）

instance の cleanup は次の順にする。

1. `disposed` の印を立てる（R1。以後、この instance の hook と run の event は何もしない。rev5：F の事実は loop が終わるまで処理し、この instance は受け持ちの表で「生きている」ものから外れる）。
2. `abort.abort()`、hook の登録の解除、event の loop の終了を待つ（今のまま）。
3. **自分が今受け持っている session だけ**について、次を同期的に行う。
   1. `endActiveToolObservations(s)` → `endActiveGenerationSteps(s)` → `endActiveTurnObservations(s)`（今の `session.execution.succeeded` の処理と同じ。G5／T2 の経路なので、版の判定と turn の stamp もここで行われ、未確定の記録も残らない）。
   2. その session の trace state を片付ける（D5）。**版の履歴と、その session の親への link は残す。**
   3. 受け持ちを消す。
4. `forceFlush`（今のまま）。`clearTraceState()` は呼ばない。provider は止めない。

- 受け持ちが他の instance に移った session は、何もしない（その instance が続ける）。
- 解放の後に、この instance の hook が呼ばれても、R1 で何もしない。だから、解放の後に新しい受け持ちや、終わらない turn は生まれない（B2）。
- 印を立てた後、event の loop が終わるまでに届いた event も処理しない。その event が run の終わりだった場合、その run の observation は 3 の解放で終わる（終わりの時刻が、event の時刻ではなく解放の時刻になる）。
- 放置された observation（終わりの event が来なかった turn など）は、受け持っていた instance の破棄で今どおり終わり、export される。
- 履歴を残す理由：履歴は「確定した版と時刻」という事実で、location が破棄されても正しい。上限（2000 session の LRU、session ごとの区間の上限）がある。破棄された location の session が作り直された location で続くと、窓が破棄をまたいでも正しく帰属できる（E1 の 3 件）。

### D5. session ごとの片付け（記憶の扱いを今と同じ程度に保つ）

今は、どこかの location の破棄のたびに全消去が走り、結果として全 session の状態が回収されている（E8）。A ではそれが無くなるので、解放と削除で、その session の分を確実に回収する。

- **片付ける関数（新しい。名前は builder）：** `forgetSession(sessionID, { keepSessionFacts })`。返った後、client はその session に属する次のものを持たない。`keepSessionFacts` のときは「session の事実」（版の履歴、その session の親への link、その session の今の location。rev4）だけを残す。
  - session で引く map：今の `clearSessionTraceState` が消すもの全部と、`turnVersionSummaries` のその session の分。
  - `sessionParentIds`：**key がその session の entry**（その session を子とする「子 → 親」の link）。`keepSessionFacts` のときは残す。値がその session の entry（その session を親とする子の link）は消さない。それは子の事実で、子の削除か上限で消える。
  - message、call、event の ID で引く map と set のうち、**その session のために足した entry**：`tracedMessageIds`、`tracedGenerationIds`（assistant の message ID と、失敗した step の event ID）、`tracedEventIds`、`generationSpansByMessageId`、`activeGenerationStepsByMessageId`、`turnObservationsByMessageId`、`assistantParts`、`toolMessageIdsByCallId`、`activeToolObservations`、`finalizedToolCallIds`、`tracedReasoningIds`。
  - その session の今の location（D3 の F）：`keepSessionFacts` のときは残す。
  - 受け持ち（D3）。
- **ID で引く entry を session に結びつける方法：** entry を足すすべての箇所で、その session の索引（session → その session のために足した ID）にも足す。足す箇所では session が分かっている（`input.sessionID`、`part.sessionID`、`observation.sessionID`）。索引の形は builder に任せる。
- **使い分け：**
  - 解放（D4）：`forgetSession(s, { keepSessionFacts: true })`。
  - v2 の `session.deleted`：`forgetSession(s, { keepSessionFacts: false })`（今の `clearSessionTraceState` と同じく履歴も消す。加えて ID の entry、key がその session の `sessionParentIds`、その session の今の location も回収する）。
  - `clearSessionTraceState`（v1 が `session.idle` で使う）は、**今の意味のまま**にする。v1 は message の更新の event から span を作るので、idle の後に同じ message の event が届くと、重複を防ぐ set を消した場合に span が二重になり得る（確かめていない。v1 の挙動を変えないための判断）。索引のその session の entry と受け持ちだけは消す（帳簿だけで、v1 の挙動は変えない）。
  - `clearTraceState`（全体の reset。v2 からは呼ばなくなる）は今の意味のまま。索引と受け持ちも消し、履歴の消去は coverage を無効にする（D6 の H1）。
- 回収の時点は、その location が idle で破棄される時（60 分）か、session の削除か、OpenCode の終了。これは upstream を 1 つの location で使う場合と同じ。

**親の session への link を解放で残す理由と、その上限（rev2、builder check の Q2）：**

- `sessionParentIds` は、子の session の `session.created`（`parentID` つき）で 1 回だけ記録される。`session.created` は作成の時の event なので、子の session が後で続くとき（親が subagent の session を `sessionID` で再開するなど。v2.1.4 の subagent の tool は `sessionID` の入力を受け付ける）には出ない。
- 解放で消すと、作り直された location で子の session が続いたとき、子の turn は親の span の下に入らない。`getSessionParentSpan` が親を引けないので、子の turn は `langfuse.internal.is_app_root=true` の root の trace になり、metadata の `parentSessionID` も空になる。root turn は Helpfulness の母集団なので、母集団が変わる（反目標）。今の不具合でも、どこかの破棄のたびに同じことが起きている。
- link は「この session はあの session の子」という事実で、location の破棄で変わらない。版の履歴と同じ扱いにする。
- **上限：** `sessionParentIds` は最大 2000 件（版の履歴の session の上限と同じ）。超えたら、最も古く記録した entry から消す。entry 1 件は ID の文字列 2 つで小さい。上限で消えた子の session が後で続くと、子の turn は root になる（§5）。
- **残しても nesting が保たれる理由：** 子の session が続くのは、親がまた動いているとき（作り直された location で、親の generation が active）。`getSessionParentSpan` は、親の今の active な generation か turn の span を、共有の map から引く。親の側の古い状態は要らない。
- `clearSessionTraceState`（v1）は、今どおり `sessionParentIds` を消さない。`clearTraceState` は今どおり全部消す（今の location の記録も消す）。
- **今の location の記録（rev4）も同じ扱い：** 解放では残し、削除で消す。上限は 2000 件、古い順（移動は 31 日で 81 回なので、ふつうは届かない。E10）。上限で消えた session は「記録されていない」に戻り、R2、R3 は記録が無いときの規則で動く。

### D6. 履歴が無い・消えた窓の status

- **H1：全体の reset は coverage を無効にする。** `SessionVersionHistory.clear()` は `coverageCompleteSinceMs` を `max(今の値, now)` にする。reset より前から始まる窓は `unavailable`。
  - 理由：reset の後に新しく確定した値だけで、reset をまたぐ窓の値を作ると誤る。例：窓 `[5, 40]`、`@7` が t=10 に確定、t=20 に reset、`@8` が t=30 に確定 → 正しくは `:mixed` だが、今の実装は `@8` を返す。
- **H2：`summarize()` は `none` を返さない。** 窓の中にも、窓の前にも確定した値が無いとき（session の記録が無い場合を含む）は `unavailable` を返す。したがって、`promptVersions` が有効なら、`session.id` を持つ span（generation と turn 以外）と、有効な間に始まった turn は、値か `agentsMdStatus=unavailable` のどちらかを必ず持つ。
  - 理由：「記録が無い」は「その前に版が無かった」を証明しない（再起動の前から続く session、LRU で捨てた session、reset、削除の後に届いた span）。窓の契約の「窓の前で最後に確定した値」が決められないので、不明として扱う。
  - session の削除（`drop`）には墓標を持たない。削除の後に届いた span は、記録が無いので H2 で `unavailable` になる。
- **status の値：** 既存の `unavailable` を使う（`#223` の D4 の列挙のまま。`promptVersionsSchema` は `"1"` のまま）。理由の区別のために新しい値（例：`no_history`）を足す案は、列挙と下流の集計の手順を変えるので採らない。
- **結果として変わること：** 新しい session の最初の generation より前の span（最初の `opencode.message.user` の event など）と、確定した generation が 1 つも無い turn にも、`agentsMdStatus=unavailable` が付く。今は何も付かない。どちらも release は付かないので、release ごとの集計は変わらない。
- generation の span（G1〜G5）の付け方は変えない。

### D7. 互換性

- **共有 client が別の build のもの（受け持ちの API が無い）：** instance は受け持ちを取らず、cleanup は flush だけ、`session.deleted` は今どおり `clearSessionTraceState`。API の有無は、prompt link の marker と同じく、実行時に確かめる（hook が例外を投げないこと）。
- **この build の client を古い build（`.3`、upstream）の instance が共有：** その instance の破棄は今どおり全消去する。H1 によって、影響を受けた窓は `unavailable`（説明つき）になる。
- **span processor：** 数と型を変えない（evaluation-grains の gate、3〜5 個）。
- **option がない場合：** location が 1 つの process では、upstream `v0.5.2` と同じ span を出す。location が複数の process では、ある location の破棄で他の location の observation を終えなくなる（upstream は終える）。FORK.md の「Without promptLinking and promptVersions options the plugin sends the same spans as upstream v0.5.2」に、この条件を書き足す。
- **v1（OpenCode 1）：** `src/v1.ts` は変えない。live の経路ではない（E9：OpenCode 2 の loader は default export の `setup` だけを使い、`server` の entry を呼ばない）。prompt versions も OpenCode 1 では動かない（README）。v1 の無差別の終了処理は upstream の挙動として残る。
- **`ctx.location`：** v2.1.4 の plugin の context にはある（E10）。無い context では、今の location の比較をしない（D3）。
- **option の schema、metadata の key と値の種類、依存の範囲：** 変えない。

### D8. テスト（RED／GREEN）

テストを書く worker は、書く前に `test-audit` を load する。既存の fixture の意味を変えるもの（下の「変わる既存のテスト」）も同じ。

**この不具合を捕まえるテスト（今の code で RED）：**

1. 統合（built の entrypoint、`v2-prompt-versions.test.ts` の harness）：instance A と B が client を共有する。B で session-b に prompt と generation（`@7`）を流し、turn を開いたままにする。A を破棄する（破棄は flush する）。
   - この時点で、session-b の `opencode.turn` が export されていない（A の破棄で終わっていない）。
   - **A の破棄の後、新しい generation を流す前に**（rev3、N1）、task の形の span（窓の開始は prompt の前）を emit する → task に `langfuse.release=policy/AGENTS@7`（破棄の前に確定した履歴だけで帰属する）。
   - その後、B で同じ turn に 2 つ目の generation を流し、session-b を終える。session-b の turn は 1 つだけで、release は `@7`。
2. 履歴の単体：`@7` を t=10 に確定、t=20 に `clear()`、`@8` を t=30 に確定 → 窓 `[5, 40]` は `unavailable`（今は `@8`）。窓 `[20, 40]` は `@8`。
3. 履歴の単体：記録の無い session の窓 → `unavailable`（今は `none`）。
4. 統合：履歴の無い session の task の形の span → release も version も無く、`agentsMdStatus=unavailable`（今は何も付かない）。

**範囲を狭めすぎないことを守るテスト：**

5. 統合：A で session-a の turn を開いたまま A を破棄 → session-a の turn と generation が export され、turn に release がある（放置された observation は今どおり終わる）。
6. client の単体（rev3 で R2〜R4 に合わせた）：X が event で s を受け持つ → Y の hook で s は Y に移る → X の event での受け持ちは断られる（client の状態は変わらない）→ X の解放は s に何もしない → Y の解放で s が終わる。誰も持たない s2 の event は、その instance が受け持つ。`session.deleted` は、持っていない instance からでも s を片付ける。
7. client の単体（回収）：X が s1、Y が s2 を受け持ち、どちらにも turn、generation、tool がある。s1 は親 p の子（`session.created` に `parentID` つき）→ X の解放の後、s1 の entry は D5 の全部の map と set で 0 件（テスト専用の読取り口で数える。`debugPromptVersionState` と同じ扱い）。ただし s1 の版の履歴と `sessionParentIds` の s1 → p は残る。s2 の entry は全部残る。`session.deleted` の片付けでは、s1 の entry、履歴、s1 → p のすべてが 0 件。p の削除では、s1 → p は消えない。
8. 統合：受け持ちの API が無い共有 client（テストで API を消したもの）でも、hook と破棄が例外を投げない。
9. 統合（rev2、今の code で RED）：instance A で親 p と子 c（`session.created` に `parentID: p`）を流し、どちらも idle にして A を破棄する。instance A′ を作り、p に prompt を流して generation を active にした後、c に prompt を流す → c の turn は p の active な generation の span の下に入る（`parentSpanId` と trace ID が一致し、turn の metadata の `parentSessionID` が p）。今の code は破棄で `sessionParentIds` を全部消すので、c の turn は root になる。
10. client の単体（rev2）：`sessionParentIds` の上限。2001 件目を記録すると、最も古い entry が消え、ほかは残る。

**rev3 で足したテスト（どれも今の code で RED）：**

11. 統合（B1）：遅れて届いた古い event。instance A で session-s に prompt と generation（`@7`）を流し、run を終える（A が受け持つ）。instance B で session-s の prompt の hook を呼び（受け持ちは B に移る）、generation を流して turn2 を開いたままにする。その後、A の event の列に、session-s の古い event（`session.step.started` と `session.execution.succeeded`）を流す。
    - turn2 は export されない（A の古い `session.execution.succeeded` が B の turn を終えない）。
    - A を破棄しても turn2 は export されない（A は session-s を受け持っていない）。
    - B で turn2 を終えると、turn2 が 1 つだけ export され、release は `@7`。
    - 今の code では、A の `session.execution.succeeded` が session-s の active な observation を全部終えるので、turn2 が早く export される。
12. 統合（B2）：破棄の後の callback。
    - hook：instance A の `session.prompt` の handler を（harness が登録時に受け取ったものを）A の破棄の後に、まだ誰も持っていない session-x について呼ぶ → flush しても `opencode.message.user` も `opencode.turn` も export されず、client に session-x の受け持ちも状態も無い（テスト専用の読取り口）。今の code では `traceUserPrompt` が turn を作り、`opencode.message.user` が export される。
    - event：cleanup が始まった後に届く event（`v2.test.ts` の形で、subscribe が abort の後に 1 つ event を返す）→ mock の client の method が呼ばれない。

13. 統合（N1。E1 の「turn の終了後、task の emit の前に破棄」の 3 件）：instance A で session-a に prompt と generation（`@7`）を流し、session-a を終える（turn は正常に終わる）。A を破棄する。新しい generation は流さずに、session-a の task の形の span（窓の開始は prompt の前）を emit する → task に `langfuse.release=policy/AGENTS@7`。今の code は破棄で履歴を消すので、何も付かない。

**rev4 で足したテスト：**

14. 統合（rev4 の指摘 1。今の code で RED）：遅れて呼ばれた古い location の hook。instance A（location `/a`）と B（location `/b`）。harness の `ctx.location` を instance ごとに変える。
    - A で session-s に prompt と generation（`@7`）を流す（A が受け持つ）。
    - **順序 1（記録の後に古い hook）：** session-s の `session.moved`（行き先 `/b`、`durable.seq` 1）を A と B の両方の event の列に流す → B が受け持つ。その後で、A の `session.prompt` の handler を session-s について呼ぶ（遅れた hook）→ turn は作られる（hook の内容は本物）が、受け持ちは B のまま（テスト専用の読取り口）。続けて B で generation を流し、`session.execution.succeeded` を流す → B の generation が export され、turn は B の `execution.succeeded` で 1 回だけ終わる。A を破棄しても、何も終わらない。
    - **順序 2（記録の前に古い hook）：** `session.moved` を流す前に A の prompt の handler を呼ぶ（A が受け持つ）。その後で `session.moved` を B の列にだけ流す → B が受け持つ。A の列には、A の古い `session.execution.succeeded` を流す → 何もしない（B の turn は開いたまま）。B で run を終えると、turn が 1 回だけ終わる。
    - **古い移動：** `durable.seq` が小さい `session.moved`（行き先 `/a`）を後から流しても、今の location は `/b` のまま。
    - 今の code では、A の破棄か A の古い `execution.succeeded` が B の turn を早く終える。
15. 統合（rev4 の指摘 2）：移った後に届いた古い `session.created`。A で親 p に prompt を流す。子 c の `session.created`（`parentID: p`）を A の列に入れる前に、c を B に移し（`session.moved` を B に流す）、B で c の prompt の hook を呼ぶ（B が受け持つ）。その後で、A の列に c の `session.created` を流す → A は c を受け持っていないが、c → p の link は記録される（F）。p の generation を active にして、B で c に次の prompt を流す → c の turn は p の generation の下に入る（`parentSpanId`、metadata の `parentSessionID`）。そのうえで A を破棄し、もう一度 B で c に prompt を流しても、c の turn の metadata の `parentSessionID` は p のまま（link が残っている。p はもう動いていないので、親の span の下には入らなくてよい）。今の code では A の破棄で link が消えるので RED。

**変わる既存のテスト（意味が変わる。`test-audit` の対象）：**

- `prompt-version-history.test.ts` の `{ kind: "none" }` の 3 か所（窓の前に確定が無い、捨てた session、`drop` の後）→ `unavailable`。`drop` のテストの「coverage を動かさない」は残す。
- `v2.test.ts` の mock の runtime：受け持ちの API を足し、「破棄で `clearTraceState` を呼ぶ」前提の期待を、解放の API の呼び出しに変える。
- client を複数のテストで使い回し、`afterEach` で `clearTraceState()` を呼ぶテスト（`langfuse-prompt-versions.test.ts`）：H1 で coverage が進むので、各テストの窓は、そのテストの中の時刻から始める。
- `#223` の設計の D8 の 11 の「s2 は `none`」は `unavailable` になる（§4）。

**変えないことの確認（既存）：** option が無いときの golden、span processor の数と型、`LANGFUSE_RELEASE` を設定しても release が残ること、pending の task が `unavailable` になること。

検証の一式：`pnpm run format:check`、`pnpm run build`、`pnpm run lint`、`pnpm run knip`、`pnpm run test:integration`（CI と同じ）。

### D9. 公開と統合

- **fork：** 枝 `fix/location-cleanup-history-0.5`（`release/0.5.2-mageyuki` の `6aca6fa` から）。
  - 版：`package.json` を `0.5.2-mageyuki.4`（`langfuse.plugin.version` は build の時にここから入る）。
  - 依存：`.3` と同じ範囲（`dependencies`、`peerDependencies`、lockfile の解決は変えない）。
  - 文書：
    - FORK.md の「Changes from upstream」に 5 つ目の change set「location-scoped cleanup（fix、`0.5.2-mageyuki.4`）」を足す（触る file：`src/v2.ts`、`src/langfuse.ts`、`src/prompt-version-history.ts`、README、test）。upstream にも同じ不具合がある（`v0.6.0` 時点）ことと、提案はしていないことを書く。D7 の「option が無い場合」の条件を書き足す。
    - CHANGELOG.md に `0.5.2-mageyuki.4`：Fixed（location の破棄が他の location の session と版の履歴を消していた）、Changed（履歴が無い窓は `unavailable`）。
    - README の Prompt Versions の窓の説明に、「窓の中にも前にも確定した値が無い（再起動の後に初めて見た session、全体の reset の後など）ときも `unavailable`」を足す。
  - 分類は high（並行性の設計と、取り消せない publish）。最終 review、Copilot、merge、publish の手順は host の規則と `#223` の D9 の形（merge commit の SHA を detached で build、`npm pack`、tgz の確認、publish、registry の `dist.integrity` の照合、tag `mageyuki-0.5.2-mageyuki.4`）に従う。publish はユーザーの承認の後。
- **config（別の PR）：** `integrations/package-release/manifest.json` の版と SRI、`opencode.jsonc` の plugin の pin（options は変えない）、`tests/langfuse_plugin_state.py` の版、package-release README と、pin の版を書いている文書。`package-release.py check`、`test-opencode-config.sh`、scratch に install した `.4` での pinned 合成テスト（`tests/evaluation-grains-pinned.test.mjs`、route が `ok`）。
- **有効化：** config の merge と primary checkout の fast-forward の後、ユーザーが選んだ時刻に OpenCode service を再起動する。
- **rollback：** pin を `.3` に戻して再起動する（不具合は戻る）。option は変えていないので、それ以外の手順は要らない。

### D10. live の受け入れ（再起動の後、read-only）

期間と分母は `#223` の D8 と同じ（再起動の 5 分後から 24 時間か、root turn が 50 件に達するまでの長い方）。

1. task と root turn のそれぞれで、`langfuse.release` が空でないものが 90% 以上。
2. release が空の task と root turn は、**すべて** `agentsMdStatus` を持つ（H2 によって、status の無い空は 0 件のはず）。
3. **主な修正の確認（rev3、N2 で書き直した）：** 時刻が近いことは候補を選ぶのにだけ使い、合否は「turn の span が、その turn の run より先に終わったか」という因果の印で決める。
   - **印（OpenCode の記録で判定する）：** OpenCode の DB（`~/.local/share/opencode/opencode.db`、read-only）の `session_message` には、run の終わりに `type = 'idle'` の行（`outcome` と `time.created` つき）が、新しい prompt に `type = 'user'` の行が入る。turn は run の終わり（`session.execution.succeeded`／`interrupted`／`failed`）か、次の prompt で正常に終わる。そこで、root turn（開始 S、終わり T）について、同じ session の行を見る。**正常**：S の後の最初の `idle` の行が T + 2 秒より前にある、または S と T + 2 秒の間に次の `user` の行がある（run の途中の prompt で終わった場合）。**強制終了**：どちらも無い（turn の span が終わった後も、その run が続いていた）。2 秒は、event の作成から plugin の処理までの遅れの余裕。
   - **印が測れることを先に確かめる：** 修正の前の期間（debugger の期間、2026-10-21 14:48Z〜2026-10-24 08:26Z）に、同じ印を当てはめる。eviction の直後に終わった、他の directory の 29 件のうち大部分が「強制終了」になり、eviction に近くない root turn では「強制終了」がほとんど出ないこと。そうならなければ、この印は使えないので、3 は「未確認」として記録し、1、2、4 で判断する。
   - **候補：** 期間内の `location services evicted` のそれぞれについて、その時刻に開いていた root turn（開始 < eviction < 終了）のうち、破棄された directory ではない session のもの（directory は `session_v2` で引く）。
   - **合否：** 候補のうち「強制終了」が 0 件。あわせて、期間内の root turn 全体の「強制終了」の件数を、修正の前の期間の件数と並べて報告する（eviction 以外の原因で早く終わる turn も見えるようにする）。
   - 期間内に候補のある eviction が 1 つも無ければ、3 は「未確認」として記録し、期間を延ばす。
4. debugger の分類をもう一度当てはめ、「location の破棄で履歴が消えた」は 0 件。残る空は pending（受け入れた限界）か、再起動をまたぐ窓だけ。
5. evaluation-grains の route が `ok`、task の件数が再起動の前と同じ程度。
6. **観察（合否ではない）：** OpenCode server の RSS を、再起動の直後と 24 時間後に記録する（D5 の回収の時点の変化を見るため。§5）。

## 4. 既存の方針との違い・新しい決定

- **新しい決定：** D1〜D10（本書の判断）。
- **`#223` の設計（`~/.config/opencode/docs/superpowers/specs/2026-10-21-issue223-prompt-version-attribution-design.md`）との違い：**
  - D5「履歴が無い session なら、付けない」、窓の契約の 3「どちらも無ければ付けない」→ `unavailable` を付ける（H2）。ユーザーが承認した範囲の 2 による。
  - D5「`clearTraceState`、`clearSessionTraceState` は…その session の履歴と未確定の記録は消す」→ v2 の破棄では履歴を消さない。全体の reset は coverage を無効にする（H1）。
  - D8 の 11「s2 は `none`」→ `unavailable`。
- **FORK.md との違い：** 「option が無ければ upstream `v0.5.2` と同じ span」は、location が 1 つの process に限る（D7）。
- **upstream との違い：** location の破棄で他の location の observation を終えない。location の破棄で、子の session の親への link を消さない（上限 2000 件）。v2 の `session.deleted` は、message の ID の entry も回収する。

## 5. リスクと限界

| リスク                                                                               | 扱い                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenCode が将来、session の hook か event を複数の location に配る                   | hook は受け持ちを移す（R2）ので、間違った location の instance に hook が届くと、その instance の破棄で、別の instance が扱っている session を終え得る（今より狭い）。前提は E5（v2.1.4 の bundle で確かめた事実）。再起動の時の binary が v2.1.4 でなければ D3 の確認をやり直し、破れていれば設計に戻す。OpenCode の更新の後は D10 の 3 を再実行する                                                                              |
| `sessionParentIds` の上限（2000 件）で消えた子の session が、後で続く                | 子の turn は root になる。上限は最も古い entry から消すので、まれ。process の再起動でも link は消える（今と同じ）                                                                                                                                                                                                                                                                                                                  |
| 回収の時点が遅くなる（今は不具合の副作用で、どこかの破棄のたびに全部回収されていた） | 忙しい location の session の状態は、その location が 60 分 idle になるまで残る。upstream を 1 つの location で使う場合と同じ。D10 の 6 で RSS を観察する。増え方が問題なら、終わった generation の span を span context だけにして持つ（upstream `c7f3a20` の `wrapSpanContext` と同じ形）別の変更を検討する                                                                                                                      |
| 実行中の session がある location が、config の変更などで破棄される                   | 解放で今どおり終える。作り直された instance が先にその session を受け持てば、終えずに続ける（どちらになるかは順序による）。step の途中で移ると、その generation の出力は失われる（`generationDetails` は instance の中）。upstream と同じ種類の限界                                                                                                                                                                                |
| 受け持ちが移る間の取りこぼし（R3）                                                   | D3 の「移る時の取りこぼし」の 2 つの場合だけ。実行中の location が作り直される場合と、移動の前の A の run の event が、B が受け持った後に A に遅れて届く場合。捨てた間の generation や tool は記録されないことがある。B の turn を終えることも、受け持ちを取り返すこともない。移動は 31 日で 81 回、debugger の期間では 1 回（E10）                                                                                                |
| `session.moved` を誰も記録する前の、古い location の遅れた hook（rev4）              | A が一時的に受け持つが、A か B が `session.moved` を記録した時点で外れる（F）。B の移動後の event は、B が先に `session.moved` を処理するので落ちない（D3）。A の破棄が B の turn を終えることは無い。残るのは、その間に A の古い event が A の受け持ちで処理されることだけで、それは移動の前の run の event                                                                                                                       |
| 受け持ちが無い session を、古い location の instance が受け持つ（rev6）              | 受け持ちが無いのは、どの生きている instance もその session を trace していないときだけなので、他の instance の turn は終わらない。古い instance がその間に処理するのは、届いた古い event だけ。行き先の instance は最初の hook で取り返す（記録された location が自分と同じ）。hook の前に届いた行き先の run の event は、受け持ちが古い instance にある間は捨てられ得る（`session.moved` を処理していれば、行き先が先に受け持つ） |
| `ctx.location` が無い context（古い OpenCode、テストの mock）                        | 自分の location が分からないので、記録された location との比較をしない（rev3 の規則と同じに動く）。v2.1.4 の live では `ctx.location` がある（E10）                                                                                                                                                                                                                                                                                |
| 解放の後に古い tool の `execute.after` が届く                                        | `finalizedToolCallIds` を回収したので、tool の span が二重になり得る。実行中の破棄の場合だけで、今の全消去と同じ                                                                                                                                                                                                                                                                                                                   |
| 索引に足す箇所の漏れ                                                                 | 回収の漏れ（正しさは変わらない）。D8 の 7 で D5 の全部の map と set を数える                                                                                                                                                                                                                                                                                                                                                       |
| 新しい session の最初の generation より前の span にも `unavailable` が付く           | release は付かないので集計は変わらない。「まだ読み込まれていない」と「不明」を区別したくなったら、session の作成を履歴に知らせる別の変更で区別できる                                                                                                                                                                                                                                                                               |
| v1 の無差別の終了処理                                                                | live の経路ではない（D7）                                                                                                                                                                                                                                                                                                                                                                                                          |
| pending の task（5 件）、再起動をまたぐ窓                                            | 受け入れた限界と設計どおりのまま（`unavailable`）                                                                                                                                                                                                                                                                                                                                                                                  |
| npm の publish は取り消せない                                                        | `#223` の D9 の確認（SHA、tgz、integrity）。失敗したら同じ版を作り直さない                                                                                                                                                                                                                                                                                                                                                         |

## 6. builder に任せること

- 受け持ちの API の名前と形（例：`holdSession(holder, sessionID, { transfer })` が受け持てたかを返す。`releaseSessions(holder)`、`forgetSession(sessionID, { keepSessionFacts })`。またはそれらを返す 1 つの scope の object）、token の型、`disposed` の印の持ち方（R1）、location の key の作り方（`directory` と `workspaceID`）、`session.moved` の新しさの比べ方（`durable.seq`。無ければ `created`）、harness で instance ごとに `ctx.location` を渡す方法。
- `sessionParentIds` の上限の実装（`rememberSessionParent` で同じ key を記録し直したときに、順番を新しくするかどうかを含む）。
- 索引の形（D5）と、足す箇所の網羅。`traceToolError` のように `sessionID` が任意の入口での session の求め方（`activeToolObservations` の値から引く）。
- 実行時に API の有無を確かめる方法（D7。`PROMPT_LINKING` の marker と同じ考え方）。
- テスト専用の読取り口の形、`HistorySummary` から `none` を消すかどうか（返さなければよい）、harness の変更（OTLP の schema に `parentSpanId` を足すかなど）。
- README、FORK.md、CHANGELOG の正確な文言（意味は D9 のとおり）。

## 7. 未決事項と、designer の判断

**ユーザーへの問い：** なし。決まっている範囲の 1〜3 の中で決められた。

**Controller が確かめること：**

- 分類（high）と、実装の前の `plan-reviewer-critical`（並行性の設計、公開する package の契約）。
- 再起動の時の OpenCode の binary の版（v2.1.4 でなければ D3 の確認をやり直す）。

**designer の判断（読むときに確かめてほしいもの）：**

1. 方式は A（受け持ちと、その分だけの解放）。B〜E は D2 の理由で採らない。
2. 解放でも版の履歴は残す（範囲の 1 の「履歴を消さない」を、自分の session にも当てはめた）。
3. （rev4）受け持ちは、session の今の location（`session.moved` の行き先）にいる、生きている instance だけが取れる。記録が無い session では、hook と、誰も持っていないときの event で取れる。event で状態を変えてよいのは受け持つ instance だけ。破棄の後の callback は何もしない。1 回きりの事実（`session.created` の親への link、`session.moved` の行き先、`session.deleted`）は受け持ちに関係なく処理する。順序をそろえる仕組み（epoch など）は持たず、`session.moved` の新しさだけを `durable.seq` で比べる。
4. 回収の範囲を、message、call、event の ID の entry まで広げる（D5）。v1 の `clearSessionTraceState` の意味は変えない。
5. 履歴が無い窓は `none` をやめて `unavailable`（H2）。新しい status の値は足さない。全体の reset は coverage を無効にする（H1）。
6. 共有 client が別の build のものなら、受け持ちを取らず flush だけ。
7. v1 は変えない。
8. （rev3）D10 の 3 は、時刻の近さで候補を選び、OpenCode の `session_message` の `idle`／`user` の行で「run より先に終わった turn」を判定する。印は、修正の前の期間で使えることを先に確かめる。RSS は観察（合否ではない）。
9. （rev2）解放では、その session の親への link（`sessionParentIds` の key がその session の entry）を版の履歴と同じく残す。削除で消すのは key がその session の entry だけ。上限は 2000 件、古い順。
10. （rev2）hook と event の配り方は v2.1.4 の bundle で事実として確かめたので、計画に確認の関門を置かない。再起動の時の binary が違えば確認をやり直し、破れていれば設計に戻す（D3）。

## 8. builder check の仕分け（rev2、2026-10-24）

fresh な `general` の subagent が read-only で読んだ。問いは 2 つ。

| 問い                                                                                                                                                                                                                                                                                                                        | 仕分け                                                                            | 本書への反映                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1：hook が location ごとに配られるかは未確認（E5）。hook が全 instance に届くなら D3 の保証が崩れる。計画の最初に bundle の確認の関門を置くか。崩れていたら builder は設計に戻るのか、別の案（event だけで受け持つ、hook の入力で location を絞る）を選ぶのか。D7 の「v1 の `server` の entry は live ではない」も確かめよ | **答えあり**（designer が bundle と log を read-only で読み、事実として確かめた） | E5 を書き直した：`@opencode/PluginHooks` は location ごとの service で、`session.prompt`、`session.context`、`tool.execute.*` はその session の location の service から呼ばれる。event も setup の時の location で絞られる。E9 を足した：OpenCode 2 の loader は `setup` だけを使い、v1 の `server` の entry は呼ばない。D3 に、計画には関門が要らないこと、再起動の時の binary が v2.1.4 でなければ確認をやり直すこと（確かめる箇所の一覧）、破れていたら builder は別の案に切り替えず設計に戻すこと（理由つき）を書いた。§5 と §7 も直した |
| Q2：`forgetSession` は `sessionParentIds` のどの entry を消すのか（key がその session か、その session を指す entry か）。解放の後、同じ location で同じ session が続くとき、親子の nesting を保つのか（版の履歴と同じ例外）、§5 の限界として受け入れるのか                                                                 | **designer の判断**（ユーザーの範囲を変えずに決められる。作るものの細部）         | 保つことにした（D5「親の session への link を解放で残す理由と、その上限」）。消すのは key がその session の entry だけで、解放では残し、削除で消す。上限は 2000 件、古い順。D1 の表、D4、D8 の 7（期待を直した）、D8 の 9 と 10（足した）、§5、§6、§7 の 9 に反映した                                                                                                                                                                                                                                                                         |

ユーザーに持っていく問い（「theirs」）は無い。

## 9. plan-reviewer-critical の指摘の修正（rev3、2026-10-24）

判定は REVISION_REQUIRED。Controller は 4 件すべてを受理した（B1、B2 は設計で直す。N1、N2 も直す）。ユーザーの範囲は変えていない。単純さを優先し、順序をそろえる仕組みではなく「古い callback は何もしない」規則で直した。

| 指摘                                                                                                                                                                                                                                                  | 直したこと                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1：event の loop が `forceFlush` を待つので、古い location の instance A に古い event が遅れて届き、session が B に移って B の hook が受け持った後に、A が受け持ちを取り返し得る。A の古い `session.execution.succeeded` が B の今の turn を終え得る | D3 を R1〜R4 に置き換えた。session の状態を変えてよいのは、その session を受け持つ、生きている instance だけ。hook は受け持ちを移す（R2。hook はその session を今処理している location から同期的に呼ばれる。E5）。event は、誰も持っていないときか自分が持っているときだけ処理し、他が持っていれば丸ごと何もしない（R3）。削除は受け持ちに関係なく片付ける（R4）。D8 の 11 を足した（A の古い `step.started` と `execution.succeeded` が、B の turn も受け持ちも変えないこと）。D8 の 6 を R2〜R4 に合わせた。移る間の取りこぼしと、run の途中の移動を §5 に書いた |
| B2：`PluginHooks.trigger` は先に取り出した callback の配列を回すので、破棄した instance A の hook が cleanup の後に呼ばれ、誰も持たない session を受け持ち、`traceUserPrompt` で turn を作り、誰も片付けない状態が残り得る                            | R1：cleanup の最初に `disposed` の印を立て、以後の hook と event は入口で何もしない。D4 の手順に足した。D8 の 12 を足した（破棄の後に hook を呼んでも `opencode.message.user` も turn も export されず、受け持ちも状態も残らない。cleanup が始まった後に届いた event では client が呼ばれない）                                                                                                                                                                                                                                                                     |
| N1：D8 の 1 は、破棄の後に新しい `@7` の generation を流すので、履歴を消す退行が隠れる                                                                                                                                                                | D8 の 1 で、破棄の後、新しい generation の前に task を emit して `@7` を確かめるようにした。D8 の 13 を足した（自分の session の turn が正常に終わった後に破棄し、新しい generation 無しで task が `@7` になる。E1 の 3 件）                                                                                                                                                                                                                                                                                                                                        |
| N2：D10 の 3 の「eviction の 100 ms 以内に終わった他の location の turn が無い」は因果を示さない                                                                                                                                                      | D10 の 3 を書き直した。時刻の近さは候補を選ぶのにだけ使う。合否は OpenCode の `session_message` の `idle`／`user` の行で「turn の span が、その run より先に終わったか」を判定する。この印が測れることを、修正の前の期間（debugger の 29 件）で先に確かめ、測れなければ 3 は「未確認」として 1、2、4 で判断する。root turn 全体の「強制終了」の件数も、修正の前と並べて報告する                                                                                                                                                                                     |

ユーザーに持っていく問い（「theirs」）は無い。

## 10. 再 review の blocking の修正（rev4、2026-10-24）

rev3 の再 review で、B2、N1、N2 は解消された。残った 2 つの blocking を Controller が受理した。ユーザーの範囲は変えていない。どちらも**修正**で閉じた（範囲を区切った限界にはしていない）。

| blocking                                                                                                                                                                                                                                                                                                                                                                                                                         | 閉じ方                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1：R2 の「同期的な hook はその session の今の location から来る」は成り立たない。`Session.prompt` は取ってきた session の object の location で `SessionPrompt.prepare` を動かし、`PluginHooks.trigger` は callback を順に待つ。その間に session が B に移り、B の hook が受け持った後で、生きている A の遅れた hook が受け持ちを A に戻し得る。そうなると、R3 が A の古い event を受け付け、A の後の破棄が B の turn を終え得る | **修正。** Controller の案のとおり、`session.moved` の行き先を「session の今の location」として共有の表に記録する（D3 の F。`durable.seq` で新しいものだけ）。受け持ちを取れるのは、今の location が記録されていないか、自分の location と同じ instance だけにした（R2、R3、F の 3 か所すべて）。`session.moved` を記録した時点で、行き先と違う location の受け持ちは外れ、行き先の instance が受け持つ。hook の内容（prompt など）は遅れても本物なので、client の処理はするが、受け持ちは変えない。成り立つことを read-only で確かめた（E10）：`session.moved` は行き先の `data.location` と `durable.seq` を持ち、plugin に配る event の集合に入っている。plugin の `ctx.location` は `directory` と `workspaceID` を持つ。B の移動後の event は、B の列で `session.moved` より後に来るので落ちない。移動の頻度は 31 日で 81 回、debugger の期間では 1 回。D8 の 14 を足した（記録の後の古い hook、記録の前の古い hook、古い移動。今の code で RED） |
| 2：R3 は受け持っていない instance の `session.created(parentID)` を捨てるが、親への link は 1 回しか記録されない                                                                                                                                                                                                                                                                                                                 | **修正。** 1 回きりの事実は、受け持ちに関係なく記録する（D3 の F）。該当するのは `session.created` の親への link、`session.moved` の行き先、`session.deleted`（R4）の 3 つで、`v2.ts` が扱うほかの event は run ごとに何度も出る。どれも active な observation を終えたり変えたりしない。D8 の 15 を足した（移動の後に古い `session.created` が A に届いても link が記録され、A の破棄の後も残る）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| rev5（2026-10-24、reviewer-critical の F1、Controller が受理・決定）：破棄の印の後は `session.moved` も捨てられる。記録が `/a` で `/b` への移動が A の loop の中で待っている間に A の cleanup が始まると、記録は `/a` のまま残り、後で作られた B は受け持てず、B の turn は終わらない                                                                                                                                            | **修正。** D3 の rev5 の (a)（印の後も、loop が終わるまで F の事実を処理する。印の後の instance は受け持たない）と (b)（記録された location に生きている instance が無いときは、誰も受け持っていない session を別の location の instance も受け持てる。生きている instance があれば B1 の保護は残る）。テスト：reviewer の順序そのもの（記録あり、行き先の instance は後で作る、移動を読む前に cleanup）で、B が受け持ち、run の event と turn の終わりが記録されること（rev5 の前の実装で RED）。記録された location に生きている B がいれば、受け持ちが空でも A は取れないこと（(b) が B1 を開き直さないこと）。印の後に届いた `session.created` と `session.deleted` が記録され、run の event は何もしないこと（rev5 の前で RED）                                                                                                                                                                                                                   |
| rev6（2026-10-24、再 review の RR1、RR2、Controller が受理・決定）：RR1：rev5 の (b) は、記録された location に生きている instance がいれば記録を確かめたとみなす。移動が失われ、古い location `/a` が B より先に作り直されると、B は受け持てず、run の event が捨てられ、turn が終わらない。RR2：印の後の instance の location が行き先と同じとき、`moved` は行き先と違う受け持ちを外す前に戻る                                 | **修正。** 回復の条件を「その session に今の受け持ちが無い」に変えた（D3 の rev6）。受け持ちがあるときの移し方（記録された location が無いか自分と同じときだけ）は変えない。生きている instance の集合は無くした。印の後の instance は、行き先と違う受け持ちを外すが受け持たない。テスト：RR1 の順序そのもの（C1 に加え、B の前に A′ を `/a` に作る）で B の turn と run の event が記録されて終わること（rev5 で RED）。受け持ちが空の間に古い A が受け持っても、B の hook で取り返し、A の古い event と破棄は B の turn を終えないこと（C2 を新しい契約に合わせた。rev5 で RED）。RR2 の分岐（印の後の instance が、自分を行き先とする移動で他の location の受け持ちを外す。rev5 で RED）。D8.14 の順序 1 に、古い hook の直後の A の古い `execution.succeeded` が B の turn を終えないことを足した（hook が受け持ちを奪わないことを固定する。それまでは B の `context` の hook がすぐ取り返すので、奪っても検出できなかった）                       |

あわせて直したところ：§0、D1 の表（今の location の行）、D5（今の location も解放で残し、削除で消す。上限 2000 件）、D7（`ctx.location` が無い context）、§5、§6、§7 の 3。

ユーザーに持っていく問い（「theirs」）は無い。

## 11. v0.7.0 への rebase（`0.7.0-mageyuki.1`）

fork を upstream `v0.7.0` の上に載せ直した。§1〜§10 の規則（D3 の R1〜R4 と F、D4、D5）はそのまま使う。変わったのは D3 の前提の 1 つだけで、この節はその前提に代わる規則を決める。

### なぜ必要か

D3 は「`v2.ts` の callback が途中で待たないこと」を前提にしていた：受け持ちの判定と client への書き込みが同じ同期の区間にあるので、間に他の instance の処理や cleanup が割り込まない。upstream `v0.7.0` では、callback が OpenCode（host）を待つようになった。

| callback（upstream `v0.7.0` の `src/v2.ts`）                   | 書く前に待つもの                                                         | 書いた後に待つもの                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------- |
| hook `session.prompt`                                          | `ctx.session.get`（この instance でその session の最初の prompt のとき） | 親 context の保存（storage への書き込み）             |
| hook `session.context`                                         | 無い                                                                     | 無い                                                  |
| hook `tool.execute.before`                                     | `ctx.storage.get` を 2 回（generation の key、次に turn の key）         | 親 context の保存                                     |
| hook `tool.execute.after`                                      | `ctx.storage.get` を 2 回（同じ）                                        | 無い                                                  |
| event `session.step.started`                                   | `ctx.storage.get`（turn の key）                                         | 親 context の保存                                     |
| event `session.execution.failed`／`.succeeded`／`.interrupted` | 無い                                                                     | `forceFlush`（その後に書き込みは無い）                |
| event `session.deleted`                                        | 無い                                                                     | storage の `scan`／`remove`（その後に書き込みは無い） |
| ほかの run の event                                            | 無い                                                                     | 無い                                                  |

callback が待っている間に、次のことが起こり得る。

- 自分の instance の破棄が始まる。
- 他の instance がその session を受け持つ（R2 の hook、`session.moved` で受け持ちが外れた後の R3 の event、F の `session.moved`）、解放する、または削除する（R4）。
- 自分の instance が受け持ちを失い、新しい prompt で受け持ち直す。「今だれが受け持っているか」は待つ前と同じ instance だが、受け持ちは別のものになっている。
- 保存の書き込みが、削除がその session の key を調べ終えた後に届く。

何もしなければ、破棄や削除の後に turn や tool が作られて誰も終えない、他の instance の session に書き込む、削除した session の key が storage に残る、古い event が新しい turn に自分の step を結び付ける、といったことが起きる。

### 用語

- **書き込みの区間：** callback の、最後の待ちの後から書き終えるまでの同期の区間（待ちが無ければ callback の全体）。共有 client、instance の中の map（`userMessageIDs`、`generationDetails`、`resolvedSessionParents`）への書き込みと、storage への書き込みの開始がここに入る。最初の文と最後の文の間に、他の処理は入らない。
- **削除の印：** 受け持ちの表（`SessionHoldTable`）は、`deleted` で削除された session の ID を覚える（新しい順に 2000 件まで）。`gone(sessionID)` で読む。session の ID は使い回されないので、印の付いた session が再び有効になることは無い。
- **grant（1 回の受け持ち）：** 表が受け持ちとして持つ値は、instance そのものではなく grant（`{ holder }`）にした。新しい grant を作るのは、表が**今の受け持ちと違う instance に、または誰も受け持っていない session を**渡すときだけ（R2 の hook、R3 の event、F の自分の location への移動）。今の受け持ちが同じ session をもう一度取るとき（自分の hook、自分の location への移動）は、grant は同じ object のまま。grant は、受け持ちが終わると無くなる：他の instance への移動（新しい grant に置き換わる）、解放、削除、行き先が違う移動、全体の reset。破棄の開始（`close()`）は grant に触れない。したがって、2 つの grant が同じ object であることは、その間ずっと同じ instance が途切れずに受け持っていたことと同じ。番号は持たず、object が同じかどうかで見分ける。

### 規則

- **L1（読むだけの処理は書かない）：** `ctx.session.get` と `ctx.storage.get` は値を返すだけにする。upstream の `restoreTraceContext`（読んで、そのまま client に書く）を、読む `readTraceContext`（storage を読んで decode する。失敗したら警告を出して何も返さない）と、書く `applyTraceContext`（`langfuse.restoreTraceContext` を呼ぶ）に分けた。書くのは、呼び出し側の書き込みの区間で、下の確認の後。
- **L2（hook。R1、R2、R4）：** hook が書いてよいのは、自分の instance が破棄されておらず、その session に削除の印が無い間だけ（`hookMayWrite`）。入口で確かめ（満たさなければ host を読む前に戻る）、書き込みの区間でもう一度 `admitHook` で確かめる。`admitHook` は、確認が通ったその区間の中で、R2 によって受け持ちを取る（`holds.hook`）。だから hook は、誰が受け持っていても書き（R2）、自分の instance の破棄が始まった後（R1）と session の削除の後（R4）には書かず、書いた後にはその session に受け持ちがある。`0.5.2-mageyuki.4` の「書いてから `holds.hook`」を 1 つの同期の区間で行っていたのと同じ結果になる。入口では受け持ちを取らない。prompt の hook が自分で調べた親（`rememberSessionParent`、`resolvedSessionParents.add`）も、書き込みの区間でだけ書く。
- **L3（event。R3）：** run の event は、読んだ時に 1 回だけ、今までの関門（`instance.disposed`、`RUN_EVENTS`、`holds.event`）で受け付ける。`holds.event` は今までどおり真偽を返し、誰も受け持っていない session を取ることがある。印の付いた session は断る。待つ event（`session.step.started`）は、関門と同じ同期の区間（最初の `await` の前）で `holds.grant(sessionID)` を読む。これが、その event を受け付けた受け持ちの grant。待った後の書き込みの区間は、`holds.current(sessionID, grant)`（その session の受け持ちが、今も同じ grant であること）を満たすときだけ進む。他の instance への移動、解放、削除、行き先が違う移動の後と、自分の instance が受け持ちを失って取り直した後（新しい grant）には満たさない。自分の instance の hook が同じ session を取り直しただけのとき（同じ grant）と、自分の instance の破棄が始まっただけのとき（`close()` は grant を残す）には満たす。この確認は受け持ちを取らない。
- **L4（session の事実。F、R4）：** `session.created` は、その session に印が無ければ親への link を記録する。`session.moved` は、印の付いた session では何もしない（表の中で断る）。`session.deleted` は、まず印を付け（同期的に。表は共有なので、すべての instance に見える）、次に片付け、この instance の `resolvedSessionParents` からも消し、保存した key を消す（upstream の scan）。3 つとも、破棄の印の後も loop が終わるまで処理する（D3 の rev5 の (a)）。
- **L5（storage）：** storage への書き込みは、書き込みの区間の中で、その区間の確認の後にだけ始める。書き込みが届いた時にその session に削除の印があれば、書いた側が、今書いた key を消す（書き込みが届く前に、削除の scan が済んでいることがある。host は `set` と `scan` の順序を約束していない）。自分の instance の破棄の後に届いた書き込みは残す（保存した親 context は、instance が作り直された後のためにある）。
- **L6（破棄。D4 のまま）：** 順序は、`instance.disposed` を立てる、`holds.close()`、`abort.abort()`、hook の登録の解除、event の loop の終了を待つ、`holds.release()`、`forceFlush`。hook の終了は待たない（hook は、破棄されている host を待っていることがある）。待っていた hook は L2 で止まる。すでに受け付けた event は最後まで進む：`close()` は grant を残すので解放まで `current` を満たし、その event が書いたものは解放が終える（下の D7c）。
- **L7（受け持ちの表が無いとき）：** 共有 client が別の build のもので表が無い（または `gone`／`grant`／`current` を持たない古い表の）ときは、`hookMayWrite` は「破棄されていない」だけを見て、`stillAdmitted` は常に満たし（grant は読まない）、削除の印は無く、保存の後の確認もしない。`0.5.2-mageyuki.4` の表が無いとき（D7）と同じ縮退で、削除の扱いは upstream `v0.7.0` と同じ。

### それぞれの callback が確かめること（`src/v2.ts`）

| callback                              | 入口の確認                                              | 待つもの（読むだけ）                                          | 書き込みの区間の確認                                 | 書き込みの区間で書くもの                                                                                                            | 受け持ちの変化        |
| ------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `session.prompt`                      | `hookMayWrite`                                          | `ctx.session.get`（この instance が親をまだ調べていないとき） | `admitHook`                                          | 親（調べたとき）、`userMessageIDs`、`traceUserPrompt`、turn の親 context の保存の開始                                               | `admitHook` の中で R2 |
| `session.context`                     | 無い                                                    | 無い                                                          | `admitHook`                                          | `setGenerationInputSnapshot`                                                                                                        | R2                    |
| `tool.execute.before`                 | `hookMayWrite`                                          | `readTraceContext`（generation、次に turn）                   | `admitHook`                                          | 2 つの context の適用、`generationDetails` の tool-call、`rememberToolCall`、`traceToolStart`、generation の親 context の保存の開始 | R2                    |
| `tool.execute.after`                  | `hookMayWrite`                                          | 同じ 2 つの読み込み                                           | `admitHook`                                          | 2 つの context の適用、`traceToolError` か `traceToolEnd`                                                                           | R2                    |
| `session.step.started`                | 関門（R3）。同じ区間で `grant = holds.grant(sessionID)` | `readTraceContext`（turn）                                    | `stillAdmitted(sessionID, grant)`（`holds.current`） | turn の適用、`generationDetails.set`、`startActiveGenerationStep`、generation の親 context の保存の開始                             | 関門の後は無い        |
| ほかの run の event                   | 関門（R3）                                              | 書く前には無い                                                | 無い                                                 | upstream の書き込み。その後に `forceFlush`                                                                                          | 関門で R3             |
| `session.created`                     | 印が無いこと                                            | 無い                                                          | 無い                                                 | 親                                                                                                                                  | 無い                  |
| `session.moved`                       | 表が、印の付いた session を断る                         | 無い                                                          | 無い                                                 | 今の location、受け持ちの移動（F）                                                                                                  | F                     |
| `session.deleted`                     | 無い                                                    | 書く前には無い                                                | 無い                                                 | 印、片付け、その後に key の scan／remove                                                                                            | 受け持ちを消す        |
| 親 context の保存（`set` が届いた後） | 無い                                                    | `ctx.storage.set`                                             | `gone`                                               | 印があれば `ctx.storage.remove(key)`                                                                                                | 無い                  |

upstream `v0.7.0` が足した run の event（`session.tool.input.started`、`session.tool.called`）は、R3 の event の一覧（`RUN_EVENTS`）に入れた。入れなければ、関門がこの 2 つを捨て、generation の出力から tool の呼び出しが消える。`ctx.location` は 1 回だけ読み、property が無いときと、読むと例外になるときは「location が分からない」として扱う（D3 の「`ctx.location` が無い instance」と同じ扱い）。

### 補助の決定（rebase の計画での名前は D7a〜D7f。本書の D7「互換性」とは別のもの）

- **D7a（削除は印で覚える。世代番号や ticket にしない）：** session の ID は削除の後に使い回されないので、「削除されたことがあるか」だけで足りる。これは、削除の**後に始まった** callback も止める（`0.5.2-mageyuki.4` は、そういう遅れた callback を、誰も終えない状態として書いていた）。R4 が強くなるだけで、生きている session の出力は変わらない。世代番号にすると、すべての callback が ticket を持ち回り、そのうえ session ごとの記録も要る。印は 2000 件まで（今の location や親への link と同じ上限）で、古いものから捨てる。全体の reset（`clear()`）は印を残す：reset は削除された session を戻さない。
- **D7b（event は、受け付けた受け持ちの grant を確かめる。取り直さない）：** D3 の原則（B1）は「event で session を変えてよいのは受け持つ instance だけ」。待った後に R3 をやり直すと、解放や `session.moved` で受け持ちが外れた session を、古い event が取り返してしまう。受け持つ instance が同じかどうかだけを比べるのも足りない：event が待っている間に、自分の instance が受け持ちを失い、新しい prompt で取り直すと（A → B → B が解放 → A）、古い event が確認を通り、自分の古い step を新しい turn に結び付け、新しい turn の入力の snapshot を使ってしまう。途切れない受け持ち 1 回ごとに grant を 1 つにすれば、2 つの受け持ちを見分けられる。比べた案：session ごとの番号（意味は同じだが、番号と、それを置く場所が要る）。`event()` の戻り値を grant に変える（古い build の `v2.ts` は `event(...) === false` で比べるので、すべてを受け付けてしまう）。grant なら `event()` は変わらない。
- **D7c（受け付けた event は、自分の instance の破棄をまたいで最後まで進む）：** `0.5.2-mageyuki.4` は、印の前に読んだ event を最後まで処理し、解放がその observation を終えていた（D4）。同じにすれば step を失わない。cleanup はもともと loop の終了を待つ。捨てる案でも状態は残らないが、その step の generation を失う。
- **D7d（`restoreTraceContext` を、読む処理と書く処理に分ける）：** 関数の中に「生きているか」の確認を置く案では、関数の中の書き込みと、呼び出し側の確認の間に隙間が残る（関数が戻ってから呼び出し側が続くまでに、他の処理が入り得る）。そのうえ、読み込み 1 回ごとに確認が 2 つ要る。分ければ、その区間の書き込みすべてを 1 つの確認で守れる。
- **D7e（削除の後に届いた保存は、その key を消す）：** 書く前に確かめるだけでは、削除の scan の間に書き込みが進んでいる場合を閉じられない。書いた後に確かめれば、host がどの順序で処理しても key は残らない。
- **D7f（hook は、入口ではなく書き込みの区間で受け持ちを取る）：** 入口で取った受け持ちは、hook が待っている間に、他の instance に移り、さらに解放されることがある。そうなると hook は、誰も受け持たない（誰も終えない）turn を書く。書き込みの区間で取れば、「hook が書いた後、その session には受け持ちがある」が保たれる。

### 既存の決定との違い

- D3 の「`v2.ts` の callback が途中で待たないこと」は成り立たなくなり、L1〜L7 に置き換えた。R1〜R4 と F の内容は変えていない。
- hook が受け持ちを取るのは、hook の全体が終わった後ではなく、待ちの後の書き込みの区間（D7f）。待たない hook では結果は同じ。
- session が削除された後に始まった hook と event は何もしない（D7a）。
- D7 の表の形の確認に `gone`、`grant`、`current` を足した。marker（`langfuse.opencode.sessionHolds.v1`）と `event()` の真偽の戻り値は変えていない。
- D5 の「session について client が持つものをすべて忘れる」を、upstream `v0.7.0` が足した状態にも広げた：generation ごとの親の記録（`assistantParents`）は session で消し、storage から戻した generation の context は、その message の key を session の索引に入れる。

### 受け入れる限界

- 削除の印は 2000 件まで。ある callback が待っている間に、それより後の session が 2000 件削除されると、その callback は自分の session の印を見られず、`0.5.2-mageyuki.4` と同じように書く（process が終わるまで残る状態になる）。上限そのもの以外は、テストで固定していない。
- 受け持ちの表が無いとき（L7）は、削除との競合は upstream `v0.7.0` と同じに振る舞う。

### テスト

`test/integration/v2-prompt-versions.test.ts` の `describe("OpenCode 2 callbacks that wait")` が、callback を待ちの中で止め、その間に受け持ちを変えてから進める。host の `ctx.session.get` と、storage の読み書きの前の一歩を、テストが差し替える。

| 守る規則                          | テスト                                                                                                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L2（破棄、削除）                  | "does nothing for a hook whose parent lookup resolves after the disposal started"、"… after the session was deleted"、"does nothing for a tool hook whose stored parent arrives after the disposal started"、"… after the session was deleted" |
| L2、D7f（書き込みの区間で取る）   | "a hook that resumes after the holder's release takes the session"                                                                                                                                                                             |
| L3、D7b（確かめる。取り直さない） | "drops the rest of an event that was waiting on storage when another instance …"（hook で取った、取って解放した、削除した、の 3 つ）                                                                                                           |
| L3、D7b（失って取り直した）       | "drops an event whose instance lost the session and took it back while the event waited"                                                                                                                                                       |
| L3（同じ受け持ちは続く）          | "finishes an event while its own instance's hooks run during the wait"                                                                                                                                                                         |
| L6、D7c                           | "finishes an event that was waiting on storage when the disposal started"                                                                                                                                                                      |
| L5、D7e                           | "removes a parent context whose write lands after the session was deleted"                                                                                                                                                                     |

`test/integration/session-holds.test.ts` が表そのものを固定する：grant が続く・終わる条件（"a grant stays current only while the same hold lasts"）、削除の印（"a deleted session is gone for every instance and takes no hold, event or location"）、印の上限（"keeps at most 2000 parent links, locations and deletion marks, dropping the oldest"）、upstream `v0.7.0` が足した状態も含めた片付け（"a release forgets its sessions but keeps their history, parent link and location"）。upstream のテスト "restores durable parents for in-flight tools, later tools, and generation continuations after replacement" は、2 つの instance、作り直し、削除を通して L1〜L5 を動かし、最後に storage に key が残らないことを確かめる。
