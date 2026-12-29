import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { RuntimeCore } from "./core.ts";
import { jstMonth } from "./jst.ts";
import { RunLedger, type SqlDb } from "./ledger.ts";
import { log, reasonOf } from "./log.ts";
import { alarmAt, dropExpired, livePrefixes } from "./prefix.ts";
import type {
  App,
  Approval,
  AskInput,
  AskResult,
  Looked,
  Progress,
  RunFilter,
  RunView,
  Shape,
  Started,
  Turn,
  UsageReport,
} from "./types.ts";
import { within } from "./within.ts";

const FALLBACK_MS = 60_000;
// blockConcurrencyWhile は30秒で実体を落とす。その前に片づけを待つのをやめる
const SWEEP_WAIT_MS = 20_000;
const ABORT_AFTER_MS = 1_000;

export type HostOptions<S extends Shape> = {
  /** pi を開くときに1回呼ばれる */
  app: () => App<S>;
  /** アプリの表の片づけ。開いたとき・月が替わったとき・アラームのたびに呼ばれる */
  onSweep?: (now: number) => Promise<void>;
};

/**
 * Durable Object の中で回を動かす部品。DO のクラスはアプリが持ち、ask・alarm・destroy をここへ渡す。
 * pi を開くのは最初に要るとき。開けない状態でも、DO の constructor と restoreBookmark は動く
 */
export class RuntimeHost<S extends Shape> {
  readonly db: SqlDb;
  readonly ledger: RunLedger;
  readonly #ctx: DurableObjectState;
  readonly #o: HostOptions<S>;
  #core: RuntimeCore<S> | undefined;
  #keepTurns = true;
  #opening: Promise<RuntimeCore<S>> | undefined;
  #armQueue: Promise<void> = Promise.resolve();
  #alarming: Promise<void> | undefined;
  #destroyed = false;

  constructor(ctx: DurableObjectState, o: HostOptions<S>) {
    this.#ctx = ctx;
    this.#o = o;
    this.db = new DurableObjectSqliteDatabase(ctx.storage);
    this.ledger = new RunLedger(this.db);
  }

  core(): Promise<RuntimeCore<S>> {
    if (this.#destroyed) return Promise.reject(new Error("閉じています"));
    this.#opening ??= this.#ctx.blockConcurrencyWhile(() => this.#open());
    return this.#opening;
  }

  async #open(): Promise<RuntimeCore<S>> {
    const { storage } = this.#ctx;
    // 開く途中で落ちても、見張りのアラームから開き直す
    const fallback = Date.now() + FALLBACK_MS;
    const current = await storage.getAlarm();
    if (current === null || current > fallback) await storage.setAlarm(fallback);
    await this.ledger.init();
    const app = this.#o.app();
    this.#keepTurns = app.keepTurns;
    this.#core = await RuntimeCore.open<S>({
      app,
      ledger: this.ledger,
      openStorage: (prefix) =>
        SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix }),
      onActivity: () => this.#arm(),
      // 置けなかったら落とす。開き直すときに置き直す
      onWake: () => void this.#arm().catch(() => this.#abort("alarm write failed")),
      onRotate: () => this.#sweep(),
      onBroken: () => this.#abort("runtime broken"),
    });
    await this.#sweep();
    // 取り直した回が走り始めてから置く。先に置くと、締める前にまた落ちた回を起こすものが無い
    this.#core.resume();
    await this.#arm();
    return this.#core;
  }

  #abort(reason: string): void {
    if (!this.#destroyed) this.#ctx.abort(reason);
  }

  async #sweep(): Promise<void> {
    const now = Date.now();
    const dead = await dropExpired(this.db, now);
    if (dead.length > 0) {
      await this.ledger.dropPrefixes(dead);
      log("agent.runtime_swept", { prefixes: dead.join(",") });
    }
    await this.ledger.dropExpired(now);
    try {
      if (this.#o.onSweep) await within(this.#o.onSweep(now), SWEEP_WAIT_MS);
    } catch (cause) {
      log("agent.sweep_failed", { reason: reasonOf(cause) });
    }
  }

  /** 置き直しは1本の列にし、そのつどいまの状態から決める。古い判断が新しい予約を消さない */
  #arm(active = false): Promise<void> {
    this.#armQueue = this.#armQueue.catch(() => {}).then(() => this.#armNow(active));
    return this.#armQueue;
  }

  async #armNow(active: boolean): Promise<void> {
    // 開く途中の onWake は飛ばす（開き終えたところで置く）。消したあとは置かない
    if (!this.#core || this.#destroyed) return;
    const wake = this.#core.wake();
    const at = alarmAt({
      wake: active ? { ...wake, active } : wake,
      now: Date.now(),
      prefixes: await livePrefixes(this.db),
      due: await this.ledger.nextDue(this.#keepTurns),
    });
    if (at === null) await this.#ctx.storage.deleteAlarm();
    else await this.#ctx.storage.setAlarm(at);
  }

  async ask(input: AskInput<S>): Promise<AskResult<S>> {
    return (await this.core()).ask(input);
  }

  async start(input: AskInput<S>): Promise<Started<S>> {
    return (await this.core()).start(input);
  }

  /** 番号だけで結果を引く。回は始めない */
  async result(requestId: string): Promise<Looked<S>> {
    return (await this.core()).result(requestId);
  }

  async progress(requestId: string): Promise<Progress | null> {
    return (await this.core()).progress(requestId);
  }

  /** 回の途中を、1行に1つの JSON（WatchEvent）で流す。DO の RPC でそのまま返せる */
  async watch(requestId: string): Promise<ReadableStream<Uint8Array> | null> {
    return (await this.core()).watch(requestId);
  }

  async stop(requestId: string): Promise<boolean> {
    return (await this.core()).stop(requestId);
  }

  /** 承認を待っている道具。requestId を渡すと、その回の分だけ */
  async approvals(requestId?: string): Promise<Approval[]> {
    return (await this.core()).approvals(requestId);
  }

  /** 承認する・断る。reason は断ったときにモデルへ渡る。もう決まっている・期限を過ぎた・締まった回なら false */
  async decide(requestId: string, callId: string, decision: { approve: boolean; reason?: string }): Promise<boolean> {
    return (await this.core()).decide(requestId, callId, decision);
  }

  /** 会話と、その問い・答え・道具の結果を消す。走っている回は止め、終わるのを待つ。使用量は残る */
  async forget(conversationId: string): Promise<void> {
    return (await this.core()).forget(conversationId);
  }

  /** 残してある問いと答え。新しい方から limit 件（無ければ50、多くて200）を、古い順で返す */
  async turns(conversationId: string, page?: { limit?: number; before?: number }): Promise<Turn[]> {
    await this.core();
    return this.ledger.turns(conversationId, page);
  }

  /** 残してある回。新しい順 */
  async runs(filter?: RunFilter): Promise<RunView<S>[]> {
    await this.core();
    return this.ledger.runs<S>(filter);
  }

  /** 1か月に使った分。month は日本時間の YYYYMM で、無ければ今月 */
  async usage(month: string = jstMonth(Date.now())): Promise<UsageReport> {
    await this.core();
    return this.ledger.usage(month);
  }

  async status(): Promise<{ prefix: string; inflight: number }> {
    const core = await this.core();
    return { prefix: core.prefix, inflight: core.inflight };
  }

  async alarm(): Promise<void> {
    if (this.#destroyed) return;
    this.#alarming = this.#onAlarm();
    try {
      await this.#alarming;
    } catch (cause) {
      if (!this.#destroyed) throw cause;
    }
  }

  async #onAlarm(): Promise<void> {
    const core = await this.core();
    await this.#sweep();
    await core.expire();
    await this.#arm(true);
    core.resume();
    await core.tidy();
    // 何も動かなければ onWake は来ないので、先に置いた見張りを自分で外す
    await this.#arm();
  }

  /** 会話も控えも、アラームも残さない。この実体はもう使えない */
  async destroy(): Promise<void> {
    this.#destroyed = true;
    await this.#opening?.catch(() => {});
    await this.#core?.close().catch((cause) =>
      log("agent.close_failed", { reason: reasonOf(cause) }),
    );
    await this.#alarming?.catch(() => {});
    await this.#armQueue.catch(() => {});
    await this.#ctx.storage.deleteAlarm();
    await this.#ctx.storage.deleteAll();
  }
}

/** いまの保存の位置。危ない変更の前に控える。pi を開かずに呼べる */
export const takeBookmark = (ctx: DurableObjectState): Promise<string> =>
  ctx.storage.getCurrentBookmark();

/** 保存を bookmark の位置に戻し、応答を返してから実体を落とす。戻り値は、これを取り消すための位置 */
export async function restoreBookmark(ctx: DurableObjectState, bookmark: string): Promise<string> {
  const undo = await ctx.storage.onNextSessionRestoreBookmark(bookmark);
  log("agent.restore_bookmark", { undo });
  setTimeout(() => ctx.abort("restore bookmark"), ABORT_AFTER_MS);
  return undo;
}
