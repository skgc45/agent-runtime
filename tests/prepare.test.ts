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
