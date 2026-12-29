import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitedMs } from "../src/approval.ts";
import type { App, ToolUse } from "../src/index.ts";
import { app, ask, calls, claude, host, says, sqlStorage, type TestShape, tool } from "./fake.ts";

const HOUR = 60 * 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

const asking = (over: Partial<App<TestShape>> = {}) => {
  const write = vi.fn(async (input: unknown) => `書いた ${JSON.stringify(input)}`);
  const beforeTool = vi.fn(async (use: ToolUse) => (use.name === "write" ? { approval: "書いてよいか" } : undefined));
  const a = app({
    tools: { write: tool(write, { replay: false }), look: tool(async () => "見た") },
    beforeTool,
    ...over,
  });
  return { a, write, beforeTool };
};
const input = ask({ toolNames: ["write", "look"] });
type Rt = ReturnType<typeof host>["rt"];
const waiting = (rt: Rt) => vi.waitFor(async () => expect(await rt.approvals("r1")).toHaveLength(1));

describe("承認を待つ", () => {
  it("承認するまで走らせず、承認すると走って締まる", async () => {
    const { a, write, beforeTool } = asking();
    claude([calls("write", { q: "畝" }), says("済み")]);
    const { rt, s } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    const [approval] = await rt.approvals();
    expect(approval).toMatchObject({
      requestId: "r1",
      callId: "t1",
      name: "write",
      input: { q: "畝" },
      reason: "書いてよいか",
    });
    expect(approval && approval.expiresAt - approval.askedAt).toBe(24 * HOUR);
    const { input: _, ...shown } = approval!;
    expect(await rt.progress("r1")).toEqual({ state: "running", calls: [], doing: [], approvals: [shown] });
    expect(write).not.toHaveBeenCalled();
    // 待っているだけの間は、60秒ごとに起こさない
    await vi.waitFor(() => expect(s.alarm()).toBe(approval?.expiresAt));

    expect(await rt.decide("r1", "t1", { approve: true })).toBe(true);
    expect(await asked).toMatchObject({ status: "ok", answer: "済み", refused: 0 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(beforeTool).toHaveBeenCalledTimes(2);
    expect(await rt.approvals()).toEqual([]);
    expect(await rt.decide("r1", "t1", { approve: true })).toBe(false);
  });

  it("断ると、理由が断りとしてモデルに渡る", async () => {
    const { a, write } = asking();
    const fake = claude([calls("write"), says("やめます")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    await rt.decide("r1", "t1", { approve: false, reason: "雨だから" });
    expect(await asked).toMatchObject({ status: "ok", refused: 1, calls: [{ result: '{"refused":"雨だから"}' }] });
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.bodies[1])).toContain("雨だから");
  });

  it("期限を過ぎたら断りになり、そのあとの承認は効かない", async () => {
    const { a, write } = asking({ approvalTtlMs: HOUR });
    claude([calls("write"), says("やめます")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    vi.setSystemTime(Date.now() + HOUR);
    expect(await rt.decide("r1", "t1", { approve: true })).toBe(false);
    await rt.alarm();
    const r = await asked;
    expect(r.calls[0]?.result).toContain("期限を過ぎました");
    expect(write).not.toHaveBeenCalled();
  });

  it("待っている間に落ちても、開き直して承認すれば続きから締まる。月をまたいでもよい", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 30, 10, 0, 0));
    const { a, write } = asking();
    const s = sqlStorage();
    claude([calls("write", { q: "畝" }), says("済み")]);
    const early = host(a, s).rt;
    void early.ask(input).catch(() => {});
    await waiting(early);
    vi.setSystemTime(Date.now() + 10 * HOUR);
    const { rt } = host(a, s);
    expect((await rt.result("r1")).state).toBe("running");
    await rt.alarm();
    expect(await rt.decide("r1", "t1", { approve: true })).toBe(true);
    await vi.waitFor(async () => expect(await rt.result("r1")).toMatchObject({ result: { answer: "済み" } }));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("決めた直後に落ちて合図が届かなくても、開き直せば走る", async () => {
    const { a, write } = asking();
    const s = sqlStorage();
    claude([calls("write"), says("済み")]);
    void host(a, s).rt.ask(input).catch(() => {});
    await vi.waitFor(() => expect(s.rows("select 1 from rt_approval")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    s.exec(`update rt_approval set decision = 1, decided_at = ${Date.now()}`);
    const { rt } = host(a, s);
    await vi.waitFor(async () => expect(await rt.result("r1")).toMatchObject({ result: { answer: "済み" } }));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("待った時間は、回と、列の後ろの回の時間の上限に数えない", async () => {
    const { a } = asking({ limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: 60_000 }) });
    claude([calls("write"), says("済み"), says("次")]);
    const { rt } = host(a);
    const first = rt.ask(input);
    await waiting(rt);
    const second = rt.ask(ask({ requestId: "r2", toolNames: ["write", "look"] }));
    await vi.waitFor(async () => expect((await rt.result("r2")).state).toBe("running"));
    vi.setSystemTime(Date.now() + 5 * HOUR);
    await rt.alarm();
    await rt.decide("r1", "t1", { approve: true });
    expect((await first).answer).toBe("済み");
    expect((await second).answer).toBe("次");
  });

  it("待っている間に止めると、走らせずに締まる", async () => {
    const { a, write } = asking();
    claude([calls("write")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    expect(await rt.stop("r1")).toBe(true);
    expect(await asked).toMatchObject({ status: "error", stopReason: "user" });
    expect(await rt.approvals()).toEqual([]);
    expect(await rt.decide("r1", "t1", { approve: true })).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("決めないまま止めた承認待ちは、次の回の時間の上限を延ばさない", async () => {
    const { a } = asking({ limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: 60_000 }) });
    a.tools["look"] = tool(async () => {
      vi.setSystemTime(Date.now() + HOUR);
      return "見た";
    });
    claude([calls("write"), calls("look"), says("遅い")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    await rt.stop("r1");
    await asked;
    expect(await rt.ask(ask({ requestId: "r2", toolNames: ["look"] }))).toMatchObject({ stopReason: "late" });
  });

  it("同時に頼まれた道具は、1つずつ決められる", async () => {
    const { a, write } = asking();
    claude([
      { blocks: [...calls("write", { q: "a" }, "t1").blocks, ...calls("write", { q: "b" }, "t2").blocks] },
      says("済み"),
    ]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await vi.waitFor(async () => expect(await rt.approvals()).toHaveLength(2));
    await rt.decide("r1", "t2", { approve: false });
    await rt.decide("r1", "t1", { approve: true });
    const r = await asked;
    expect(r).toMatchObject({ status: "ok", refused: 1 });
    expect(write.mock.calls.map(([i]) => i)).toEqual([{ q: "a" }]);
  });

  it("承認のあとに beforeTool が断れば、走らせない", async () => {
    let allowed = true;
    const { a, write } = asking({
      beforeTool: async () => (allowed ? { approval: "よいか" } : "権限が無くなりました"),
    });
    claude([calls("write"), says("やめます")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    allowed = false;
    await rt.decide("r1", "t1", { approve: true });
    expect((await asked).calls[0]?.result).toContain("権限が無くなりました");
    expect(write).not.toHaveBeenCalled();
  });

  it("読む道具では待てず、道具の失敗になる", async () => {
    claude([calls("look"), says("はい")]);
    const { a } = asking({ beforeTool: async () => ({ approval: "よいか" }) });
    const r = await host(a).rt.ask(input);
    expect(r.failures?.[0]?.reason).toContain("replay: false の道具だけ");
  });
});

describe("入力を書き換える", () => {
  it.each([true, false])("書き換えた入力で走り、控えと afterTool にも入る (replay: %s)", async (replay) => {
    const run = vi.fn(async (_: unknown) => "済み");
    const seen: unknown[] = [];
    const fake = claude([calls("t", { q: "元" }), says("はい")]);
    const a = app({
      tools: { t: tool(run, { replay }) },
      beforeTool: async () => ({ input: { q: "替えた" } }),
      afterTool: async (use) => void seen.push(use.input),
    });
    const r = await host(a).rt.ask(ask({ toolNames: ["t"] }));
    expect(run.mock.calls[0]?.[0]).toEqual({ q: "替えた" });
    expect(seen).toEqual([{ q: "替えた" }]);
    expect(r.calls).toEqual([{ name: "t", input: { q: "替えた" }, result: "済み" }]);
    expect(JSON.stringify(fake.bodies[1]?.messages)).toContain("元");
  });

  it.each([true, false])("形の違う入力なら走らせず、道具の失敗にする (replay: %s)", async (replay) => {
    const run = vi.fn(async () => "済み");
    claude([calls("t"), says("はい")]);
    const a = app({ tools: { t: tool(run, { replay }) }, beforeTool: async () => ({ input: { q: 1 } }) });
    const r = await host(a).rt.ask(ask({ toolNames: ["t"] }));
    expect(run).not.toHaveBeenCalled();
    expect(r.failures?.[0]?.reason).toContain("入力の形が違います");
  });

  it("承認されるのは書き換えた入力で、承認のあとに替えられない", async () => {
    let n = 0;
    const { a, write } = asking({ beforeTool: async () => ({ input: { q: `案${++n}` }, approval: "よいか" }) });
    claude([calls("write", { q: "元" }), says("済み")]);
    const { rt } = host(a);
    const asked = rt.ask(input);
    await waiting(rt);
    expect((await rt.approvals())[0]?.input).toEqual({ q: "案1" });
    await rt.decide("r1", "t1", { approve: true });
    await asked;
    expect(write.mock.calls[0]?.[0]).toEqual({ q: "案1" });
  });
});

it("並んで待った区間は1度だけ数え、期限の先は数えない", () => {
  const span = (from: number, to: number | null, expires = 100) => ({ from, to, expires });
  expect(waitedMs([span(10, 30), span(20, 40), span(50, null)], 0, 60)).toBe(40);
  expect(waitedMs([span(10, null, 20)], 0, 60)).toBe(10);
  expect(waitedMs([span(10, 30)], 25, 60)).toBe(5);
});
