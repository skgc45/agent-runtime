import { Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  app,
  ask,
  calls,
  claude,
  host,
  never,
  says,
  sqlStorage,
  type Store,
  TestGate,
  tool,
  UPPER,
} from "./fake.ts";
import { TOO_LONG } from "../src/ledger.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const logged = () => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  return (event: string) =>
    spy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { event: string; [k: string]: unknown })
      .filter((l) => l.event === event);
};

/** Durable Object と同じく、8MB を超える行を断る */
const limited = (s: Store): Store => ({
  ...s,
  storage: {
    ...s.storage,
    sql: {
      exec(query: string, ...params: (string | number | null)[]) {
        const size = params.reduce<number>((n, p) => n + Buffer.byteLength(String(p)), 0);
        if (size > 8_000_000) throw new Error("string or blob too big: SQLITE_TOOBIG");
        return s.storage.sql.exec(query, ...params);
      },
    },
  },
});

describe("返らない道具", () => {
  const hang = (signals: AbortSignal[], over: object = {}) =>
    tool(
      async (_, scope) => {
        signals.push(scope.signal);
        return never;
      },
      { timeoutMs: 30, ...over },
    );

  it("時間切れを失敗としてモデルに返し、回は続く", async () => {
    const signals: AbortSignal[] = [];
    const fake = claude([calls("look"), says("分かりませんでした")]);
    const { rt } = host(app({ tools: { look: hang(signals) } }));
    const r = await rt.ask(ask({ toolNames: ["look"] }));
    expect(r).toMatchObject({ status: "ok", answer: "分かりませんでした", calls: [] });
    expect(r.failures).toEqual([{ name: "look", reason: "Error: look が 30ms で返らない" }]);
    expect(signals[0]?.aborted).toBe(true);
    expect(JSON.stringify(fake.bodies[1])).toContain("look が 30ms で返らない");
  });

  it("書く道具なら、書いたかもしれないので上のモデルでやり直さない", async () => {
    const cut = { ...says("途中"), stop: "max_tokens" as const };
    const fake = claude([calls("write"), cut]);
    const { rt } = host(app({ tools: { write: hang([], { replay: false }) } }));
    const r = await rt.ask(ask({ toolNames: ["write"], retry: { model: UPPER } }));
    expect(r.retriedWith).toBeUndefined();
    expect(fake.state.hung).toBe(0);
  });

  it("30分で降ろした回は呼んだ側に返り、同じ会話の次の回も始まる", async () => {
    const signals: AbortSignal[] = [];
    claude([calls("look"), says("次の答え")]);
    const { rt } = host(app({ tools: { look: hang(signals, { timeoutMs: 60 * 60_000 }) } }));
    const first = rt.ask(ask({ toolNames: ["look"] }));
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
    await rt.alarm();
    expect(await first).toMatchObject({ status: "error", failures: [] });
    expect(signals[0]?.aborted).toBe(true);
    expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("次の答え");
  });
});

describe("投げた道具", () => {
  const broken = () => {
    throw new Error("DB が落ちた");
  };
  const failures = [{ name: "look", reason: "Error: DB が落ちた" }];

  it("ログと結果に残り、calls には混ざらない", async () => {
    const lines = logged();
    claude([calls("look"), says("はい")]);
    const r = await host(app({ tools: { look: tool(broken) } })).rt.ask(ask({ toolNames: ["look"] }));
    expect(r).toMatchObject({ status: "ok", calls: [], failures });
    expect(lines("agent.tool_failed")).toMatchObject([{ runId: r.runId, ...failures[0] }]);
    expect(lines("agent.run_done")).toMatchObject([{ failed: 1 }]);
  });

  it("落ちて開き直しても残る", async () => {
    const s = sqlStorage();
    const a = app({ tools: { look: tool(broken) } });
    const first = claude([calls("look")]);
    void host(a, s).rt.ask(ask({ toolNames: ["look"] })).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    claude([]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
    expect(await host(a, s).rt.ask(ask({ toolNames: ["look"] }))).toMatchObject({
      calls: [],
      failures,
    });
  });
});

describe("保存の1行に入らない回", () => {
  it("道具の結果を省いて締め、呼んだ側には全部返す", async () => {
    const s = limited(sqlStorage());
    claude([calls("look", {}, "t1"), calls("look", {}, "t2"), calls("look", {}, "t3"), says("答え")]);
    const { rt, abort } = host(app({ tools: { look: tool(async () => "x".repeat(3_000_000)) } }), s);
    const r = await rt.ask(ask({ toolNames: ["look"] }));
    expect(r.calls.map((c) => c.result.length)).toEqual([3_000_000, 3_000_000, 3_000_000]);
    const again = await rt.ask(ask({ toolNames: ["look"] }));
    expect(again).toMatchObject({ status: "ok", answer: "答え" });
    expect(again.calls.map((c) => c.result)).toEqual([TOO_LONG, TOO_LONG, TOO_LONG]);
    expect(abort).not.toHaveBeenCalled();
  });

  it("1つで入らない道具の結果でも、道具は成功のまま続く", async () => {
    const s = limited(sqlStorage());
    claude([calls("look"), says("答え")]);
    const { rt } = host(app({ tools: { look: tool(async () => "x".repeat(9_000_000)) } }), s);
    expect(await rt.ask(ask({ toolNames: ["look"] }))).toMatchObject({ status: "ok", failures: [] });
  });

  it.each([
    ["大きすぎる", "x".repeat(9_000_000)],
    ["JSON にできない", 1n as unknown as string],
  ])("検査が残せない値（%s）を返したら、その回だけ失敗にする", async (_, seen) => {
    claude([says("答え"), says("次")]);
    let bad = true;
    const a = app({
      gate: (spec, run, state) => {
        const gate = new TestGate(spec, run, state);
        const { verdict } = gate;
        gate.verdict = async (end) => {
          const v = await verdict.call(gate, end);
          return bad ? { ...v, extra: { ...v.extra, seen } } : v;
        };
        return gate;
      },
    });
    const { rt, abort } = host(a, limited(sqlStorage()));
    expect((await rt.ask(ask())).error).toBe("答えを確かめられませんでした");
    bad = false;
    expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("次");
    expect(abort).not.toHaveBeenCalled();
  });
});

describe("取り直せない回", () => {
  it("その回だけ締め、別の会話は始められる", async () => {
    const s = sqlStorage();
    const first = claude([]);
    void host(app(), s).rt.ask(ask()).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    const open = Harness.open.bind(Harness);
    vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
      const harness = await open(...args);
      vi.spyOn(harness, "conversation").mockRejectedValueOnce(new Error("控えが読めない"));
      return harness;
    });
    claude([says("別の会話")]);
    const { rt } = host(app(), s);
    expect((await rt.ask(ask({ requestId: "r2", conversationId: "c2" }))).answer).toBe("別の会話");
    expect(await rt.ask(ask())).toMatchObject({ error: "途中で止まりました" });
  });
});

describe("止めたあとに落ちる", () => {
  it("開き直しても続きを走らせず、止めた回として締める", async () => {
    const s = sqlStorage();
    const started = vi.fn();
    const look = tool(async () => {
      started();
      return never;
    });
    claude([calls("look")]);
    const { rt } = host(app({ tools: { look } }), s);
    void rt.ask(ask({ toolNames: ["look"] })).catch(() => {});
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(await rt.stop("r1")).toBe(true);

    const next = claude([says("止めたのに答えた")]);
    const r = await host(app({ tools: { look } }), s).rt.ask(ask({ toolNames: ["look"] }));
    expect(r).toMatchObject({ status: "error", answer: null, error: "stopped: user" });
    expect(started).toHaveBeenCalledTimes(1);
    expect(next.bodies).toHaveLength(0);
  });

  it("モデルに渡す前に止めて落ちた回は、聞き直されても走らない", async () => {
    const s = sqlStorage();
    const first = claude([]);
    const { rt } = host(app(), s);
    void rt.ask(ask()).catch(() => {});
    void rt.ask(ask({ requestId: "r2" })).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    await vi.waitFor(async () => expect(await rt.progress("r2")).not.toBeNull());
    await rt.stop("r2");
    const next = claude([]);
    const again = await host(app(), s).rt.ask(ask({ requestId: "r2" }));
    expect(again).toMatchObject({ status: "error", error: "途中で止まりました" });
    expect(next.bodies).toHaveLength(0);
  });
});
