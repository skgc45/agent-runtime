import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, AskResult, Delegated, ToolScope } from "../src/index.ts";
import { app, ask, BASE, calls, claude, host, never, says, sqlStorage, type TestShape, type Told, tool, UPPER } from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

const task: Delegated<TestShape> = {
  kind: "digest",
  text: "調べて",
  instructions: "調べる係",
  toolNames: ["look", "write", "helper"],
  notes: { left: 5 },
};
type Result = AskResult<TestShape>;
const setup = (over: Partial<App<TestShape>> = {}, toolOver: object = {}) => {
  const results: Result[] = [];
  const helper = tool(async (_, scope: ToolScope<TestShape>) => {
    const r = await scope.delegate(task);
    results.push(r);
    return r.answer ?? `だめ: ${r.error}`;
  }, toolOver);
  const write = vi.fn(async (_: unknown, scope: ToolScope<TestShape>) => {
    scope.markWrote();
    return "書いた";
  });
  const tools = { helper, look: tool(async () => "見た"), write: tool(write, { replay: false }) };
  return { a: app({ tools, ...over }), results, write };
};
const input = ask({ toolNames: ["helper"] });

describe("道具から別の会話に頼む", () => {
  it("別の指示書と道具で走り、答えが道具に返る。会話と問いの控えは残さない", async () => {
    const { a, results } = setup();
    const told: Told[] = [];
    const fake = claude([calls("helper"), calls("look", {}, "c1"), says("調べた"), says("まとめ")]);
    const { rt, s } = host({ ...a, onSettled: async (t) => void told.push(t) });
    const r = await rt.ask(input);
    expect(r).toMatchObject({ status: "ok", answer: "まとめ", calls: [{ name: "helper", result: "調べた" }] });
    expect(results[0]).toMatchObject({ status: "ok", answer: "調べた", calls: [{ name: "look" }] });
    expect(JSON.stringify(fake.bodies[1])).toContain("調べる係");
    expect(JSON.stringify(fake.bodies[1])).not.toContain("いま何をする");
    expect(s.rows("select id from rt_conversation")).toEqual([{ id: "c1" }]);
    expect(s.rows("select text from turn")).toEqual([{ text: "いま何をする" }, { text: "まとめ" }]);

    // 使った分は頼んだ側に入り、二重に数えない
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(results[0]?.usage).toMatchObject({ turns: 2, inputTokens: 200 });
    expect(r.usage).toMatchObject({ turns: 2, inputTokens: 400 });
    expect(told[0]?.usage).toEqual(r.usage);
    expect(s.rows("select * from usage_event")).toHaveLength(4);
  });

  it("1つの道具から並べて頼める", async () => {
    claude([calls("both"), says("A"), says("B"), says("まとめ")]);
    const both = tool(async (_, scope) => {
      const got = await Promise.all([scope.delegate(task), scope.delegate(task)]);
      return got.map((r) => r.answer).sort().join("");
    });
    const r = await host(app({ tools: { both } })).rt.ask(ask({ toolNames: ["both"] }));
    expect(r.calls[0]?.result).toBe("AB");
  });

  it("頼まれた回が書いたら、頼んだ側も上のモデルでやり直さない", async () => {
    const { a, write } = setup();
    claude([calls("helper"), calls("write", {}, "c1"), says("書いた"), { ...says("途中"), stop: "max_tokens" }]);
    const r = await host(a).rt.ask(ask({ ...input, retry: { model: UPPER } }));
    expect(write).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ status: "error" });
    expect(r.retriedWith).toBeUndefined();
  });

  it("頼んだ側の額の上限を、頼まれた回も超えない", async () => {
    claude([says("1往復")]);
    const { costUsd } = (await host().rt.ask(ask())).usage;
    const limits: App<TestShape>["limits"] = (kind) => ({
      maxTurns: 8,
      capUsd: kind === "talk" ? costUsd * 1.5 : null,
      deadlineMs: null,
    });
    const { a, results } = setup({ limits, reserve: false });
    const fake = claude([calls("helper"), calls("look", {}, "c1")]);
    const r = await host(a).rt.ask(input);
    expect(results[0]?.stopReason).toBe("cap");
    expect(r.stopReason).toBe("cap");
    expect(fake.state.hung).toBe(0);
  });

  it.each(["頼んだ道具の途中で落ちたら、同じ続きに合流する", "頼まれた回が先に締まっていたら、走り直さない"])("%s", async (name) => {
    const s = sqlStorage();
    const early = name.startsWith("頼まれた");
    const { a, write } = setup();
    const first = claude([calls("helper"), calls("write", {}, "c1"), ...(early ? [says("調べた")] : [])]);
    const stuck = tool(async (_, scope) => {
      await scope.delegate(task);
      return never;
    });
    void host({ ...a, tools: { ...a.tools, helper: stuck } }, s).rt.ask(input).catch(() => {});
    await vi.waitFor(() => {
      if (early) expect(s.rows("select 1 from rt_run where status = 'done'")).toHaveLength(1);
      else expect(first.state.hung).toBe(1);
    });
    claude(early ? [says("まとめ")] : [says("調べた"), says("まとめ")]);
    const { rt } = host(a, s);
    await vi.waitFor(async () => {
      vi.setSystemTime(Date.now() + 3000);
      await rt.alarm();
      expect(await rt.result("r1")).toMatchObject({ result: { answer: "まとめ", calls: [{ result: "調べた" }] } });
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(s.rows("select 1 from rt_run")).toHaveLength(2);
  });

  it("頼んだ側を止めると、頼まれた回も止まる。落ちて開き直しても続かない", async () => {
    const { a } = setup();
    const s = sqlStorage();
    const fake = claude([calls("helper")]);
    const { rt } = host(a, s);
    void rt.ask(input).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    expect(await rt.stop("r1")).toBe(true);
    expect(s.rows("select halted from rt_run")).toEqual([{ halted: 1 }, { halted: 1 }]);
    const next = claude([]);
    const again = host(a, s).rt;
    await vi.waitFor(async () => {
      await again.alarm();
      expect(s.rows("select 1 from rt_run where status = 'running'")).toEqual([]);
    });
    expect(next.state.hung).toBe(0);
    expect(await again.result("r1")).toMatchObject({ result: { stopReason: "user" } });
  });

  /** at 番目の応答だけ、open するまで返さない */
  const holding = (at: number) => {
    let open = () => {};
    const until = new Promise<void>((r) => (open = r));
    const plain = globalThis.fetch;
    let n = 0;
    vi.stubGlobal("fetch", async (...x: Parameters<typeof fetch>) => {
      const reply = await plain(...x);
      if (++n === at) await until;
      return reply;
    });
    return () => open();
  };
  const running = (s: ReturnType<typeof host>["s"]) => s.rows("select 1 from rt_run where status = 'running'");

  it("頼んだ側を止めると、頼まれた回は送り中の応答までで止まる", async () => {
    const { a, results } = setup();
    const fake = claude([calls("helper"), calls("look", {}, "c1"), says("調べた"), says("まとめ")]);
    const open = holding(2);
    const { rt, s } = host(a);
    const asked = rt.ask(input);
    await vi.waitFor(() => expect(fake.bodies).toHaveLength(2));
    await rt.stop("r1");
    open();
    expect((await asked).stopReason).toBe("user");
    await vi.waitFor(() => expect(running(s)).toEqual([]));
    expect(results[0]?.stopReason).toBe("user");
    expect(fake.bodies).toHaveLength(2);
  });

  it("道具が待たずに返り、頼んだ側が先に締まったら、頼まれた回も止める", async () => {
    const forgetful = tool(async (_, scope) => {
      scope.delegate(task).catch(() => {});
      await vi.waitFor(() => expect(fake.bodies).toHaveLength(2));
      return "待たない";
    });
    const { a } = setup();
    const fake = claude([calls("helper"), calls("look", {}, "c1"), says("まとめ"), says("調べた")]);
    const open = holding(2);
    const { rt, s } = host({ ...a, tools: { ...a.tools, helper: forgetful } });
    await rt.ask(input);
    await vi.waitFor(() => expect(s.rows("select 1 from rt_run where halted = 1")).toHaveLength(1));
    open();
    await vi.waitFor(() => expect(running(s)).toEqual([]));
    expect(fake.bodies).toHaveLength(3);
  });

  it("頼んだ道具が時間切れになったら、頼まれた回も止める", async () => {
    const { a } = setup({}, { timeoutMs: 30 });
    const gate = { open: () => {} };
    const until = new Promise<void>((r) => (gate.open = r));
    const fake = claude([calls("helper"), says("遅い"), says("まとめ")]);
    const plain = globalThis.fetch;
    let n = 0;
    vi.stubGlobal("fetch", async (...x: Parameters<typeof fetch>) => {
      const reply = await plain(...x);
      if (++n === 2) await until;
      return reply;
    });
    const { rt, s } = host(a);
    const r = await rt.ask(input);
    expect(r.failures?.[0]?.name).toBe("helper");
    gate.open();
    await vi.waitFor(() => expect(s.rows("select 1 from rt_run where status = 'running'")).toEqual([]));
    expect(s.rows("select halted from rt_run where parent_run is not null")).toEqual([{ halted: 1 }]);
    expect(fake.bodies).toHaveLength(3);
  });

  it("書く道具からと、頼まれた回からは頼めず、頼まれた回は承認を待てない", async () => {
    const nested = setup();
    claude([calls("helper"), calls("helper", {}, "c1"), says("無理"), says("まとめ")]);
    await host(nested.a).rt.ask(input);
    expect(nested.results[0]?.failures?.[0]?.reason).toContain("さらに頼む");

    claude([calls("helper"), says("まとめ")]);
    const unsafe = setup({}, { replay: false });
    expect((await host(unsafe.a).rt.ask(input)).failures?.[0]?.reason).toContain("replay: true");

    claude([calls("helper"), calls("write", {}, "c1"), says("無理"), says("まとめ")]);
    const held = setup({ beforeTool: async (use) => (use.name === "write" ? { approval: "よいか" } : undefined) });
    await host(held.a).rt.ask(input);
    expect(held.results[0]?.failures?.[0]?.reason).toContain("承認を待てません");
    expect(held.write).not.toHaveBeenCalled();
  });

  it("モデルを替えなければ既定のモデルで走る", async () => {
    const { a } = setup();
    const fake = claude([calls("helper"), says("調べた"), says("まとめ")]);
    await host(a).rt.ask(ask({ ...input, model: UPPER }));
    expect(fake.bodies.map((b) => b.model)).toEqual([UPPER, BASE, UPPER]);
  });
});
