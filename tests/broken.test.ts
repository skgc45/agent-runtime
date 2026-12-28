import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, ask, calls, claude, host, says, sqlStorage, tool } from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("1つの回の控えが読めない", () => {
  const tools = { look: tool(async () => "見た") };

  it("走りかけの道具の入力なら、その回は続きから締まり、ほかの会話も答える", async () => {
    const s = sqlStorage();
    const first = claude([calls("look")]);
    void host(app({ tools }), s).rt.ask(ask({ toolNames: ["look"] })).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    s.exec("update rt_call set input_json = '{'");
    claude([says("答え"), says("答え")]);
    const { rt } = host(app({ tools }), s);
    const resumed = rt.ask(ask({ toolNames: ["look"] }));
    let done = false;
    void resumed.finally(() => (done = true));
    for (let i = 0; i < 40 && !done; i++) {
      await new Promise((r) => setTimeout(r, 5));
      vi.setSystemTime(Date.now() + 2000);
      await rt.alarm();
    }
    const other = await rt.ask(ask({ conversationId: "c2", requestId: "r2" }));
    expect(other.answer).toBe("答え");
    expect(await resumed).toMatchObject({
      status: "ok",
      calls: [{ name: "look", input: null, result: "見た" }],
    });
  });

  it("届けていない結果なら、アラームを落とさず、ほかの通知は届く", async () => {
    const s = sqlStorage();
    claude([says("一"), says("二")]);
    const failing = host(app({ onSettled: async () => Promise.reject(new Error("届かない")) }), s).rt;
    const broken = await failing.ask(ask());
    const fine = await failing.ask(ask({ conversationId: "c2", requestId: "r2" }));
    s.exec(`update rt_run set result_json = '{' where run_id = '${broken.runId}'`);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const onSettled = vi.fn(async () => {});
    await host(app({ onSettled }), s).rt.alarm();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ runId: fine.runId }));
  });
});
