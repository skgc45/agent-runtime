import { UNHOOKED } from "./ledger.ts";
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
  gate!: Gate<S>;
  responses = 0;
  wrote = false;
  stopped: Stop | null = null;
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
  readonly #calls = new Map<string, TraceCall>();
  readonly #failures = new Map<string, ToolFailure>();

  constructor(o: Omit<Run<S>, "calls"> & { limits: Limits; once: boolean }) {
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
    return deadlineMs !== null && now >= this.now + deadlineMs;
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
