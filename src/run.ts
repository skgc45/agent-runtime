import { type Wait, waitedMs } from "./approval.ts";
import { UNHOOKED, type UsageOwner } from "./ledger.ts";
import { isRefusal } from "./refusal.ts";
import type {
  Answer,
  Gate,
  Limits,
  Run,
  Shape,
  StopReason,
  ToolFailure,
  ToolUse,
  TraceCall,
  WatchEvent,
} from "./types.ts";

export type Stop = { reason: StopReason; message: string | null };

/** 走っている1回の試行。道具とフックは pi の会話IDで引く */
export class LiveRun<S extends Shape> implements Run<S> {
  readonly requestId: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly kind: S["kind"];
  readonly context: S["context"];
  readonly attempt: number;
  readonly now: number;
  readonly notes: S["notes"];
  readonly limits: Limits;
  readonly once: boolean;
  /** App.outputs の名前 */
  readonly output: string | null;
  /** 形を確かめた答えの値 */
  value: unknown;
  gate!: Gate<S>;
  responses = 0;
  wrote = false;
  stopped: Stop | null = null;
  /** 途中で止めて締めた理由。鍵の前で断られた回は、stopped が無くてもここに入る */
  ended: StopReason | null = null;
  modelError: string | null = null;
  /** review が投げた。pi は例外を飲み込んで答えを通すので、締めるときに失敗にする */
  gateError: string | null = null;
  /** pi がこの会話の要求に付ける番号。要約の要求から回を引くのに使う */
  session: string | null = null;
  /** モデルに要求を出したことがある */
  asked = false;
  /** モデルの応答を待っている */
  asking = false;
  /** 動いている道具の名前。callId で引く */
  readonly doing = new Map<string, string>();
  /** 控えたが、afterTool をまだ通していない道具 */
  readonly unhooked = new Set<string>();
  /** beforeTool を通し、これから走らせる道具 */
  readonly cleared = new Set<string>();
  /** beforeTool が投げ、走らせなかった道具 */
  readonly blocked = new Map<string, { use: ToolUse; cause: unknown }>();
  /** 頼んだ側の回。道具の delegate で始まった回にだけある */
  readonly parent: LiveRun<S> | null;
  /** 承認を待っている道具の callId */
  readonly waiting = new Set<string>();
  /** この会話で承認を待った区間。時間の上限に数えない */
  waits: Wait[] = [];
  readonly #calls = new Map<string, TraceCall>();
  readonly #failures = new Map<string, ToolFailure>();

  constructor(o: Omit<Run<S>, "calls"> & { limits: Limits; once: boolean; output: string | null; parent?: LiveRun<S> | null }) {
    this.requestId = o.requestId;
    this.runId = o.runId;
    this.conversationId = o.conversationId;
    this.kind = o.kind;
    this.context = o.context;
    this.attempt = o.attempt;
    this.now = o.now;
    this.notes = o.notes;
    this.limits = o.limits;
    this.once = o.once;
    this.output = o.output;
    this.parent = o.parent ?? null;
  }

  emit: (event: WatchEvent) => void = () => {};

  begin(callId: string, name: string): void {
    this.doing.set(callId, name);
    this.emit({ type: "tool", name, state: "start" });
  }

  end(callId: string): void {
    const name = this.doing.get(callId);
    if (this.doing.delete(callId) && name !== undefined) this.emit({ type: "tool", name, state: "end" });
  }

  /** 書いた。頼まれた回が書いたら、頼んだ側もやり直さない */
  markWrote(): void {
    this.wrote = true;
    this.parent?.markWrote();
  }

  /** 使用量の行の持ち主。頼まれた回の分は、頼んだ側の行にする */
  get owner(): UsageOwner {
    const { runId, kind, attempt, parent } = this;
    return parent ? { runId: parent.runId, kind, attempt, subRun: runId } : { runId, kind, attempt };
  }

  /** 人の承認だけを待っている */
  get parked(): boolean {
    return this.waiting.size > 0 && this.idle && this.stopped === null;
  }

  /** 応答も道具も待っていない */
  get idle(): boolean {
    return !this.asking && this.doing.size === 0;
  }

  get calls(): TraceCall[] {
    return [...this.#calls].map(([id, call]) =>
      this.unhooked.has(id) ? { ...call, result: UNHOOKED } : call,
    );
  }

  /** 落ちたあとに走り直した道具は、同じ callId で置き換わる */
  record(callId: string, call: TraceCall, unhooked = false): void {
    if (unhooked) this.unhooked.add(callId);
    else this.unhooked.delete(callId);
    this.#calls.set(callId, call);
    this.#failures.delete(callId);
  }

  callOf(callId: string): TraceCall | undefined {
    return this.#calls.get(callId);
  }

  get failures(): ToolFailure[] {
    return [...this.#failures.values()];
  }

  fail(callId: string, failure: ToolFailure): void {
    this.#failures.set(callId, failure);
    this.#calls.delete(callId);
  }

  late(now: number): boolean {
    const { deadlineMs } = this.limits;
    return deadlineMs !== null && now >= this.now + deadlineMs + waitedMs(this.waits, this.now, now);
  }
}

type Message = {
  role?: string;
  content: string | readonly { type: string; text?: string }[];
  stopReason?: string;
};

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .flatMap((c) => (c.type === "text" && c.text ? [c.text] : []))
    .join("")
    .trim();
}

export const answerOf = (message: Message | undefined): Answer =>
  message?.role === "assistant"
    ? { text: messageText(message), stopReason: String(message.stopReason) }
    : { text: "", stopReason: "missing" };

export const refusedCount = (calls: TraceCall[]): number =>
  calls.filter((c) => isRefusal(c.result)).length;
