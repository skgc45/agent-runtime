import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { RunLedger } from "./ledger.ts";
import type { LiveRun, Stop } from "./run.ts";
import type { Block, Shape, Spend, UsageNumbers, UsageTotals } from "./types.ts";
import { spentUsd, totalsOf, worstUsd } from "./usage.ts";
import { within } from "./within.ts";

const UNTRACKED = { runId: "untracked", kind: "unknown", attempt: 1 };

type Model = { id: string } & Parameters<typeof worstUsd>[0];

/** 使った分の足し込みと、回の上限の判定 */
export class Metering<S extends Shape> {
  readonly #ledger: RunLedger;
  readonly #spend: Spend<S>;
  readonly #reserve: boolean;
  readonly #now: () => number;
  /** pi の会話ごとの、応答を待っている見込みの行 */
  readonly #reservations = new Map<number, number>();

  constructor(ledger: RunLedger, o: { spend: Spend<S>; reserve: boolean; now: () => number }) {
    this.#ledger = ledger;
    this.#spend = o.spend;
    this.#reserve = o.reserve;
    this.#now = o.now;
  }

  /** 断るときは投げる。鍵を渡す前に呼ぶ */
  async allow(): Promise<void> {
    const hit = await this.#blocked();
    if (hit) throw new Error(hit.message);
  }

  async #blocked(): Promise<Block | null> {
    return this.#spend.block ? within(this.#spend.block()) : null;
  }

  async reserve(
    conversationId: number,
    run: LiveRun<S> | undefined,
    model: Model,
    payload: unknown,
  ): Promise<void> {
    if (!this.#reserve) return;
    const costUsd = worstUsd(model, payload);
    const open = this.#reservations.get(conversationId);
    if (open !== undefined) return this.#ledger.rereserve(open, costUsd);
    const id = await this.#ledger.reserve(run?.owner ?? UNTRACKED, {
      model: model.id,
      costUsd,
      now: this.#now(),
    });
    this.#reservations.set(conversationId, id);
  }

  /** 応答を見ないまま回が終わった。見込みの行は残し、次の要求には使わない */
  release(conversationId: number): void {
    this.#reservations.delete(conversationId);
  }

  async record(
    conversationId: number,
    run: LiveRun<S> | undefined,
    message: AssistantMessage,
  ): Promise<void> {
    const u = message.usage;
    const reservation = this.#reservations.get(conversationId);
    this.#reservations.delete(conversationId);
    // 応答が途中で切れると、出力の数が届かないまま終わる。見込みの行を残す
    const broken = message.stopReason === "error" && message.rawStopReason === undefined;
    if (broken && u.totalTokens > 0 && reservation !== undefined) return;
    await this.#ledger.record(run?.owner ?? UNTRACKED, {
      model: message.model,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      costUsd: u.cost.total,
      now: this.#now(),
      source: "model",
      reservation,
    });
  }

  addTool(run: LiveRun<S>, usage: UsageNumbers): Promise<void> {
    return this.#ledger.record(run.owner, { ...usage, now: this.#now(), source: "tool" });
  }

  /** 会話の要約に使った分。往復に数えず、最後のモデルも替えない */
  addSummary(run: LiveRun<S> | undefined, { model, usage: u }: AssistantMessage): Promise<void> {
    return this.#ledger.record(run?.owner ?? UNTRACKED, {
      model,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      costUsd: u.cost.total,
      now: this.#now(),
      source: "summary",
    });
  }

  async usageOf(runId: string): Promise<UsageTotals> {
    return totalsOf(await this.#ledger.usageOf(runId));
  }

  async overCap(run: LiveRun<S>): Promise<boolean> {
    const { capUsd } = run.limits;
    return capUsd !== null && spentUsd(await this.usageOf(run.runId)) >= capUsd;
  }

  /** 回の時間・額の上限。上のモデルでのやり直しの1本目は、アプリが roomForRetry で許した額なので、額では止めない */
  async overLimit(run: LiveRun<S>): Promise<Stop | null> {
    // 頼まれた回は、頼んだ側の上限も超えない
    const above = run.parent ? await this.overLimit(run.parent) : null;
    if (above) return above;
    if (run.late(this.#now())) return { reason: "late", message: null };
    if (run.attempt > 1 && run.responses === 0) return null;
    return (await this.overCap(run)) ? { reason: "cap", message: null } : null;
  }

  /** 続きを呼ばせずに止める理由 */
  async stopReason(run: LiveRun<S>): Promise<Stop | null> {
    const over = await this.overLimit(run);
    if (over) return over;
    const hit = await this.#blocked();
    return hit ? { reason: "spend", message: hit.message } : null;
  }
}
