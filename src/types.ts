import type { z } from "zod";

/** アプリごとに決まる型。どれも DO の保存と RPC を通るので、JSON にできる値に限る */
export type Shape = {
  kind: string;
  /** 回に付く値（誰の回かなど）。再開で戻る */
  context: object;
  /** 道具が書き換える控え（読める残り・検索の回数・出典など）。再開で戻る */
  notes: object;
  gateSpec: object;
  gateState: object;
  /** アプリ固有の戻り値 */
  extra: object;
};

export type Thinking = "low" | "medium" | "high";

/** 上のモデルで1回だけやり直すときに替えるもの。書かないものは最初の回のまま */
export type RetryProfile = {
  model: string;
  instructions?: string;
  thinkingLevel?: Thinking;
  maxTokens?: number;
};

export type Image = { data: string; mimeType: string };

export type AskInput<S extends Shape> = {
  conversationId: string;
  /** 同じ番号の2回目は、回を増やさず1回目に合流する */
  requestId: string;
  kind: S["kind"];
  context: S["context"];
  text: string;
  /** 問いに付ける画像（base64）。1回の問いは全部で約 1.5MB まで。turn と history には残らない */
  images?: Image[];
  /** 毎回変わる前置き。本文の前に付く。会話に固定する指示書には入れない */
  preface?: string;
  /** 会話の中で変わらない指示書と道具。変わると新しい pi の会話を始める */
  instructions: string;
  toolNames: string[];
  notes: S["notes"];
  model?: string;
  /** 無ければ medium */
  thinkingLevel?: Thinking;
  /** 登録した値（ModelOptions.customCaps）だけ。無ければモデルごとの既定 */
  maxTokens?: number;
  gate?: S["gateSpec"];
  /** App.outputs の名前。答えをその形の JSON で書かせ、読んだ値を result.output で返す */
  output?: string;
  retry?: RetryProfile;
  /** 1回きりの文。会話の対応もやり取りの控えも残さない */
  once?: boolean;
  /** 新しい pi の会話を始める回にだけ、前置きの前に付ける。関数は DO の中から呼ぶときだけ渡せる */
  history?: string | (() => Promise<string | undefined>);
  runId?: string;
  now?: number;
};

export type UsageTotals = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 応答を見て確定した額 */
  costUsd: number;
  /** 応答を見ないまま終わった要求の、見込みの額 */
  reservedUsd: number;
  /** 最後に応答したモデル */
  model: string | null;
  turns: number;
};

/** 道具の中で別に呼んだモデルの分 */
export type UsageNumbers = {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};

export type TraceCall = { name: string; input: unknown; result: string };

/** 投げた・時間切れになった道具 */
export type ToolFailure = { name: string; reason: string };

export type AskResult<S extends Shape> = {
  status: "ok" | "error" | "capped";
  answer: string | null;
  error: string | null;
  runId: string;
  /** 新しい pi の会話で始めた */
  renewed: boolean;
  usage: UsageTotals;
  calls: TraceCall[];
  /** 道具が断った回数 */
  refused: number;
  /** calls には入らない。前の版で締めた回の控えには無い */
  failures?: ToolFailure[];
  /** 上のモデルでやり直した回はそのモデル */
  retriedWith?: string;
  /** 途中で止めて締めた理由。終わりまで走った回と、前の版で締めた回には無い */
  stopReason?: StopReason;
  /** output を頼み、ok で締まった回の値。形は確かめてある */
  output?: unknown;
  extra: S["extra"] | null;
};

/** 残してある問いと答え。keepTurns が false なら無い */
export type Turn = {
  /** 会話の中の通し番号。続きを読むときに before へ渡す */
  seq: number;
  role: "user" | "assistant";
  text: string;
  at: number;
  flags: string[];
  requestId: string | null;
};

export type RunFilter = {
  conversationId?: string;
  kind?: string;
  /** これ以降に始めた回 */
  since?: number;
  /** これ以降に締めた回。渡すと、始めた順でなく締めた順で返す */
  finishedSince?: number;
  /** 無ければ50、多くて200 */
  limit?: number;
};

/** 残してある回。道具が頼んだ回には parentRunId がある */
export type RunView<S extends Shape> = {
  requestId: string;
  runId: string;
  conversationId: string;
  kind: S["kind"];
  startedAt: number;
  finishedAt: number | null;
  parentRunId?: string;
} & (
  | { state: "running" | "expired" }
  | { state: "done"; result: AskResult<S> }
);

/** 1か月に使った分。会話を消しても残る */
export type UsageReport = {
  /** 日本時間の YYYYMM */
  month: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 見込みも含めた額 */
  usd: number;
  /** usd のうち、応答を見ていないので見込みで足してある額 */
  reservedUsd: number;
  /** 使った回。道具が頼んだ回は、頼んだ側の1回に数える */
  runs: number;
  /** 上のモデルでやり直した回 */
  retried: number;
  byKind: Record<string, number>;
  byModel: Record<string, number>;
  /** 日本時間の YYYY-MM-DD */
  byDay: Record<string, number>;
};

/** 呼ぶ側が持つ口。RuntimeCore も Durable Object の stub もこの形 */
export type Asker<S extends Shape> = { ask(input: AskInput<S>): Promise<AskResult<S>> };

/** result が無い running は、この実体が持っていない回（落ちる前に始まり、まだ取り直していない） */
export type Started<S extends Shape> =
  | { state: "conflict" }
  | { state: "done"; result: AskResult<S> }
  /** 締めたあと、答えを残す時間が過ぎた */
  | { state: "expired"; runId: string }
  | { state: "running"; runId: string; result: Promise<AskResult<S>> | undefined }
  | { state: "new"; result: Promise<AskResult<S>> };

/** 番号だけで引いた結果。expired は、締めたあと答えを残す時間が過ぎた */
export type Looked<S extends Shape> =
  | { state: "unknown" }
  | { state: "running" | "expired"; runId: string }
  | { state: "done"; result: AskResult<S> };

/** 回の途中。道具の名前だけで、入力と結果は出さない */
export type Progress = {
  state: "running" | "done";
  /** いまの試行で終わった道具 */
  calls: string[];
  /** 動いている道具 */
  doing: string[];
  /** 承認を待っている道具。無ければ欄ごと無い。入力は RuntimeHost.approvals で引く */
  approvals?: Omit<Approval, "input">[];
};

/** watch が流す1行。text は続きの分だけ */
export type WatchEvent =
  | { type: "text"; text: string }
  /** ここまでの文は捨てる。道具のあと・書き直し・送り直し・やり直しで、新しい応答が始まった */
  | { type: "reset" }
  | { type: "tool"; name: string; state: "start" | "end" }
  | { type: "approval"; approval: Approval }
  /** 締めた。答えは result か ask で受け取る */
  | { type: "done" };

/** 1回の聞き取り。道具・検査・上限の判定に渡る */
export type Run<S extends Shape> = {
  readonly requestId: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly kind: S["kind"];
  readonly context: S["context"];
  readonly attempt: number;
  /** 回を始めた時刻 */
  readonly now: number;
  readonly notes: S["notes"];
  /** この試行で終わった道具。再開でも戻る */
  readonly calls: readonly TraceCall[];
};

export type ToolScope<S extends Shape> = Run<S> & {
  readonly callId: string;
  /** 時間切れか、回が降ろされたときに切れる。外を呼ぶ fetch などに渡す */
  readonly signal: AbortSignal;
  /** 書いた。この回はもう上のモデルでやり直さない */
  markWrote(): void;
  /** 道具の中で使った分を、この回に足す。往復に数えず、最後のモデルも替えない。回が締まったあとに足した分は、月の合計にだけ入り、結果と通知には入らない */
  addUsage(usage: UsageNumbers): Promise<void>;
  /**
   * 別の会話を1つ走らせ、締まるまで待つ。使った分と、書いたことは、この回のものになる。
   * replay: true の道具からだけ呼べる。途中で落ちると道具が走り直し、同じ順（か key）の呼び出しが前の続きに合流する。
   * 中の回からさらに頼むことと、中で承認を待つことはできない
   */
  delegate(task: Delegated<S>): Promise<AskResult<S>>;
};

/** 道具から頼む回。誰の回かは、頼んだ側と同じになる */
export type Delegated<S extends Shape> = Pick<
  AskInput<S>,
  | "kind"
  | "text"
  | "images"
  | "preface"
  | "instructions"
  | "toolNames"
  | "notes"
  | "model"
  | "thinkingLevel"
  | "maxTokens"
  | "gate"
  | "output"
> & {
  /** 1つの道具から並べて頼むときの名前。無ければ呼んだ順の番号 */
  key?: string;
};

export type ToolContent =
  | { type: "text"; text: string }
  | ({ type: "image" } & Image);

export type AgentTool<S extends Shape> = {
  description: string;
  inputSchema: z.ZodType;
  /** 読むだけの道具。落ちたあとに走り直してよい */
  replay: boolean;
  executionMode?: "sequential";
  /** これを過ぎたら待つのをやめ、失敗としてモデルに返す。無ければ5分。replay: false の道具なら、書いたものとして扱う */
  timeoutMs?: number;
  /** 入力の検証・段・枠の判定もこの中でする。断りは ToolRefusal を投げるか、{"refused": 理由} の文字列で返す */
  run(input: unknown, scope: ToolScope<S>): Promise<string | ToolContent[]>;
};

/** フックに渡る、道具の1回の呼び出し */
export type ToolUse = { readonly name: string; readonly input: unknown; readonly replay: boolean };

/** beforeTool が返すもの。文字列は断る理由 */
export type ToolDecision =
  | string
  | undefined
  | {
      /** この入力に書き換えて走らせる。モデルの会話には元の入力が残る */
      input?: unknown;
      /** 走らせる前に人の承認を待つ。文は approvals で見せる理由。replay: false の道具だけ */
      approval?: string;
    };

/** 承認を待っている道具 */
export type Approval = {
  requestId: string;
  runId: string;
  callId: string;
  name: string;
  /** unknown にすると、RPC で呼んだ側の戻り値が never になる */
  input: object;
  reason: string;
  askedAt: number;
  /** これを過ぎたら、断ったことにする */
  expiresAt: number;
};

export type ToolOutcome =
  | { kind: "ok" | "refused"; output: string | ToolContent[]; ms: number }
  /** 投げた・時間切れになった */
  | { kind: "failed"; reason: string; ms: number };

export type Limits = {
  maxTurns: number;
  /** この回の上限（ドル）。null は無し */
  capUsd: number | null;
  /** 始めてからこれを過ぎたら、次の要求を出さない。null は無し */
  deadlineMs: number | null;
};

export type Block = { status: "capped" | "error"; message: string };

export type Spend<S extends Shape> = {
  /** 呼ばせない理由。run があるのは回の始めだけで、要求ごとの判定では無い。口が無ければ判定しない */
  block?(run?: Run<S>): Promise<Block | null>;
  roomForRetry(run: Run<S>, usage: UsageTotals): Promise<boolean>;
};

/** user は stop で止めた回。上のモデルでやり直さない */
export type StopReason = "turns" | "cap" | "late" | "spend" | "user";

export type Answer = { text: string; stopReason: string };

/** pi の回がどう終わったか */
export type End =
  | { kind: "answer"; answer: Answer }
  | { kind: "stopped"; reason: StopReason; message: string | null }
  | {
      kind: "failed";
      status: string;
      reason: string | null;
      detail: string | null;
      /** 直近の応答の失敗の文。断りもここに来る。再開した回には無い */
      modelError: string | null;
    };

export type Verdict<S extends Shape> = {
  status: "ok" | "error";
  answer: string | null;
  error: string | null;
  /** 上のモデルでやり直したい理由。ログに残る。やり直さない終わりなら null */
  retry: string | null;
  /** 差し替えたなど、次の問いに続けない会話 */
  discard: boolean;
  /** turn に答えと一緒に残す印 */
  flags?: string[];
  extra: S["extra"];
};

/** late と unstarted は、準備の途中でやめた分も含む（時間切れ、止められた、history が投げたなど） */
export type RetryBlock = "off" | "wrote" | "late" | "cap" | "resumed" | "unstarted";

/** どこまでやって締めるか */
export type Closing<S extends Shape> = {
  retried: boolean;
  /** やり直したかったが、やり直さなかった理由 */
  blocked: RetryBlock | null;
  /** やり直す前の判定。やり直しの途中で落ちた回には無い */
  first: Verdict<S> | null;
  recovered: boolean;
};

export type GateRun<S extends Shape> = Run<S> & {
  /** 書き直しの要求をもう1回出してよいか（往復・額・時間の上限） */
  mayContinue(): Promise<boolean>;
};

/** 最終の答えの検査。状態は state() の JSON だけに持つ */
export interface Gate<S extends Shape> {
  /** 答えが出るたびに呼ばれる。文を返すと、続きを書かせる */
  review(answer: Answer): Promise<string | undefined>;
  /** 締めるとき、成功でも失敗でも1回呼ばれる。再開では review なしで呼ばれることがある */
  verdict(end: End): Promise<Verdict<S>>;
  /** やり直さないと決まったあとの最後の手直し */
  conclude?(verdict: Verdict<S>, closing: Closing<S>): Promise<Verdict<S>>;
  state(): S["gateState"];
}

export type Settled<S extends Shape> = {
  runId: string;
  kind: S["kind"];
  context: S["context"];
  status: AskResult<S>["status"];
  error: string | null;
  usage: UsageTotals;
  startedAt: number;
  retriedWith?: string;
  stopReason?: StopReason;
};

export type ModelOptions = {
  apiKey: string;
  defaultModel: string;
  /** モデルごとの出力の上限の既定 */
  outputCaps: Record<string, number>;
  /** AskInput.maxTokens に渡してよい値 */
  customCaps: number[];
  /** モデルへの要求をすべてこれで送る。サービスバインディングは `(i, init) => env.X.fetch(i, init)` の形で渡す。無ければグローバルの fetch */
  fetch?: typeof fetch;
  /** false なら続きの差分だけを送る方式（thread）を使わず、毎回全文を送る。thread を断る中継先に使う。無ければ pi の既定 */
  messageThreads?: boolean;
  /** 応答がこれだけ黙ったら切り、送り直す。無ければ5分 */
  idleTimeoutMs?: number;
};

/** アプリが渡すもの */
export type App<S extends Shape> = {
  models: ModelOptions;
  tools: Record<string, AgentTool<S>>;
  /**
   * 道具ごとに、走らせる前に呼ばれる。理由を返すか ToolRefusal を投げると、走らせずに断る。ほかの例外でも走らせず、道具の失敗にする。
   * 承認されたあとに、承認された入力でもう一度呼ばれる。そのときの input と approval は使わず、断りだけを見る
   */
  beforeTool?(use: ToolUse, scope: ToolScope<S>): Promise<ToolDecision>;
  /** 承認を待つ長さ。無ければ24時間 */
  approvalTtlMs?: number;
  /**
   * 終わった・断った・失敗した道具ごとに呼ばれる。返した値がモデルに渡り、calls に残る（失敗なら、モデルに見せる文だけが替わる）。
   * 投げたときは元の結果をそのまま渡すので、通してよいかの判定には使わない。
   * 途中で落ちると、開き直してからもう一度呼ばれる。
   * 開き直した・走らせなかった書く道具では、ms は 0
   */
  afterTool?(
    use: ToolUse,
    outcome: ToolOutcome,
    scope: ToolScope<S>,
  ): Promise<string | ToolContent[] | undefined>;
  limits(kind: S["kind"]): Limits;
  /** AskInput.output で選ぶ答えの形。走っている回がある間に消すと、その回は失敗で締まる */
  outputs?: Record<string, z.ZodType>;
  gate(spec: S["gateSpec"] | null, run: GateRun<S>, state: S["gateState"] | null): Gate<S>;
  spend: Spend<S>;
  /** 締めた回ごとに、少なくとも1回届く。runId で何度来ても同じ結果になるように書く */
  onSettled?(settled: Settled<S>): Promise<void>;
  /** agent.run_done のログに足す欄 */
  logFields?(result: AskResult<S>): Record<string, string | number | boolean>;
  /** 問いと答えを turn に残し、回の結果も残す。false なら結果は1時間で消す */
  keepTurns: boolean;
  /** 送る前に、かかりうる額を見込みの行で足しておく */
  reserve: boolean;
  /** 長くなった会話を、回の中で要約して縮める。使った分は回に足すが、見込みの行は作らない */
  compaction: boolean;
  /** 書いている途中の文を watch に流す。検査を通す前の文なので、無ければ流さない */
  drafts?: boolean;
};
