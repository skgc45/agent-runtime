import { describe, expect, it, vi } from "vitest";
import {
  app,
  ask,
  calls,
  claudeFetch,
  host,
  says,
  TestGate,
  type TestShape,
  type Told,
  tool,
  UPPER,
} from "./fake.ts";
import type { App } from "../src/index.ts";
import { piTools, REFUSED } from "../src/registry.ts";
import type { LiveRun } from "../src/run.ts";

/** 応答や道具を、合図があるまで待たせる */
function hold() {
  let open = () => {};
  const until = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { until, open: () => open() };
}

/** n 番目の要求の応答だけを待たせる */
function held(replies: Parameters<typeof claudeFetch>[0], n: number) {
  const fake = claudeFetch(replies);
  const gate = hold();
  let seen = 0;
  const arrived = vi.fn();
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (++seen !== n) return fake.fetch(url, init);
    const reply = await fake.fetch(url, init);
    arrived();
    await new Promise<void>((resolve, reject) => {
      const cut = () => reject(new DOMException("aborted", "AbortError"));
      if (init?.signal?.aborted) cut();
      init?.signal?.addEventListener("abort", cut);
      void gate.until.then(resolve);
    });
    return reply;
  };
  return { fake, fetch, arrived, open: gate.open };
}

const using = (fetch: typeof globalThis.fetch, over: Partial<App<TestShape>> = {}) => {
  const base = app({ reserve: false, ...over });
  return host({ ...base, models: { ...base.models, fetch } });
};

describe("途中を知らせる", () => {
  it("終わった道具と、動いている道具の名前を返し、締めたら done になる", async () => {
    const gate = hold();
    const fake = claudeFetch([calls("look"), calls("search", {}, "t2"), says("終わり")]);
    const search = vi.fn(async () => {
      await gate.until;
      return "見つけた";
    });
    const { rt } = using(fake.fetch, {
      tools: { look: tool(async () => "畝は3本"), search: tool(search) },
    });
    expect(await rt.progress("r1")).toBeNull();
    const asked = rt.ask(ask({ toolNames: ["look", "search"] }));
    await vi.waitFor(() => expect(search).toHaveBeenCalled());
    expect(await rt.progress("r1")).toEqual({
      state: "running",
      calls: ["look"],
      doing: ["search"],
    });
    gate.open();
    await asked;
    expect(await rt.progress("r1")).toEqual({ state: "done", calls: [], doing: [] });
  });
});

describe("途中で止める", () => {
  it("応答を待っている間なら、その分の額を残し、頼まれた道具は動かさない", async () => {
    const w = held([calls("look"), calls("write", {}, "t2"), says("届かない")], 2);
    const write = vi.fn(async () => "書いた");
    const told: Told[] = [];
    const { rt, s } = using(w.fetch, {
      tools: { look: tool(async () => "畝"), write: tool(write, { replay: false }) },
      onSettled: async (t) => void told.push(t),
    });
    const asked = rt.ask(ask({ toolNames: ["look", "write"] }));
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    expect(await rt.stop("r1")).toBe(true);
    w.open();
    const r = await asked;
    expect(r).toMatchObject({ status: "error", answer: null, error: "stopped: user" });
    expect(r.calls.map((c) => c.name)).toEqual(["look"]);
    expect(write).not.toHaveBeenCalled();
    expect(w.fake.bodies).toHaveLength(2);
    expect(r.usage).toMatchObject({ turns: 2, inputTokens: 200, reservedUsd: 0 });
    expect(told[0]?.usage).toEqual(r.usage);
    expect(s.rows("select 1 from rt_conversation")).toEqual([]);
  });

  it("最後の答えを書いている間でも、答えを返さず、書き直しもさせない", async () => {
    const w = held([says("だめな語")], 1);
    const { rt } = using(w.fetch);
    const asked = rt.ask(ask({ gate: { forbid: "だめ" } }));
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    await rt.stop("r1");
    w.open();
    expect(await asked).toMatchObject({ status: "error", answer: null, error: "stopped: user" });
    expect(w.fake.bodies).toHaveLength(1);
  });

  it("検査が上限を見ずに書き直しを求めても、続きを書かせない", async () => {
    const w = held([says("一度め"), says("二度め")], 1);
    const { rt } = using(w.fetch, {
      gate: (spec, run, state) => {
        const gate = new TestGate(spec, run, state);
        gate.review = async () => "書き直してください";
        return gate;
      },
    });
    const asked = rt.ask(ask());
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    await rt.stop("r1");
    w.open();
    expect(await asked).toMatchObject({ error: "stopped: user" });
    expect(w.fake.bodies).toHaveLength(1);
  });

  it("降ろす前に始まりかけた道具も動かさない", async () => {
    const write = vi.fn(async () => "書いた");
    const run = { stopped: { reason: "user", message: null } } as LiveRun<TestShape>;
    const { write: made } = piTools({ write: tool(write) }, {
      runs: new Map([[1, run]]),
    } as unknown as Parameters<typeof piTools<TestShape>>[1]);
    const execute = made?.execute as unknown as (args: object, api: object) => Promise<unknown>;
    expect(await execute({}, { conversationId: 1, callId: "t1" })).toEqual({
      output: [{ type: "text", text: REFUSED }],
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("道具の途中なら、その結果まで残し、次の要求を出さない", async () => {
    const gate = hold();
    const fake = claudeFetch([calls("write"), says("届かない")]);
    const write = vi.fn(async () => {
      await gate.until;
      return "書いた";
    });
    const { rt } = using(fake.fetch, { tools: { write: tool(write, { replay: false }) } });
    const asked = rt.ask(ask({ toolNames: ["write"] }));
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    await rt.stop("r1");
    gate.open();
    const r = await asked;
    expect(r).toMatchObject({ status: "error", error: "stopped: user" });
    expect(r.calls.map((c) => c.result)).toEqual(["書いた"]);
    expect(fake.bodies).toHaveLength(1);
  });

  it("止めた回は、上のモデルでやり直さない", async () => {
    const w = held([says("途中")], 1);
    const { rt } = using(w.fetch);
    const asked = rt.ask(ask({ retry: { model: UPPER } }));
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    await rt.stop("r1");
    w.open();
    const r = await asked;
    expect(r.retriedWith).toBeUndefined();
    expect(w.fake.bodies).toHaveLength(1);
  });

  it("前の回を待っている間なら、モデルを呼ばずに締め、前の回と次の回は続く", async () => {
    const w = held([says("一つめ"), says("三つめ")], 1);
    const { rt } = using(w.fetch);
    const first = rt.ask(ask());
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    const second = rt.ask(ask({ requestId: "r2" }));
    await vi.waitFor(async () => expect((await rt.progress("r2"))?.state).toBe("running"));
    expect(await rt.stop("r2")).toBe(true);
    w.open();
    expect((await first).answer).toBe("一つめ");
    expect(await second).toMatchObject({ status: "error", error: "stopped: user" });
    expect((await rt.ask(ask({ requestId: "r3" }))).answer).toBe("三つめ");
    expect(w.fake.bodies).toHaveLength(2);
  });

  it("届く前に止めると、届いたときにモデルを呼ばずに締める", async () => {
    const fake = claudeFetch([says("届かない")]);
    const { rt } = using(fake.fetch);
    expect(await rt.stop("r1")).toBe(true);
    expect(await rt.ask(ask())).toMatchObject({ status: "error", error: "stopped: user" });
    expect(fake.bodies).toHaveLength(0);
  });

  it("会話を要約している間なら、要約の分の額を残し、答えは書かせない", async () => {
    const long = "あ".repeat(120_000);
    const w = held(
      [says("一つめ"), says("二つめ", { input: 960_000, output: 20 }), says("要約"), says("届かない")],
      3,
    );
    const { rt, s } = using(w.fetch, { compaction: true });
    await rt.ask(ask({ text: long }));
    await rt.ask(ask({ requestId: "r2", text: long }));
    const asked = rt.ask(ask({ requestId: "r3" }));
    await vi.waitFor(() => expect(w.arrived).toHaveBeenCalled());
    await rt.stop("r3");
    w.open();
    const r = await asked;
    expect(r).toMatchObject({ status: "error", error: "stopped: user" });
    expect(s.rows("select source from usage_event where run_id = ?", r.runId)[0]).toEqual({
      source: "summary",
    });
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect(w.fake.bodies).toHaveLength(3);
  });

  it("失敗した要求の再試行を待っている間なら、次の要求を出さない", async () => {
    const answered = vi.fn();
    const fetch = vi.fn(async () => {
      answered();
      return new Response('{"type":"error","error":{"type":"overloaded_error","message":"x"}}', {
        status: 529,
      });
    });
    const { rt } = using(fetch as typeof globalThis.fetch);
    const asked = rt.ask(ask());
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 200));
    const sent = fetch.mock.calls.length;
    await rt.stop("r1");
    expect(await asked).toMatchObject({ status: "error", error: "stopped: user" });
    expect(fetch.mock.calls.length).toBe(sent);
  });

  it("締めた回は止めない", async () => {
    const fake = claudeFetch([says("終わり")]);
    const { rt } = using(fake.fetch);
    await rt.ask(ask());
    expect(await rt.stop("r1")).toBe(false);
  });
});
