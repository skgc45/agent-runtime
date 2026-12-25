import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Limits } from "../src/index.ts";
import {
  app,
  ask,
  BASE,
  calls,
  claude,
  claudeFetch,
  host,
  never,
  says,
  sqlStorage,
  TestGate,
  tool,
  UPPER,
} from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => vi.useRealTimers());

const limits = (over: Partial<Limits>) => () => ({
  maxTurns: 8,
  capUsd: null,
  deadlineMs: null,
  ...over,
});
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const spent = { model: BASE, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 5 };

describe("要求の直前の上限", () => {
  it("道具の間に時間を過ぎたら、次の要求を出さない", async () => {
    const fake = claude([calls("look"), says("過ぎたあとの答え")]);
    const look = tool(async () => {
      pass(2000);
      return "x";
    });
    const { rt } = host(app({ tools: { look }, limits: limits({ deadlineMs: 1000 }) }));
    const r = await rt.ask(ask({ toolNames: ["look"] }));
    expect(r).toMatchObject({ status: "error", error: "stopped: late" });
    expect(r.calls).toHaveLength(1);
    expect(fake.bodies).toHaveLength(1);
  });

  it("道具の中で使った分で額を超えたら、次の要求を出さない", async () => {
    const fake = claude([calls("look"), says("超えたあとの答え")]);
    const look = tool(async (_, scope) => {
      await scope.addUsage(spent);
      return "x";
    });
    const { rt } = host(app({ tools: { look }, limits: limits({ capUsd: 1 }) }));
    expect((await rt.ask(ask({ toolNames: ["look"] }))).error).toBe("stopped: cap");
    expect(fake.bodies).toHaveLength(1);
  });

  it("列で待つ間に時間を過ぎた回は、1本も出さない", async () => {
    const fake = claude([calls("look"), says("一つめ")]);
    const look = tool(async () => {
      pass(2000);
      return "x";
    });
    const { rt } = host(app({ tools: { look }, limits: limits({ deadlineMs: 1000 }) }));
    const first = rt.ask(ask({ toolNames: ["look"] }));
    const second = rt.ask(ask({ requestId: "r2", toolNames: ["look"] }));
    await first;
    expect((await second).error).toBe("stopped: late");
    expect(fake.bodies).toHaveLength(1);
  });

  it("列で待つ間に時間を過ぎた回が、会話の文脈を消さない", async () => {
    const fake = claude([says("一つめ"), says("三つめ")]);
    const { rt } = host(app({ limits: limits({ deadlineMs: 10_000 }) }));
    await rt.ask(ask({ text: "REMEMBER-ME" }));
    const late = await rt.ask(ask({ requestId: "r2", now: Date.now() - 20_000 }));
    expect(late.error).toBe("stopped: late");
    expect((await rt.ask(ask({ requestId: "r3" }))).renewed).toBe(false);
    expect(fake.bodies).toHaveLength(2);
    expect(JSON.stringify(fake.bodies[1])).toContain("REMEMBER-ME");
  });

  it("別のモデルで聞いた回が送る前に止まっても、元の会話の文脈を消さない", async () => {
    const fake = claude([says("一つめ"), says("三つめ")]);
    const { rt } = host(app({ limits: limits({ deadlineMs: 10_000 }) }));
    await rt.ask(ask({ text: "REMEMBER-ME" }));
    await rt.ask(ask({ requestId: "r2", model: UPPER, now: Date.now() - 20_000 }));
    await rt.ask(ask({ requestId: "r3" }));
    expect(JSON.stringify(fake.bodies[1])).toContain("REMEMBER-ME");
  });

  it("アプリが許したやり直しの1本目の途中で落ちても、額では止めずに続ける", async () => {
    const s = sqlStorage();
    const a = app({ limits: limits({ capUsd: 0.05 }) });
    const input = ask({ retry: { model: UPPER } });
    const first = claude([{ ...says("途中"), stop: "max_tokens" as const }]);
    void host(a, s).rt.ask(input).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    claude([says("上の答え")]);
    const { rt } = host(a, s);
    let done = false;
    const asked = rt.ask(input).finally(() => {
      done = true;
    });
    for (let i = 0; i < 200 && !done; i++) {
      await rt.alarm();
      await new Promise((r) => setTimeout(r, 5));
      pass(1000);
    }
    expect(await asked).toMatchObject({ status: "ok", answer: "上の答え", retriedWith: UPPER });
  });

  it("上限を確かめている間に止めても、止めたことが消えない", async () => {
    const fake = claude([calls("look"), says("届かない")]);
    let stop = () => {};
    let asked = 0;
    const { rt } = host(
      app({
        tools: { look: tool(async () => "x") },
        spend: {
          // 1: 始め 2: 鍵 3: 応答のあと
          block: async () => {
            if (++asked === 3) {
              stop();
              await new Promise((r) => setTimeout(r, 20));
            }
            return null;
          },
          roomForRetry: async () => true,
        },
      }),
    );
    stop = () => void rt.stop("r1");
    const r = await rt.ask(ask({ toolNames: ["look"] }));
    expect(r.error).toBe("stopped: user");
    expect(fake.bodies).toHaveLength(1);
  });

  it("アプリが許したやり直しの1本目は、額の上限を超えていても出す", async () => {
    const cut = { ...says("途中"), stop: "max_tokens" as const };
    const fake = claude([cut, says("やり直した答え")]);
    const { rt } = host(app({ limits: limits({ capUsd: 0.00001 }) }));
    const r = await rt.ask(ask({ retry: { model: UPPER } }));
    expect(r).toMatchObject({ status: "ok", answer: "やり直した答え" });
    expect(fake.bodies).toHaveLength(2);
  });
});

it("失敗した要求は、往復に数えない", async () => {
  const fake = claudeFetch([calls("look"), says("答え")]);
  let n = 0;
  const flaky: typeof fetch = async (...a) =>
    n++ === 0
      ? new Response('{"type":"error","error":{"type":"overloaded_error","message":"x"}}', {
          status: 529,
          headers: { "x-should-retry": "false" },
        })
      : fake.fetch(...a);
  const base = app({ tools: { look: tool(async () => "x") }, limits: limits({ maxTurns: 2 }) });
  const { rt } = host({ ...base, models: { ...base.models, fetch: flaky } });
  let done = false;
  const asked = rt.ask(ask({ toolNames: ["look"] })).finally(() => {
    done = true;
  });
  for (let i = 0; i < 200 && !done; i++) {
    await new Promise((r) => setTimeout(r, 5));
    pass(1000);
    await rt.alarm();
  }
  const r = await asked;
  expect(r).toMatchObject({ status: "ok", answer: "答え" });
  expect(r.usage.turns).toBe(2);
});

it("締める前に落ちた回を開いたら、また落ちても起きるように60秒の見張りを置く", async () => {
  const s = sqlStorage();
  const judging = vi.fn();
  const a = app({
    gate: (spec, run, state) =>
      Object.assign(new TestGate(spec, run, state), {
        verdict: () => {
          judging();
          return never;
        },
      }),
  });
  claude([says("答え")]);
  void host(a, s).rt.ask(ask()).catch(() => {});
  await vi.waitFor(() => expect(judging).toHaveBeenCalledTimes(1));
  await s.storage.deleteAlarm();
  await host(a, s).rt.status();
  expect(s.alarm()).toBe(Date.now() + 60_000);
});

it("月を切り替えている途中で消しても、回を始めない", async () => {
  for (let ticks = 0; ticks < 120; ticks += 4) {
    vi.setSystemTime(Date.UTC(2026, 10, 23));
    const fake = claude([says("11月"), says("消したあとの答え")]);
    const { rt, s } = host();
    await rt.ask(ask());
    vi.setSystemTime(Date.UTC(2026, 11, 10));
    const ended = Promise.allSettled([rt.ask(ask({ requestId: "r2" }))]);
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    const sent = fake.bodies.length;
    await rt.destroy();
    await ended;
    expect(fake.bodies.length).toBe(sent);
    expect(s.tables()).toEqual([]);
  }
});
