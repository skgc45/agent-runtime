import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { z } from "zod";
import { RuntimeHost } from "../src/cloudflare.ts";
import type {
  App,
  AskInput,
  End,
  Gate,
  GateRun,
  Settled,
  ToolScope,
  Verdict,
} from "../src/index.ts";
import { fakeAnthropic, type PiReply } from "./piFake.ts";

export const BASE = "claude-haiku-5-5";
export const UPPER = "claude-sonnet-5-6";

export type TestShape = {
  kind: "talk" | "digest";
  context: { owner: string };
  notes: { left: number; tag?: string };
  gateSpec: { forbid: string };
  gateState: { rewrites: number };
  extra: { rewrites: number; seen: string };
};

export function sqlStorage() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const storage = {
    sql: {
      exec(query: string, ...params: (string | number | null)[]) {
        let rows: unknown[] = [];
        if (params.length === 0 && /;\s*\S/.test(query.trim().replace(/;\s*$/, ""))) db.exec(query);
        else rows = db.prepare(query).all(...params);
        const it = rows[Symbol.iterator]();
        return { next: () => it.next(), toArray: () => rows };
      },
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      db.exec("begin");
      try {
        const out = await fn();
        db.exec("commit");
        return out;
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    deleteAll: async () => {
      for (const { name } of rows<{ name: string }>(
        "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
      )) {
        db.exec(`drop table "${name}"`);
      }
    },
  };
  const rows = <T = Record<string, unknown>>(sql: string, ...p: (string | number | null)[]) =>
    db.prepare(sql).all(...p) as T[];
  const tables = () =>
    rows<{ name: string }>(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
    ).map((r) => r.name);
  return { storage, rows, tables, exec: (sql: string) => db.exec(sql), alarm: () => alarm };
}

export type Store = ReturnType<typeof sqlStorage>;

/** 禁じた語があれば書き直させ、失敗は上のモデルでやり直したがる */
export class TestGate implements Gate<TestShape> {
  #state: TestShape["gateState"];
  readonly #spec: TestShape["gateSpec"] | null;
  readonly #run: GateRun<TestShape>;

  constructor(
    spec: TestShape["gateSpec"] | null,
    run: GateRun<TestShape>,
    state: TestShape["gateState"] | null,
  ) {
    this.#spec = spec;
    this.#run = run;
    this.#state = state ?? { rewrites: 0 };
  }

  #bad(text: string): boolean {
    return this.#spec !== null && text.includes(this.#spec.forbid);
  }

  async review(answer: { text: string }): Promise<string | undefined> {
    if (!this.#bad(answer.text) || !(await this.#run.mayContinue())) return undefined;
    if (this.#state.rewrites >= 1) return undefined;
    this.#state = { rewrites: this.#state.rewrites + 1 };
    return "書き直してください";
  }

  async verdict(end: End): Promise<Verdict<TestShape>> {
    const seen = end.kind === "stopped" ? end.reason : end.kind;
    const base = { discard: false, extra: { rewrites: this.#state.rewrites, seen } };
    if (end.kind === "answer" && end.answer.stopReason === "stop" && !this.#bad(end.answer.text)) {
      return { ...base, status: "ok", answer: end.answer.text, error: null, retry: null };
    }
    const error =
      end.kind === "answer"
        ? `stop: ${end.answer.stopReason}`
        : end.kind === "stopped"
          ? `stopped: ${end.reason} ${end.message ?? ""}`.trim()
          : `${end.status}: ${end.modelError ?? end.detail ?? ""}`;
    return { ...base, status: "error", answer: null, error, retry: error };
  }

  state(): TestShape["gateState"] {
    return this.#state;
  }
}

export const tool = (
  run: (input: unknown, scope: ToolScope<TestShape>) => Promise<string | never[]> | never,
  over: object = {},
): App<TestShape>["tools"][string] => ({
  description: "試しの道具",
  inputSchema: z.object({ q: z.string().optional() }),
  replay: true,
  run: run as App<TestShape>["tools"][string]["run"],
  ...over,
});

export function app(over: Partial<App<TestShape>> = {}): App<TestShape> {
  return {
    models: {
      apiKey: "k",
      defaultModel: BASE,
      outputCaps: { [BASE]: 2500, [UPPER]: 8000 },
      customCaps: [4000],
    },
    tools: {},
    limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: null }),
    gate: (spec, run, state) => new TestGate(spec, run, state),
    spend: { roomForRetry: async () => true },
    keepTurns: true,
    reserve: true,
    compaction: false,
    ...over,
  };
}

export const ask = (over: Partial<AskInput<TestShape>> = {}): AskInput<TestShape> => ({
  conversationId: "c1",
  requestId: "r1",
  kind: "talk",
  context: { owner: "o1" },
  text: "いま何をする",
  instructions: "短く答える",
  toolNames: [],
  notes: { left: 1000 },
  ...over,
});

/** 同じ保存を渡すと、落ちたあとに開き直した形になる */
export function host(a: App<TestShape> = app(), s: Store = sqlStorage()) {
  const abort = vi.fn();
  const ctx = {
    storage: s.storage,
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
    abort,
  } as unknown as DurableObjectState;
  return { rt: new RuntimeHost<TestShape>(ctx, { app: () => a }), s, abort, ctx };
}

export const says = (text: string, usage?: PiReply["usage"]): PiReply => ({
  blocks: [{ type: "text", text }],
  ...(usage ? { usage } : {}),
});

export const calls = (name: string, input: object = {}, id = "t1"): PiReply => ({
  blocks: [{ type: "tool_use", id, name, input }],
});

/** 返事が尽きたら、応答の来ないまま止まる。ここで実体が落ちたとみなす */
export function claudeFetch(replies: PiReply[]) {
  const fake = fakeAnthropic(replies);
  const state = { hung: 0, aborted: 0 };
  const send: typeof fetch = (...a) => {
    if (fake.bodies.length < replies.length) return fake.fetchMock(...a);
    state.hung++;
    return new Promise<Response>((_, reject) => {
      a[1]?.signal?.addEventListener("abort", () => {
        state.aborted++;
        reject(a[1]?.signal?.reason);
      });
    });
  };
  return Object.assign(fake, { state, fetch: send });
}

export function claude(replies: PiReply[]) {
  const fake = claudeFetch(replies);
  vi.stubGlobal("fetch", fake.fetch);
  return fake;
}

export const never = new Promise<never>(() => {});

export type Told = Settled<TestShape>;
