import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, End } from "../src/index.ts";
import {
  app,
  ask,
  calls,
  claude,
  claudeFetch,
  host,
  never,
  says,
  sqlStorage,
  TestGate,
  type TestShape,
  tool,
  UPPER,
} from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => vi.useRealTimers());

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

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

describe("やり直しの準備中", () => {
  /** 2回目に読む history を、合図まで返さない */
  const slow = () => {
    let reads = 0;
    let open = () => {};
    const reading = vi.fn();
    const history = async () => {
      if (reads++ === 0) return "前";
      reading();
      await new Promise<void>((done) => (open = done));
      return "前";
    };
    return { history, reading, open: () => open() };
  };
  const look = tool(async () => "見た");

  it.each([
    ["止められた", async (rt: ReturnType<typeof host>["rt"]) => void (await rt.stop("r1"))],
    ["時間を過ぎた", async () => void pass(2000)],
  ])("%sら、上のモデルを呼ばず、1回目の答えと道具の記録で締める", async (_, cut) => {
    const fake = claude([calls("look"), says("弱い答え"), says("次")]);
    const h = slow();
    const limits = () => ({ maxTurns: 8, capUsd: null, deadlineMs: 1000 });
    const { rt } = host(app({ gate: weak, tools: { look }, limits }));
    const base = { toolNames: ["look"], text: "REMEMBER-ME" };
    const asked = rt.ask(ask({ ...base, retry: { model: UPPER }, history: h.history }));
    await vi.waitFor(() => expect(h.reading).toHaveBeenCalled());
    await cut(rt);
    h.open();
    const r = await asked;
    expect(r).toMatchObject({ status: "ok", answer: "弱い答え", calls: [{ name: "look" }] });
    expect(r.retriedWith).toBeUndefined();
    expect(fake.bodies).toHaveLength(2);
    expect((await rt.ask(ask({ ...base, requestId: "r2" }))).renewed).toBe(false);
    expect(JSON.stringify(fake.bodies[2])).toContain("REMEMBER-ME");
  });

  it("落ちても、1回目の答えのあとに会話が続く", async () => {
    const s = sqlStorage();
    const a = app({ gate: weak });
    claude([says("弱い答え")]);
    const h = slow();
    void host(a, s)
      .rt.ask(ask({ retry: { model: UPPER }, history: h.history }))
      .catch(() => {});
    await vi.waitFor(() => expect(h.reading).toHaveBeenCalled());
    claude([says("次")]);
    const { rt } = host(a, s);
    expect(await rt.ask(ask())).toMatchObject({ status: "ok", answer: "弱い答え" });
    expect((await rt.ask(ask({ requestId: "r2" }))).renewed).toBe(false);
  });

  it("1回目が失敗なら、止めても会話は続けない", async () => {
    claude([{ ...says("途中"), stop: "max_tokens" as const }, says("次")]);
    const h = slow();
    const { rt } = host();
    const asked = rt.ask(ask({ retry: { model: UPPER }, history: h.history }));
    await vi.waitFor(() => expect(h.reading).toHaveBeenCalled());
    await rt.stop("r1");
    h.open();
    expect(await asked).toMatchObject({ status: "error", error: "stop: length" });
    expect((await rt.ask(ask({ requestId: "r2" }))).renewed).toBe(true);
  });
});

describe("やり直しを送る直前", () => {
  const look = tool(async () => "見た");
  const base = { toolNames: ["look"], text: "REMEMBER-ME" };
  const first = { status: "ok", answer: "弱い答え", calls: [{ name: "look", result: "見た" }] };

  it("準備中に止めて、締める前に落ちても、1回目の答えと会話が残る", async () => {
    const s = sqlStorage();
    const a = app({ gate: weak, tools: { look } });
    claude([calls("look"), says("弱い答え")]);
    let reads = 0;
    const reading = vi.fn();
    const history = async () => {
      if (reads++ === 0) return "前";
      reading();
      return never;
    };
    const dying = host(a, s);
    void dying.rt.ask(ask({ ...base, retry: { model: UPPER }, history })).catch(() => {});
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    await dying.rt.stop("r1");
    claude([says("次")]);
    const { rt } = host(a, s);
    expect(await rt.ask(ask(base))).toMatchObject(first);
    expect((await rt.ask(ask({ ...base, requestId: "r2" }))).renewed).toBe(false);
  });

  /** やり直しの控えを書いたところから先、保存が返らない */
  const dieAfterBeginRetry = (s: ReturnType<typeof sqlStorage>) => {
    let dead = false;
    const storage = {
      ...s.storage,
      async transaction<T>(fn: () => Promise<T>): Promise<T> {
        if (dead) return never;
        const out = await s.storage.transaction(fn);
        dead = s.rows("select 1 from rt_run where attempt = 2").length > 0;
        return out;
      },
    };
    return { s: { ...s, storage }, dead: () => dead };
  };

  it("控えを書いたあと送る前に落ちても、1回目の答えと道具の記録で締める", async () => {
    const s = sqlStorage();
    const a = app({ gate: weak, tools: { look } });
    claude([calls("look"), says("弱い答え")]);
    const dying = dieAfterBeginRetry(s);
    void host(a, dying.s).rt.ask(ask({ ...base, retry: { model: UPPER } })).catch(() => {});
    await vi.waitFor(() => expect(dying.dead()).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    const fake = claude([says("次")]);
    const { rt } = host(a, s);
    const r = await rt.ask(ask(base));
    expect(r).toMatchObject(first);
    expect(r.retriedWith).toBeUndefined();
    expect(fake.bodies).toHaveLength(0);
    expect((await rt.ask(ask({ ...base, requestId: "r2" }))).renewed).toBe(false);
    expect(JSON.stringify(fake.bodies[0])).toContain("REMEMBER-ME");
  });

  it("渡したあと要求を出す前に時間を過ぎても、1回目の答えと会話が残る", async () => {
    const s = sqlStorage();
    const fake = claude([calls("look"), says("弱い答え"), says("次")]);
    const exec = s.storage.sql.exec;
    let passed = false;
    s.storage.sql.exec = (q, ...p) => {
      const out = exec(q, ...p);
      if (!passed && q.includes("into rt_conversation") && s.rows("select 1 from rt_run where attempt = 2").length > 0) {
        passed = true;
        pass(20_000);
      }
      return out;
    };
    const limits = () => ({ maxTurns: 8, capUsd: null, deadlineMs: 10_000 });
    const { rt } = host(app({ gate: weak, tools: { look }, limits }), s);
    const r = await rt.ask(ask({ ...base, retry: { model: UPPER } }));
    expect(passed).toBe(true);
    expect(r).toMatchObject(first);
    expect(r.retriedWith).toBeUndefined();
    expect((await rt.ask(ask({ ...base, requestId: "r2" }))).renewed).toBe(false);
    expect(fake.bodies).toHaveLength(3);
  });

  it("やり直しが届いたら、1回目の道具の記録は残さない", async () => {
    const s = sqlStorage();
    const cut = { ...says("途中"), stop: "max_tokens" as const };
    claude([calls("look"), cut, says("上の答え")]);
    const { rt } = host(app({ tools: { look } }), s);
    const r = await rt.ask(ask({ ...base, retry: { model: UPPER } }));
    expect(r).toMatchObject({ answer: "上の答え", retriedWith: UPPER, calls: [] });
    expect(s.rows("select * from rt_call")).toEqual([]);
  });
});

describe("会話の要約の上限", () => {
  const long = "あ".repeat(120_000);
  /** 3つめの回で要約が要る会話 */
  const grown = async (summary: typeof fetch, over: Partial<App<TestShape>>) => {
    const fake = claudeFetch([says("一つめ"), says("二つめ", { input: 960_000, output: 20 })]);
    let sent = 0;
    const base = app({ compaction: true, ...over });
    const made = host({
      ...base,
      models: {
        ...base.models,
        fetch: (...a) => (++sent <= 2 ? fake.fetch(...a) : summary(...a)),
      },
    });
    await made.rt.ask(ask({ text: long }));
    await made.rt.ask(ask({ requestId: "r2", text: long }));
    return made;
  };

  it("再試行を待つ間に時間を過ぎたら、もう送らず late で締める", async () => {
    const summary = vi.fn(async () => {
      pass(120_000);
      return new Response('{"type":"error","error":{"type":"overloaded_error","message":"x"}}', {
        status: 529,
        headers: { "x-should-retry": "false" },
      });
    });
    const { rt } = await grown(summary as typeof fetch, {
      limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: 60_000 }),
    });
    let done = false;
    const asked = rt.ask(ask({ requestId: "r3" })).finally(() => {
      done = true;
    });
    for (let i = 0; i < 200 && !done; i++) {
      await new Promise((r) => setTimeout(r, 5));
      pass(1000);
      await rt.alarm();
    }
    expect((await asked).error).toBe("stopped: late");
    expect(summary).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["送る前の確認", 2],
    ["鍵を読むとき", 3],
  ])("%sで利用額の上限に断られたら、spend で締める", async (_, from) => {
    let asked = 0;
    let watching = false;
    const summary = vi.fn(() => never);
    const { rt } = await grown(summary as unknown as typeof fetch, {
      spend: {
        block: async () =>
          watching && ++asked >= from ? { status: "capped", message: "今月の上限" } : null,
        roomForRetry: async () => true,
      },
    });
    watching = true;
    expect((await rt.ask(ask({ requestId: "r3" }))).error).toBe("stopped: spend 今月の上限");
    expect(summary).not.toHaveBeenCalled();
  });
});

it("要約が途中で切れても、要約が要ることになった元の失敗を検査に渡す", async () => {
  const long = "あ".repeat(120_000);
  const fake = claudeFetch([
    says("一つめ"),
    says("二つめ"),
    { ...says("要約"), stop: "max_tokens" as const },
  ]);
  let sent = 0;
  const ends: End[] = [];
  const gate: App<TestShape>["gate"] = (spec, run, state) => {
    const g = new TestGate(spec, run, state);
    const verdict = g.verdict.bind(g);
    g.verdict = (end) => {
      ends.push(end);
      return verdict(end);
    };
    return g;
  };
  const base = app({ compaction: true, gate });
  const { rt } = host({
    ...base,
    models: {
      ...base.models,
      fetch: async (...a) =>
        ++sent === 3
          ? new Response(
              '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 300000 tokens > 200000 maximum"}}',
              { status: 400 },
            )
          : fake.fetch(...a),
    },
  });
  await rt.ask(ask({ text: long }));
  await rt.ask(ask({ requestId: "r2", text: long }));
  await rt.ask(ask({ requestId: "r3" }));
  expect(ends.at(-1)).toMatchObject({
    kind: "failed",
    modelError: expect.stringContaining("prompt is too long"),
  });
});
