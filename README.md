# agent-runtime

Cloudflare の Durable Object の中で、言語モデルのエージェントを動かす小さなライブラリ。会話を保存し、途中で落ちた回を続きから締める。モデルとのやり取りと保存は [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) が受け持ち、その上の層だけを持つ。

作者の2つのアプリのためのもので、ほかの使い方の口は用意していない。言葉の意味は [docs/glossary.md](docs/glossary.md)、こうした理由は [docs/adr/0001-library-over-pi-durable.md](docs/adr/0001-library-over-pi-durable.md)。

## 受け持つもの

- 会話の対応と、月ごとの表（3か月で消す）
- 回の控えと再開。同じ番号（`requestId`）の聞き直しは、前の回に合流する
- 往復・額・時間での停止、上のモデルでの1回だけのやり直し
- 走っている回の途中経過（`progress`）と、使う人が止める操作（`stop`）
- 使用量の控えと、締めた回の通知（少なくとも1回届く）
- 書く前の承認待ち（`approvals`・`decide`）と、道具から別の会話に頼むこと（`delegate`）
- 会話を消すこと（`forget`）

道具の中身・指示書・検査の中身・上限の金額・権限はアプリが渡す。

## 入れる

```sh
npm install --ignore-scripts https://github.com/<owner>/agent-runtime/releases/download/v<版>/agent-runtime-<版>.tgz
```

版は Release の一覧で確かめる。`zod` と `@cloudflare/workers-types` は、使う側の版を使う。pi の4パッケージはこのライブラリが版を決めるので、アプリから直接入れない。

## 使う

Durable Object のクラスはアプリが持ち、`RuntimeHost` に渡す。

```ts
import { DurableObject } from "cloudflare:workers";
import type { App } from "agent-runtime";
import { RuntimeHost } from "agent-runtime/cloudflare";

const app = (env: Env): App<MyShape> => ({
  models: { apiKey: env.API_KEY, defaultModel: "…", outputCaps: {}, customCaps: [] },
  tools: {
    look: {
      description: "畝を見る",
      inputSchema: z.object({ id: z.string() }),
      replay: true, // 読むだけなので、落ちたあとに走り直してよい
      run: async (input, scope) => "…",
    },
  },
  limits: () => ({ maxTurns: 8, capUsd: 0.5, deadlineMs: null }),
  gate: (spec, run, state) => new MyGate(spec, run, state),
  spend: { roomForRetry: async () => true },
  keepTurns: false,
  reserve: false,
  compaction: true,
});

export class MyRuntime extends DurableObject<Env> {
  readonly #host = new RuntimeHost<MyShape>(this.ctx, { app: () => app(this.env) });
  ask(input: AskInput<MyShape>) { return this.#host.ask(input); }
  alarm() { return this.#host.alarm(); }
  destroy() { return this.#host.destroy(); }
}
```

`models` には、要るときだけ次の3つを足す。どれも会話の形に入らないので、足しても外しても会話は続く。

- `fetch`: モデルへの要求をすべてこれで送る。サービスバインディングを通すなら `fetch: (input, init) => env.PROXY.fetch(input, init)` と書く（`env.PROXY.fetch` をそのまま渡すと `this` が外れる）。宛先は `https://api.anthropic.com` のまま届く。省くとグローバルの `fetch`
- `messageThreads: false`: 続きの差分だけを送る方式（`thread`）を使わず、毎回全文を送る。`thread` を断る中継先で、断られて送り直す往復を省く。省くと使う
- `idleTimeoutMs`: 応答がこれだけ黙ったら切り、送り直す。省くと5分

どの道具にも共通の処理は、道具ごとに書かず `beforeTool` と `afterTool` に置く（[ADR 0002](docs/adr/0002-tool-hooks.md)）。

```ts
beforeTool: async ({ replay }, { notes }) =>
  replay && notes.left <= 0 ? "この回はもう読めません" : undefined,
afterTool: async ({ name }, outcome, { notes }) => {
  record(name, outcome.kind, outcome.ms);
  if (outcome.kind === "failed") return "道具が失敗しました"; // モデルに元の理由を見せない
  return outcome.kind === "ok" ? fit(outcome.output, notes) : undefined;
},
```

`beforeTool` は、断る理由のほかに `{ input, approval }` を返せる。`input` は書き換えた入力、`approval` は人に見せる理由で、書く道具（`replay: false`）を承認まで待たせる（[ADR 0003](docs/adr/0003-fill-the-gaps.md)）。

```ts
beforeTool: async ({ name }) => (name === "send" ? { approval: "メールを送ります" } : undefined),
approvalTtlMs: 3_600_000, // 省くと24時間。過ぎたら断ったことにする
```

`RuntimeHost` の口のうち、DO のクラスから渡して使うもの。

| 口 | 中身 |
|---|---|
| `ask`・`start` | 聞く。`start` は待たずに、始まったかを返す。画像は `images` に付ける |
| `result(requestId)` | 番号だけで結果を引く。回は始めない |
| `progress`・`watch` | 途中経過。`watch` は1行に1つの JSON（`WatchEvent`）を流す。文は `drafts: true` のときだけで、検査を通す前のもの |
| `stop(requestId)` | 途中で止める |
| `approvals`・`decide` | 承認を待っている道具の一覧と、承認・断り |
| `turns(conversationId)`・`runs(filter)`・`usage(month)` | 残してある問いと答え、回の一覧（種類・始めた時刻・締めた時刻で絞れる）、月に使った分。表を SQL で直接読まずに、これを使う |
| `forget(conversationId)` | 会話と本文を消す。走っている回は止め、終わるのを待つ |

答えを決まった形で受け取るときは、`outputs` に形を登録し、`ask` に名前を渡す。合わなければ2回まで書き直させ、それでも違えば失敗にする（`retry` があれば上のモデルでやり直す）。`gate` の検査は、形の合った答えにだけかかる。

```ts
outputs: { plan: z.object({ ids: z.array(z.string()) }) },
// …
const r = await host.ask({ …, output: "plan" });
r.output; // { ids: […] }。型は unknown なので、アプリで決める
```

道具から別の会話に頼むときは `scope.delegate` を使う。落ちたら道具が走り直して前の続きに合流するので、`replay: true` の道具にし、頼む順を毎回同じにするか `key` を付ける。中の回が長ければ `timeoutMs` を延ばす。

```ts
run: async (input, scope) => {
  const r = await scope.delegate({ kind: "research", text, instructions, toolNames: ["look"], notes });
  return r.answer ?? "分かりませんでした";
},
```

クラスは SQLite の Durable Object（`new_sqlite_classes`）にする。各欄の意味は `src/types.ts` の型に書いてある。守ること:

- `context`・`notes`・関門の `state()` は DO に保存されるので、JSON にできる値だけにする。関数や接続は持たせない
- 書く道具は `replay: false` にし、書いたら `scope.markWrote()` を呼ぶ。呼んだ回は、上のモデルでやり直さない
- 通してよいかの判定は `beforeTool` に置く。投げれば道具は走らない。`afterTool` は投げても結果がそのまま渡る
- 外を呼ぶ道具は `scope.signal` を `fetch` などに渡す。`timeoutMs`（省くと5分）を過ぎると失敗としてモデルに返るが、`signal` を見ない処理は裏で動き続ける。`replay: false` の道具が時間切れになった回は、書いたものとして扱う
- 検査・`history`・`spend` の口も、5分返らなければ失敗として扱う。`onSweep` は20秒で待つのをやめ、裏で続ける
- `onSettled` は同じ回で2度来ることがある。`runId` で何度来ても同じ結果になるように書く
- `beforeTool` と `afterTool` は、途中で落ちると同じ呼び出しで2度来ることがある。記録は `runId` と `callId` で重ならないように書く
- `result`・`progress`・`watch`・`stop`・`approvals`・`decide` は `requestId` だけで回を引き、`forget`・`turns` は `conversationId` だけで会話を引く。`runs` と `usage` は、その Durable Object の全部が対象になる。どれも誰のものかは見ない。番号に使う人のIDを入れるなどして、アプリが分ける
- 承認を待つ道具があると `ask` は決まるまで返らない。`start` で始めて `result` で受け取る。同じ会話の次の問いは、決まるまで列で待つ
- 止めた理由は `stopReason`（結果と通知の両方）で見分ける。`error` の文で比べない
- 別の Worker から stub で呼ぶとき、`ask`・`result`・`runs` の結果は `unknown` の欄（道具の入力など）を含むので、型が `never` になる。DO のクラスの中で、アプリの型に直してから返す
- `alarm` を渡し忘れると、落ちた回の再開も通知の送り直しも動かない

入口は3つ。

| 入口 | 中身 |
|---|---|
| `agent-runtime` | 型と中核（`RuntimeCore`）、Durable Object が落ち直したときの1回のやり直し（`runtimeAsker`） |
| `agent-runtime/cloudflare` | `RuntimeHost` と、保存を前の時点に戻す口（`takeBookmark`・`restoreBookmark`） |
| `agent-runtime/testing` | Node のテストと評価で使う保存と、会話の形の式（`shapeOf`）。Worker からは読まない |

## 直す

```sh
npm ci --ignore-scripts
npm run check   # 型・テスト・ビルド
npm pack        # 配る tgz
```

`shapeOf` の式、`rt_` などの表の名前と列、ログの名前は、動いているアプリの保存と監視が頼っている。列は既定値つきで足すだけにし、式と名前は変えない。pi の版を上げると保存の形も上がり、前の版では開けなくなる。`forget` は pi の表の行を直接消すので、上げるときは `tests/forget.test.ts` が通ることを確かめる。
