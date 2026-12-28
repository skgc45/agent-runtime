import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  DEFAULT_COMPACTION_POLICY,
  type Conversation,
  type ConversationId,
  Harness,
  ProviderDoc,
  SessionFailed,
  type SettledSubmissionRecord,
  type Storage,
  type Submission,
  type SubmissionId,
  type ToolRegistration,
  type Wake,
} from "@earendil-works/pi-durable";
import { byteLength, type ConvRow, MAX_STORED_BYTES, type RunLedger, type RunRow, TOO_LONG, UNHOOKED } from "./ledger.ts";
import { log, reasonOf } from "./log.ts";
import { Metering } from "./metering.ts";
import { KEY_READ_FAILED, providerFor, runtimeModels } from "./models.ts";
import { monthOf, monthPrefix, prefixOfMonth } from "./prefix.ts";
import { buildRegistry, haltIfIdle, untilAborted } from "./registry.ts";
import { answerOf, LiveRun, refusedCount, type Stop } from "./run.ts";
import type {
  App,
  AskInput,
  AskResult,
  Block,
  Closing,
  End,
  Progress,
  RetryBlock,
  Shape,
  Started,
  Verdict,
} from "./types.ts";
import { totalsOf } from "./usage.ts";
import { within } from "./within.ts";

export type CoreOptions<S extends Shape> = {
  app: App<S>;
  ledger: RunLedger;
  openStorage: (prefix: string) => Promise<Storage>;
  now?: () => number;
  /** 回が始まった・終わった。Durable Object はここでアラームを置き直す */
  onActivity?: () => Promise<void>;
  /** pi が次に起こしてほしい時が変わった（HarnessOptions.onWake） */
  onWake?: (wake: Wake) => void;
  /** 月が替わって開き直した */
  onRotate?: () => Promise<void>;
  /** 渡したあとの回を待てなくなった（保存の失敗で Harness が閉じたなど）。開き直せば続きから締まる */
  onBroken?: (cause: unknown) => void;
};

/** 検査そのものが壊れた回。アプリの conclude は呼ばない */
type Broken = {
  status: "error";
  answer: null;
  error: string;
  retry: null;
  discard: true;
  extra: null;
  flags?: undefined;
  broken: true;
};

/** 会話の形。明示された値だけから作る。式を変えると、使っているアプリの会話がすべて切れる */
export async function shapeOf(
  a: Pick<
    AskInput<Shape>,
    "instructions" | "toolNames" | "model" | "thinkingLevel" | "maxTokens"
  >,
  defaultModel: string,
): Promise<string> {
  const text = JSON.stringify([
    a.instructions,
    a.toolNames,
    a.model ?? defaultModel,
    ...(a.thinkingLevel || a.maxTokens ? [a.thinkingLevel, a.maxTokens] : []),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const THINKING = "medium" as const;
const MAX_RETRIES = 2;
const STALE_MS = 30 * 60_000;
const RETRY_ATTEMPT = 2;
// 裏の要約は回が締まったあとに終わり、使った分がアプリに届かない。始める大きさは変えずに、回の中で待つ
const COMPACTION = {
  reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens + DEFAULT_COMPACTION_POLICY.backgroundTokens,
  backgroundTokens: 0,
};
const NOTIFY_WAIT_MS = 60_000;
const HALT_KEEP_MS = 10 * 60_000;

export const INTERRUPTED = "途中で止まりました";
export const NOT_STARTED = "始められませんでした";
export const GATE_BROKEN = "答えを確かめられませんでした";
const SETTLE_TIMEOUT_MS = 30_000;

/** 上のモデルに送る前に、やり直しをやめた */
class RetryCut extends Error {
  readonly blocked: RetryBlock;

  constructor(blocked: RetryBlock) {
    super("retry cut");
    this.blocked = blocked;
  }
}

/** pi に渡したあとの失敗。続きは開き直して締める */
class AfterSubmit extends Error {
  constructor(cause: unknown) {
    super("after submit", { cause });
  }
}

type Resumable<S extends Shape> = {
  row: RunRow;
  run: LiveRun<S>;
  conv: Conversation;
  submission: Submission;
};

type Found =
  | { conv: Conversation; submission: Submission; settled: boolean }
  | "unsent"
  | undefined;

type Attempt<S extends Shape> = {
  run: LiveRun<S>;
  verdict: Verdict<S> | Broken;
  renewed: boolean;
  /** pi に渡さずに締める。会話の対応はまだ書き換えていない */
  unsent?: boolean;
};

export class RuntimeCore<S extends Shape> {
  #harness!: Harness;
  #prefix: string;
  #inflight = 0;
  #rotating: Promise<void> | undefined;
  #opened = false;
  #closed = false;
  #recovered: Resumable<S>[] = [];
  #abandoned: Conversation[] = [];
  readonly #o: CoreOptions<S>;
  readonly #lines = new Map<string, Promise<void>>();
  readonly #live = new Map<string, Promise<AskResult<S>>>();
  readonly #runs = new Map<number, LiveRun<S>>();
  /** 止めると言われた回と、その時刻。始まる前・列で待っている間・やり直しに移る間も覚えておく */
  readonly #halted = new Map<string, number>();
  readonly #metering: Metering<S>;
  readonly #models: ReturnType<typeof runtimeModels>;
  readonly #tools: Record<string, ToolRegistration>;
  readonly #registry: ReturnType<typeof buildRegistry>["registry"];

  private constructor(o: CoreOptions<S>) {
    this.#o = o;
    this.#prefix = monthPrefix(this.#now());
    this.#metering = new Metering<S>(o.ledger, {
      spend: o.app.spend,
      reserve: o.app.reserve,
      now: () => this.#now(),
    });
    this.#models = runtimeModels(
      o.app.models,
      () => this.#metering.allow(),
      async (session, signal, send) => {
        const live = [...this.#runs].find(([, r]) => r.session === session);
        if (!live) {
          const message = await send();
          await this.#metering.addSummary(undefined, message);
          return message;
        }
        const [id, run] = live;
        const over = await this.#metering.stopReason(run);
        run.stopped ??= over;
        if (run.stopped !== null && signal) {
          void this.#stopRun(id, run);
          return untilAborted(new Promise<never>(() => {}), signal);
        }
        run.asking = true;
        try {
          const message = await send();
          // 鍵の前で断られた。ほかの失敗は、要約が要ることになった元の失敗を残す
          if (KEY_READ_FAILED.test(message.errorMessage ?? "")) run.modelError = message.errorMessage ?? null;
          await this.#metering.addSummary(run, message);
          return message;
        } finally {
          run.asking = false;
          haltIfIdle(run, () => void this.#stopRun(id, run));
        }
      },
    );
    const built = buildRegistry<S>(o.app.tools, {
      hooks: o.app,
      runs: this.#runs,
      ledger: o.ledger,
      metering: this.#metering,
      stop: (id, run) => void this.#stopRun(id, run),
    });
    this.#registry = built.registry;
    this.#tools = built.tools;
  }

  static async open<S extends Shape>(o: CoreOptions<S>): Promise<RuntimeCore<S>> {
    const core = new RuntimeCore<S>(o);
    await core.#openHarness(await core.#prefixToOpen());
    await core.#recover();
    core.#opened = true;
    return core;
  }

  /** 月をまたいで落ちた回は、始めた月の表でしか続きを走らせられない。月の切り替えは次の回がする */
  async #prefixToOpen(): Promise<string> {
    const limit = this.#now() - STALE_MS;
    const rows = await this.#o.ledger.running();
    const row = rows.find((r) => r.pi_conv !== null && r.started_at >= limit);
    return row ? prefixOfMonth(row.month) : this.#prefix;
  }

  get prefix(): string {
    return this.#prefix;
  }

  get inflight(): number {
    return this.#inflight;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  async #openHarness(prefix: string): Promise<void> {
    const { onWake, app } = this.#o;
    this.#harness = await Harness.open(
      await this.#o.openStorage(prefix),
      {
        models: this.#models,
        registry: this.#registry,
        settings: {
          retry: { maxRetries: MAX_RETRIES },
          compaction: app.compaction ? COMPACTION : { enabled: false },
        },
        ...(onWake ? { onWake } : {}),
        onReport: (report) =>
          log("agent.pi_report", {
            kind: report.kind,
            ...("task" in report && report.task ? { task: report.task.kind } : {}),
            reason: reasonOf(report.error),
          }),
      },
      ctx,
    );
    this.#prefix = prefix;
  }

  resume(): void {
    // 閉じた Harness は動かせない。開き直したあとは、その回が自分で走らせる
    if (this.#rotating) return;
    for (const conv of this.#abandoned.splice(0)) this.#abort(conv);
    this.#harness.resume();
    for (const r of this.#recovered.splice(0)) this.#resumeRun(r);
  }

  /** 回の途中は pi に渡す前から実行中。開き直しの途中は閉じた Harness に聞けないので実行中として扱う */
  wake(): Wake {
    if (this.#rotating) return { active: true };
    const w = this.#harness.wake();
    return this.#inflight > 0 ? { ...w, active: true } : w;
  }

  /** 走っている回は締めずに手を離す。開き直せば続きから締まる */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#rotating?.catch(() => {});
    await this.#harness.close(ctx);
    await Promise.all(this.#lines.values());
  }

  async #rotate(now: number): Promise<void> {
    if (this.#rotating) return this.#rotating;
    const prefix = monthPrefix(now);
    if (prefix === this.#prefix || this.#inflight > 1) return;
    this.#rotating = this.#reopen(prefix).finally(() => {
      this.#rotating = undefined;
    });
    return this.#rotating;
  }

  async #reopen(prefix: string): Promise<void> {
    await this.#harness.close(ctx);
    if (this.#closed) throw new Error("閉じています");
    await this.#openHarness(prefix);
    await this.#o.onRotate?.();
  }

  async #conversation(
    a: AskInput<S>,
    now: number,
    attempt: number,
  ): Promise<{ conv: Conversation; fresh?: ConvRow }> {
    const { ledger, app } = this.#o;
    const { defaultModel, customCaps } = app.models;
    const again = attempt === RETRY_ATTEMPT;
    const row = a.once || again ? undefined : await ledger.conversation(a.conversationId);
    const shape = await shapeOf(a, defaultModel);
    if (row && row.prefix === this.#prefix && row.shape === shape) {
      const conv = await this.#harness.conversation(row.piId as ConversationId, ctx);
      if (conv) {
        await ledger.putConversation({ ...row, lastAt: now });
        return { conv };
      }
    }
    const conv = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: {
            provider: providerFor(a.maxTokens, customCaps),
            modelId: a.model ?? defaultModel,
          },
          tools: a.toolNames.flatMap((n) => (this.#tools[n] ? [this.#tools[n]] : [])),
          instructions: a.instructions,
          thinkingLevel: a.thinkingLevel ?? THINKING,
        },
      },
      ctx,
    );
    const { id: piId } = conv;
    return { conv, fresh: { id: a.conversationId, piId, prefix: this.#prefix, shape, lastAt: now } };
  }

  async ask(a: AskInput<S>): Promise<AskResult<S>> {
    const s = await this.start(a);
    switch (s.state) {
      case "conflict":
        throw new Error("同じ番号か会話が、別の問いに使われています");
      case "expired":
        throw new Error("この回の答えは、もう残していません");
      case "done":
        return s.result;
      default:
        if (!s.result) throw new Error(INTERRUPTED);
        return s.result;
    }
  }

  /** 始める。同じ requestId の2回目は、回を増やさず前の回を返す */
  async start(a: AskInput<S>): Promise<Started<S>> {
    if (this.#closed) throw new Error("閉じています");
    const runId = a.runId ?? crypto.randomUUID();
    const now = a.now ?? this.#now();
    const claim = await this.#o.ledger.claim({
      requestId: a.requestId,
      convKey: a.conversationId,
      kind: a.kind,
      runId,
      now,
      context: a.context,
      notes: a.notes,
      once: a.once === true,
    });
    if (claim.state === "conflict") return claim;
    if (claim.state === "exists") {
      const { row } = claim;
      if (row.status === "running") {
        return { state: "running", runId: row.run_id, result: this.#live.get(a.requestId) };
      }
      if (row.result_json === null) return { state: "expired", runId: row.run_id };
      return { state: "done", result: JSON.parse(row.result_json) as AskResult<S> };
    }
    const result = this.#enqueue(a.conversationId, a.requestId, () => this.#run(a, now, runId));
    return { state: "new", result };
  }

  async progress(requestId: string): Promise<Progress | null> {
    const row = await this.#o.ledger.run(requestId);
    if (!row) return null;
    const run = this.#liveOf(requestId)?.[1];
    return {
      state: row.status === "running" ? "running" : "done",
      calls: run?.calls.map((c) => c.name) ?? [],
      doing: run ? [...run.doing.values()] : [],
    };
  }

  /** 次の要求と道具を出さずに締める。いま待っている応答と道具は、使用量を残すため終わりまで受ける。もう締めた回なら false。まだ届いていない回は、届いたときに締める */
  async stop(requestId: string): Promise<boolean> {
    const { ledger } = this.#o;
    if ((await ledger.run(requestId)) && !(await ledger.halt(requestId))) return false;
    const now = this.#now();
    for (const [id, at] of this.#halted) {
      if (at < now - HALT_KEEP_MS && !this.#live.has(id)) this.#halted.delete(id);
    }
    this.#halted.set(requestId, now);
    const live = this.#liveOf(requestId);
    if (live && live[1].stopped === null) {
      const [id, run] = live;
      run.stopped = { reason: "user", message: null };
      await this.#stopRun(id, run);
    }
    return true;
  }

  #liveOf(requestId: string): [number, LiveRun<S>] | undefined {
    return [...this.#runs].find(([, run]) => run.requestId === requestId);
  }

  /** 同じ会話の回は1本の列にする。範囲の上書きと、会話の二重作成を防ぐ */
  #enqueue(
    conversationId: string,
    requestId: string,
    work: () => Promise<AskResult<S>>,
  ): Promise<AskResult<S>> {
    const prev = this.#lines.get(conversationId) ?? Promise.resolve();
    const result = prev.then(work);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#lines.set(conversationId, tail);
    this.#live.set(requestId, result);
    void tail.then(() => {
      if (this.#lines.get(conversationId) === tail) this.#lines.delete(conversationId);
      this.#live.delete(requestId);
      this.#halted.delete(requestId);
    });
    return result;
  }

  async #run(a: AskInput<S>, now: number, runId: string): Promise<AskResult<S>> {
    let submitted = false;
    this.#inflight++;
    try {
      if (this.#closed) throw new Error("閉じています");
      await this.#rotate(now);
      await this.#o.onActivity?.();
      const blocked = await within(this.#blockOf(this.#liveRun(a, now, runId, 1)));
      if (blocked) {
        return await this.#finish(a.requestId, {
          ...emptyResult<S>(runId),
          status: blocked.status,
          error: blocked.message,
        });
      }
      const first = await this.#attempt(a, this.#liveRun(a, now, runId, 1));
      if (!first) return await this.#closedResult(a.requestId, runId);
      submitted = true;
      const { retry } = a;
      const block = first.verdict.retry !== null ? await this.#retryBlock(a, first.run) : null;
      if (first.verdict.retry === null || block !== null || !retry) {
        return await this.#conclude(first, {
          retried: false,
          blocked: block,
          first: null,
          recovered: false,
        });
      }
      log("agent.retry", { runId, kind: a.kind, reason: reasonOf(first.verdict.retry) });
      const kept = a.once ? undefined : await this.#o.ledger.conversation(a.conversationId);
      await this.#o.ledger.markRetrying(a.requestId);
      const second = await this.#attempt(
        { ...a, ...retry },
        this.#liveRun(a, now, runId, RETRY_ATTEMPT),
      ).catch((cause: unknown) => {
        if (this.#closed || cause instanceof AfterSubmit || this.#sessionFailed(cause)) throw cause;
        if (cause instanceof RetryCut) return cause.blocked;
        log("agent.retry_failed", { runId, reason: reasonOf(cause) });
        return "unstarted" as const;
      });
      const cut = typeof second === "string" ? second : second && unasked(second.run);
      if (cut) {
        // 1回目の答えを返すなら、その会話を続けられるようにする
        if (kept && first.verdict.status === "ok") await this.#o.ledger.putConversation(kept);
        return await this.#conclude(first, {
          retried: false,
          blocked: cut,
          first: null,
          recovered: false,
        });
      }
      if (!second || typeof second === "string") return await this.#closedResult(a.requestId, runId);
      return await this.#conclude(
        second,
        { retried: true, blocked: null, first: first.verdict, recovered: false },
        retry.model,
      );
    } catch (cause) {
      const reason = cause instanceof AfterSubmit ? cause.cause : cause;
      if (this.#closed) throw reason;
      // SessionFailed のままでは、開き直すまでどの回も始められない
      if (submitted || cause instanceof AfterSubmit || this.#sessionFailed(cause)) {
        this.#o.onBroken?.(reason);
        throw reason;
      }
      log("agent.run_failed", { runId, reason: reasonOf(cause) });
      return await this.#finish(a.requestId, { ...emptyResult<S>(runId), error: NOT_STARTED });
    } finally {
      await this.#leave();
    }
  }

  /** 保存に失敗した当の呼び出しには元の例外が返り、SessionFailed になるのは次の呼び出しから */
  #sessionFailed(cause: unknown): boolean {
    if (cause instanceof SessionFailed) return true;
    try {
      this.#harness.wake();
      return false;
    } catch {
      return true;
    }
  }

  async #leave(): Promise<void> {
    this.#inflight--;
    if (!this.#closed) await this.#o.onActivity?.();
  }

  #liveRun(a: AskInput<S>, now: number, runId: string, attempt: number): LiveRun<S> {
    return new LiveRun<S>({
      requestId: a.requestId,
      runId,
      conversationId: a.conversationId,
      kind: a.kind,
      context: a.context,
      attempt,
      now,
      notes: structuredClone(a.notes),
      limits: this.#o.app.limits(a.kind),
      once: a.once === true,
    });
  }

  async #sessionOf(conv: Conversation): Promise<string | null> {
    if (!this.#o.app.compaction) return null;
    return conv.commit(async (tx) => (await tx.doc(ProviderDoc, conv.id)).sessionId, ctx);
  }

  /** 1回の試行。先に締められていた回（長く動かず止めた回）なら undefined */
  async #attempt(a: AskInput<S>, run: LiveRun<S>): Promise<Attempt<S> | undefined> {
    const { ledger, app } = this.#o;
    const { conv, fresh } = await this.#conversation(a, run.now, run.attempt);
    const history = fresh ? await within(historyOf(a)) : undefined;
    const cut = (): "late" | "user" | null =>
      run.late(this.#now()) ? "late" : this.#halted.has(a.requestId) ? "user" : null;
    // beginRetry は1回目の道具の控えを消すので、その前に見る
    const early = run.attempt === RETRY_ATTEMPT ? cut() : null;
    if (early) throw new RetryCut(early === "late" ? "late" : "unstarted");
    const begun =
      run.attempt === RETRY_ATTEMPT
        ? await ledger.beginRetry(a.requestId, {
            piConv: conv.id,
            attempt: run.attempt,
            notes: run.notes,
            model: a.model ?? app.models.defaultModel,
          })
        : await ledger.begin(a.requestId, {
            piConv: conv.id,
            month: monthOf(this.#prefix),
            convKey: a.conversationId,
            text: a.once || !app.keepTurns ? null : a.text,
            gate: a.gate ?? null,
            now: run.now,
          });
    if (!begun) return undefined;
    run.session = await this.#sessionOf(conv);
    this.#enter(conv, run, a.gate ?? null, null);
    try {
      const reason = cut();
      if (reason !== null) {
        if (run.attempt === RETRY_ATTEMPT) throw new RetryCut(reason === "late" ? "late" : "unstarted");
        run.stopped = { reason, message: null };
        return { run, verdict: await this.#judge(run, stopped(run.stopped)), renewed: fresh !== undefined, unsent: true };
      }
      // 前のやり取りを付ける前に対応を書くと、ここまでに落ちたとき、空の会話の続きになる
      if (fresh && !a.once) await ledger.putConversation(fresh);
      const content = [history, a.preface, a.text].filter(Boolean).join("\n\n");
      const submission = await conv
        .submit({ type: "input", content, requestId: a.requestId }, ctx)
        .catch(async (cause: unknown) => {
          // 受け取れない会話を残すと、月が替わるまで同じ失敗が続く
          if (!this.#closed && !a.once) await ledger.deleteConversation(a.conversationId);
          throw cause;
        });
      try {
        await ledger.submitted(run, submission.id);
        return { run, verdict: await this.#await(conv, submission, run), renewed: fresh !== undefined };
      } catch (cause) {
        throw new AfterSubmit(cause);
      }
    } finally {
      this.#exit(conv);
    }
  }

  async #retryBlock(a: AskInput<S>, run: LiveRun<S>): Promise<RetryBlock | null> {
    if (!a.retry) return "off";
    if (run.wrote) return "wrote";
    if (run.late(this.#now())) return "late";
    const usage = await this.#metering.usageOf(run.runId);
    try {
      return (await within(this.#o.app.spend.roomForRetry(run, usage))) ? null : "cap";
    } catch (cause) {
      log("agent.spend_failed", { runId: run.runId, reason: reasonOf(cause) });
      return "cap";
    }
  }

  async #blockOf(run?: LiveRun<S>): Promise<Block | null> {
    return (await this.#o.app.spend.block?.(run)) ?? null;
  }

  /** 道具とフックが、この会話からこの回を引けるようにする */
  #enter(
    conv: Conversation,
    run: LiveRun<S>,
    spec: S["gateSpec"] | null,
    state: S["gateState"] | null,
  ): void {
    const gateRun = {
      requestId: run.requestId,
      runId: run.runId,
      conversationId: run.conversationId,
      kind: run.kind,
      context: run.context,
      attempt: run.attempt,
      now: run.now,
      notes: run.notes,
      get calls() {
        return run.calls;
      },
      mayContinue: async () =>
        run.stopped === null &&
        run.responses < run.limits.maxTurns &&
        (await this.#metering.stopReason(run)) === null,
    };
    run.gate = this.#o.app.gate(spec, gateRun, state);
    this.#runs.set(conv.id, run);
  }

  #exit(conv: Conversation): void {
    this.#runs.delete(conv.id);
    this.#metering.release(conv.id);
  }

  async #stopRun(conversationId: number, run: LiveRun<S>): Promise<void> {
    try {
      const conv = await this.#harness.conversation(conversationId as ConversationId, ctx);
      // 会話を引くあいだに次の要求が出ていたら、その応答のあとで止める
      if (run.stopped?.reason === "user" && !run.idle) return;
      await conv?.abort(ctx);
    } catch (cause) {
      log("agent.abort_failed", { runId: run.runId, reason: reasonOf(cause) });
    }
  }

  #abort(conv: Conversation): void {
    conv.abort(ctx).catch((cause) => log("agent.abort_failed", { reason: reasonOf(cause) }));
  }

  async #await(
    conv: Conversation,
    submission: Submission,
    run: LiveRun<S>,
  ): Promise<Verdict<S> | Broken> {
    return this.#judge(run, await this.#endOf(conv, await submission.wait(ctx), run));
  }

  async #judge(run: LiveRun<S>, end: End): Promise<Verdict<S> | Broken> {
    if (run.gateError !== null) return this.#gateFailed(run, run.gateError);
    let verdict: Verdict<S> | Broken;
    let state: S["gateState"];
    try {
      verdict = await within(run.gate.verdict(end));
      state = run.gate.state();
      JSON.stringify(state);
    } catch (cause) {
      return this.#gateFailed(run, cause);
    }
    await this.#o.ledger.saveGate(run.requestId, state);
    return run.stopped?.reason === "user" ? { ...verdict, retry: null } : verdict;
  }

  /** 検査の例外は開き直しても直らない。実体を落とさず、この回だけ失敗にする */
  #gateFailed(run: LiveRun<S>, cause: unknown): Broken {
    if (this.#closed) throw cause;
    log("agent.gate_failed", { runId: run.runId, kind: run.kind, reason: reasonOf(cause) });
    return {
      status: "error",
      answer: null,
      error: GATE_BROKEN,
      retry: null,
      discard: true,
      extra: null,
      broken: true,
    };
  }

  async #endOf(
    conv: Conversation,
    settled: SettledSubmissionRecord,
    run: LiveRun<S>,
  ): Promise<End> {
    if (run.stopped !== null) return stopped(run.stopped);
    if (settled.status === "done" && settled.type === "input") {
      const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
      return { kind: "answer", answer: answerOf(entry?.model?.[0]) };
    }
    if (run.modelError !== null && KEY_READ_FAILED.test(run.modelError)) {
      const blocked = await within(this.#blockOf()).catch((cause: unknown) => {
        log("agent.spend_failed", { runId: run.runId, reason: reasonOf(cause) });
        return null;
      });
      if (blocked) return stopped({ reason: "spend", message: blocked.message });
    }
    return {
      kind: "failed",
      status: settled.status,
      reason: "reason" in settled && settled.reason ? String(settled.reason) : null,
      detail: "detail" in settled && settled.detail ? String(settled.detail) : null,
      modelError: run.modelError,
    };
  }

  /** 締める。始めた回も、落ちたあとに取り直した回もここを通る */
  async #conclude(
    { run, verdict, renewed, unsent = false }: Attempt<S>,
    closing: Closing<S>,
    retriedWith?: string,
  ): Promise<AskResult<S>> {
    let last = verdict;
    if (!("broken" in verdict)) {
      try {
        last = run.gate.conclude ? await within(run.gate.conclude(verdict, closing)) : verdict;
        // 保存できない答えを締める所まで通すと、開き直すたびに同じ所で落ちる
        if (byteLength(JSON.stringify([last.answer, last.extra])) > MAX_STORED_BYTES) {
          throw new Error("答えが大きすぎて残せない");
        }
      } catch (cause) {
        last = this.#gateFailed(run, cause);
      }
    }
    const untouched = run.once || unsent;
    if ((last.status !== "ok" || last.discard) && !untouched) {
      await this.#o.ledger.deleteConversation(run.conversationId);
    }
    const { calls } = run;
    return this.#finish(
      run.requestId,
      {
        ...emptyResult<S>(run.runId),
        status: last.status,
        answer: last.answer,
        error: last.error,
        renewed: renewed || closing.retried,
        calls,
        refused: refusedCount(calls),
        failures: run.failures,
        ...(retriedWith === undefined ? {} : { retriedWith }),
        extra: last.extra,
      },
      last.flags,
    );
  }

  /** 先に締められていた回（長く動かず止めた回）は、その結果を返す */
  async #finish(
    requestId: string,
    a: AskResult<S>,
    flags: string[] = [],
  ): Promise<AskResult<S>> {
    const { ledger, app } = this.#o;
    const result = { ...a, usage: await this.#metering.usageOf(a.runId) };
    const stored = storable(result);
    if (stored.calls !== result.calls) log("agent.calls_dropped", { runId: a.runId });
    const now = this.#now();
    const wrote = await ledger.finish(requestId, {
      status: result.status === "error" ? "error" : "done",
      result: stored,
      now,
      answer:
        app.keepTurns && result.status === "ok" && result.answer !== null
          ? { text: result.answer, flags }
          : null,
      notifyDue: app.onSettled ? now + NOTIFY_WAIT_MS : null,
    });
    if (!wrote) return this.#closedResult(requestId, a.runId, result);
    const row = await ledger.run(requestId);
    // 問い・答え・題は残さない。追うのに要る印と数だけ
    log("agent.run_done", {
      runId: result.runId,
      kind: row?.kind ?? "unknown",
      status: result.status,
      ms: row ? now - row.started_at : -1,
      usd: result.usage.costUsd,
      calls: result.calls.map((c) => c.name).join(","),
      refused: result.refused,
      failed: result.failures?.length ?? 0,
      ...app.logFields?.(result),
    });
    // 開く途中は外を呼ばない。次のアラームで届ける
    if (row && this.#opened) void this.#tell(row);
    return result;
  }

  async #closedResult(
    requestId: string,
    runId: string,
    fallback: AskResult<S> = { ...emptyResult<S>(runId), error: INTERRUPTED },
  ): Promise<AskResult<S>> {
    const first = (await this.#o.ledger.run(requestId))?.result_json;
    return first ? (JSON.parse(first) as AskResult<S>) : fallback;
  }

  /** 答えと次の回を、知らせの遅れで待たせない。届かなければアラームが送り直す */
  async #tell(row: RunRow): Promise<void> {
    try {
      await this.#deliver(row);
      if (!this.#closed) await this.#o.onActivity?.();
    } catch (cause) {
      if (!this.#closed) log("agent.settle_failed", { runId: row.run_id, reason: reasonOf(cause) });
    }
  }

  async #deliver(row: RunRow): Promise<void> {
    const { ledger, app } = this.#o;
    if (this.#closed || row.notify_due === null) return;
    // 口を外した版で開いたとき。予定を残すとアラームが鳴り続ける
    if (!app.onSettled || row.result_json === null) return ledger.settled(row);
    try {
      const result = JSON.parse(row.result_json) as AskResult<S>;
      const told = app.onSettled({
        runId: row.run_id,
        kind: row.kind,
        context: JSON.parse(row.context_json ?? "{}") as S["context"],
        status: result.status,
        error: result.error,
        usage: result.usage,
        startedAt: row.started_at,
        ...(result.retriedWith === undefined ? {} : { retriedWith: result.retriedWith }),
      });
      await within(told, SETTLE_TIMEOUT_MS);
      if (!this.#closed) await ledger.settled(row);
    } catch (cause) {
      if (this.#closed) return;
      log("agent.settle_failed", { runId: row.run_id, reason: reasonOf(cause) });
      await ledger.postpone(row, this.#now());
    }
  }

  /** まだ届いていない確定の通知を送り直し、期限の過ぎた結果を消す */
  async tidy(): Promise<void> {
    const { ledger, app } = this.#o;
    const now = this.#now();
    for (const row of await ledger.unsettled(now)) {
      if (this.#closed) return;
      await this.#deliver(row);
    }
    if (!app.keepTurns && !this.#closed) await ledger.dropResults(now);
  }

  /** 落ちる前の回を取り直す。pi を走らせる前に範囲を作り直し、道具・使用量・上限・検査が続きでも働くようにする */
  async #recover(): Promise<void> {
    const { ledger, app } = this.#o;
    const now = this.#now();
    for (let row of await ledger.running()) {
      let found: Found;
      try {
        found = await this.#find(row);
        if (!found && row.first_json !== null) {
          row = await ledger.undoRetry(row);
          found = await this.#find(row);
        }
      } catch (cause) {
        // 1つの回のために、ほかの会話まで開けなくしない。保存ごと壊れていれば、次の書き込みが投げて開き直しになる
        if (cause instanceof SessionFailed) throw cause;
        log("agent.recover_failed", { runId: row.run_id, reason: reasonOf(cause) });
        await this.#interrupt(row);
        continue;
      }
      if (found === "unsent") {
        // 止めた回は、聞き直されても走らせない
        if (row.halted === 0) await ledger.markUnsent(row.request_id);
        await this.#interrupt(row, await this.#continues(row));
        continue;
      }
      if (!found || row.started_at < now - STALE_MS) {
        await this.#interrupt(row);
        if (found) this.#abandoned.push(found.conv);
        continue;
      }
      const calls = await ledger.callsOf(row.run_id);
      let run: LiveRun<S>;
      try {
        run = this.#revive(found.conv, row, calls);
      } catch (cause) {
        log("agent.recover_failed", { runId: row.run_id, reason: reasonOf(cause) });
        await this.#interrupt(row);
        this.#abandoned.push(found.conv);
        continue;
      }
      run.session = await this.#sessionOf(found.conv);
      // やり直しの準備中に止めた回は、1回目の答えがもう出ている
      const answered = row.retrying === 1 && row.attempt !== RETRY_ATTEMPT && found.settled;
      if (row.halted === 1 && !answered) run.stopped = { reason: "user", message: null };
      if (!found.settled) {
        if (run.stopped === null && run.responses >= run.limits.maxTurns) {
          run.stopped = { reason: "turns", message: null };
        }
        run.stopped ??= await this.#metering.overLimit(run);
        if (run.stopped !== null) this.#abandoned.push(found.conv);
      }
      this.#recovered.push({ row, run, conv: found.conv, submission: found.submission });
      log("agent.run_recovered", { runId: row.run_id, kind: row.kind });
    }
  }

  #revive(
    conv: Conversation,
    row: RunRow,
    calls: Awaited<ReturnType<RunLedger["callsOf"]>>,
  ): LiveRun<S> {
    const run = new LiveRun<S>({
      requestId: row.request_id,
      runId: row.run_id,
      conversationId: row.conv_key,
      kind: row.kind,
      context: JSON.parse(row.context_json ?? "{}") as S["context"],
      attempt: row.attempt,
      now: row.started_at,
      notes: (row.notes_json === null
        ? { left: row.budget_left }
        : JSON.parse(row.notes_json)) as S["notes"],
      limits: this.#o.app.limits(row.kind),
      once: row.once === 1,
    });
    run.responses = row.responses;
    run.gateError = row.gate_error;
    for (const { callId, failed, unhooked, ...call } of calls) {
      if (failed) run.fail(callId, { name: call.name, reason: call.result });
      else run.record(callId, call, unhooked);
    }
    this.#enter(
      conv,
      run,
      row.gate_json === null ? null : (JSON.parse(row.gate_json) as S["gateSpec"]),
      row.gate_state === null ? null : (JSON.parse(row.gate_state) as S["gateState"]),
    );
    return run;
  }

  async #find(row: RunRow): Promise<Found> {
    const first = row.attempt !== RETRY_ATTEMPT;
    if (row.pi_conv === null) return first ? "unsent" : undefined;
    if (row.month !== monthOf(this.#prefix)) return undefined;
    const conv = await this.#harness.conversation(row.pi_conv as ConversationId, ctx);
    if (!conv) return undefined;
    // submit のあと id を控える前に落ちていることがある
    const id =
      row.submission_id ??
      (await conv.commit((tx) => tx.submissionByRequest(conv.id, row.request_id), ctx))?.id;
    if (id === undefined) return first ? "unsent" : undefined;
    const submission = await this.#harness.submission(id as SubmissionId, ctx);
    if (!submission) return undefined;
    const { status } = await submission.status(ctx);
    return { conv, submission, settled: status === "done" || status === "unanswered" };
  }

  #resumeRun({ row, run, conv, submission }: Resumable<S>): void {
    this.#inflight++;
    const result = this.#enqueue(row.conv_key, row.request_id, async () => {
      try {
        const verdict = await this.#await(conv, submission, run);
        const retried = row.attempt === RETRY_ATTEMPT;
        return await this.#conclude(
          { run, verdict, renewed: false },
          {
            retried,
            blocked: verdict.retry !== null && !retried ? "resumed" : null,
            first: null,
            recovered: true,
          },
          row.retry_model ?? undefined,
        );
      } catch (cause) {
        if (!this.#closed) this.#o.onBroken?.(cause);
        throw cause;
      } finally {
        this.#exit(conv);
        await this.#leave();
      }
    });
    result.catch((cause) => log("agent.recover_failed", { runId: row.run_id, reason: reasonOf(cause) }));
  }

  /** pi に届かなかった回のあとも、会話を続けてよいか。この回が作ったばかりの空の会話なら続けない */
  async #continues(row: RunRow): Promise<boolean> {
    const { ledger } = this.#o;
    const kept = await ledger.conversation(row.conv_key);
    return kept?.piId !== row.pi_conv || (await ledger.sharesConversation(row));
  }

  async #interrupt(row: RunRow, keep = false): Promise<void> {
    // pi に届いていない回は会話に何も残していない。同じ会話の前の回が、まだ使っていることがある
    if (row.pi_conv !== null && row.once === 0 && !keep) await this.#o.ledger.deleteConversation(row.conv_key);
    const all = await this.#o.ledger.callsOf(row.run_id);
    const calls = all.flatMap(({ name, input, result, failed, unhooked }) =>
      failed ? [] : [{ name, input, result: unhooked ? UNHOOKED : result }],
    );
    await this.#finish(row.request_id, {
      ...emptyResult<S>(row.run_id),
      error: INTERRUPTED,
      calls,
      refused: refusedCount(calls),
      failures: all.flatMap((c) => (c.failed ? [{ name: c.name, reason: c.result }] : [])),
    });
    log("agent.run_interrupted", { runId: row.run_id, kind: row.kind });
  }

  /** 30分たっても終わらない回を止める */
  async expire(): Promise<void> {
    await this.#rotating?.catch(() => {});
    const limit = this.#now() - STALE_MS;
    for (const row of await this.#o.ledger.running()) {
      if (row.started_at >= limit) continue;
      await this.#interrupt(row);
      const found = await this.#find(row);
      if (found && found !== "unsent") this.#abort(found.conv);
    }
  }
}

/** 上のモデルに1本も出さないまま止まったやり直しなら、その理由 */
const unasked = <S extends Shape>({ stopped, asked }: LiveRun<S>): RetryBlock | null =>
  stopped === null || asked ? null : stopped.reason === "late" ? "late" : "unstarted";

const stopped = (s: Stop): End => ({ kind: "stopped", ...s });

const historyOf = async <S extends Shape>(a: AskInput<S>) =>
  typeof a.history === "function" ? a.history() : a.history;

/** 保存の1行に入らない大きさなら、道具の入力と結果を省いた形にする。入らないまま書くと、締める所で落ち続ける */
function storable<S extends Shape>(result: AskResult<S>): AskResult<S> {
  if (byteLength(JSON.stringify(result)) <= MAX_STORED_BYTES) return result;
  const calls = result.calls.map(({ name }) => ({ name, input: null, result: TOO_LONG }));
  return { ...result, calls };
}

function emptyResult<S extends Shape>(runId: string): AskResult<S> {
  return {
    status: "error",
    answer: null,
    error: null,
    runId,
    renewed: false,
    usage: totalsOf([]),
    calls: [],
    refused: 0,
    failures: [],
    extra: null,
  };
}
