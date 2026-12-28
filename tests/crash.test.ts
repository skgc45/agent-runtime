import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App, AskResult } from "../src/index.ts";
import {
  app,
  ask,
  calls,
  claudeFetch,
  host,
  never,
  says,
  sqlStorage,
  type Store,
  TestGate,
  type TestShape,
  tool,
  UPPER,
} from "./fake.ts";
import type { PiReply } from "./piFake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const tick = () => new Promise((r) => setTimeout(r, 0));

/** 通るが、上のモデルでやり直したい答え */
const weak: App<TestShape>["gate"] = (spec, run, state) => {
  const g = new TestGate(spec, run, state);
  const verdict = g.verdict.bind(g);
  g.verdict = async (end) => {
    const v = await verdict(end);
    return v.answer === "弱い答え" ? { ...v, retry: "weak" } : v;
  };
  return g;
};

/** 保存の操作を limit 回だけ通し、その先は何も届かない */
function dying(s: Store, limit: number) {
  const state = { dead: false };
  let ops = 0;
  const { sql, transaction, setAlarm } = s.storage;
  const storage = {
    ...s.storage,
    sql: {
      exec(q: string, ...p: (string | number | null)[]) {
        if (state.dead || ++ops > limit) {
          state.dead = true;
          throw new Error("落ちた");
        }
        return sql.exec(q, ...p);
      },
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (state.dead) return never;
      return transaction(fn).catch((cause: unknown) => {
        if (state.dead) return never;
        throw cause;
      });
    },
    setAlarm: async (at: number) => (state.dead ? never : setAlarm(at)),
  };
  return { store: { ...s, storage }, state };
}

type Scene = {
  before: PiReply[];
  replies: PiReply[];
  /** 開き直したあと、呼ばれるたびに返す */
  after: PiReply;
  over?: object;
  text?: string;
};

const long = "あ".repeat(120_000);
const scenes: Record<string, Scene> = {
  書く道具: { before: [says("零")], replies: [calls("write"), says("済み")], after: says("済み") },
  上のモデルでのやり直し: {
    before: [says("零")],
    replies: [calls("look"), says("弱い答え"), says("上の答え")],
    after: says("上の答え"),
    over: { retry: { model: UPPER } },
  },
  会話の要約: {
    before: [says("零"), says("一", { input: 960_000, output: 20 })],
    replies: [says("REMEMBER-ME の要約"), says("済み")],
    after: says("REMEMBER-ME の要約"),
    text: long,
  },
};

it.each(Object.entries(scenes))(
  "保存のどこで落ちても、回は1度だけ書いて締まり、会話が続く: %s",
  async (name, scene) => {
    const bad: string[] = [];
    let at = 0;
    for (; at < 1000; at++) {
      const s = sqlStorage();
      const write = vi.fn(async () => "書いた");
      const open = (fetch: typeof globalThis.fetch, store = s) => {
        const tools = { write: tool(write, { replay: false }), look: tool(async () => "見た") };
        const base = app({ gate: weak, tools, compaction: name === "会話の要約" });
        return host({ ...base, models: { ...base.models, fetch } }, store).rt;
      };
      const q = { toolNames: ["write", "look"], history: "HISTORY" };
      const early = open(claudeFetch(scene.before).fetch);
      for (const i of scene.before.keys()) {
        const text = `REMEMBER-ME ${scene.text ?? ""}`;
        await early.ask(ask({ ...q, requestId: `r0${i}`, text }));
      }

      const input = ask({ ...q, ...scene.over });
      const { store, state } = dying(s, at);
      const first = claudeFetch(scene.replies);
      let done = false;
      const end = () => (done = true);
      // 実体が落ちれば、要求も出ない
      const send: typeof fetch = (...a) => (state.dead ? never : first.fetch(...a));
      open(send, store).ask(input).then(end, end);
      while (!state.dead && !done) await tick();
      if (!state.dead) break;
      await tick();

      const second = claudeFetch(Array(6).fill(scene.after));
      const rt = open(second.fetch);
      let r: AskResult<TestShape> | string | undefined;
      rt.ask(input).then((x) => (r = x), (cause) => (r = String(cause)));
      for (let i = 1; i < 400 && r === undefined; i++) {
        await tick();
        if (i % 20 === 0) {
          vi.setSystemTime(Date.now() + 2000);
          await rt.alarm();
        }
      }
      const note = (what: string) => bad.push(`${at}: ${what}`);
      if (typeof r !== "object") {
        note(r ?? "締まらない");
        continue;
      }
      if (r.status !== "ok") note(`${r.error}`);
      if (write.mock.calls.length > 1) note("二重に書いた");
      const rows = s.rows<{ reserved: number }>("select reserved from usage_event where run_id = ?", r.runId);
      const sent = first.bodies.length + second.bodies.length;
      if (rows.filter((x) => x.reserved === 0).length > sent) note("使用量を重ねて数えた");
      if (name !== "会話の要約" && rows.length < sent) note(`使用量が漏れた ${rows.length}/${sent}`);
      if (s.rows("select 1 from rt_run where status = 'running'").length > 0) note("実行中のまま");
      if (s.rows("select 1 from rt_call where run_id like '%:first'").length > 0) note("1回目の控えが残った");

      const third = claudeFetch(Array(3).fill(says("REMEMBER-ME の続き")));
      const next = await open(third.fetch).ask(ask({ ...q, requestId: "r2" }));
      // 上のモデルで答えた回のあとは、落ちなくても新しい会話になる
      if (next.renewed && r.answer !== "上の答え") note("会話が切れた");
      const wanted = next.renewed ? "HISTORY" : "REMEMBER-ME";
      if (r.answer !== "上の答え" && !JSON.stringify(third.bodies).includes(wanted)) note("文脈を失った");
    }
    expect(bad).toEqual([]);
    expect(at).toBeGreaterThan(50);
    expect(at).toBeLessThan(1000);
  },
  60_000,
);

const halts = Object.entries(scenes)
  .filter(([name]) => name !== "会話の要約")
  .flatMap(([name, scene]) => [
    { how: "stop" as const, name, scene },
    { how: "late" as const, name, scene },
  ]);

it.each(halts)("どこで止まっても、結果は1つに決まり、次の回が続く: $how $name", async ({ how, scene }) => {
  const bad: string[] = [];
  let at = 0;
  for (; at < 1000; at++) {
    vi.setSystemTime(Date.UTC(2026, 10, 23, 3, 0, 0));
    const s = sqlStorage();
    const open = (fetch: typeof globalThis.fetch, store = s) => {
      const write = tool(async () => "書いた", { replay: false });
      const tools = { write, look: tool(async () => "見た") };
      const limits = () => ({ maxTurns: 8, capUsd: null, deadlineMs: 600_000 });
      const base = app({ gate: weak, tools, limits });
      return host({ ...base, models: { ...base.models, fetch } }, store).rt;
    };
    const q = { toolNames: ["write", "look"], history: "HISTORY" };
    await open(claudeFetch(scene.before).fetch).ask(ask({ ...q, requestId: "r0", text: "REMEMBER-ME" }));

    const fake = claudeFetch(scene.replies);
    let ops = 0;
    let sent = -1;
    const { sql } = s.storage;
    const storage = {
      ...s.storage,
      sql: {
        exec(query: string, ...p: (string | number | null)[]) {
          if (ops++ === at) {
            sent = fake.bodies.length;
            if (how === "stop") void rt.stop("r1");
            else vi.setSystemTime(Date.now() + 700_000);
          }
          return sql.exec(query, ...p);
        },
      },
    };
    const rt = open(fake.fetch, { ...s, storage });
    const input = ask({ ...q, ...scene.over });
    const r = await rt.ask(input);
    if (sent < 0) break;

    const note = (what: string) => bad.push(`${at}: ${what}`);
    if (r.status !== "ok" && r.error !== `stopped: ${how === "stop" ? "user" : "late"}`) note(`${r.error}`);
    if (r.retriedWith && fake.bodies.length < 3) note("上のモデルを呼ばずに retriedWith");
    expect(await rt.ask(input)).toEqual(r);

    const next = claudeFetch([says("続き")]);
    const after = await open(next.fetch).ask(ask({ ...q, requestId: "r2", now: Date.now() }));
    if (after.answer !== "続き") note(`次の回 ${after.error}`);
    if (r.status === "ok" && r.answer !== "上の答え" && after.renewed) note("会話が切れた");
  }
  expect(bad).toEqual([]);
  expect(at).toBeGreaterThan(50);
  expect(at).toBeLessThan(1000);
}, 60_000);
