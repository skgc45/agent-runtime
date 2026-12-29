import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, ask, calls, claude, host, says, tool, UPPER } from "./fake.ts";

// 日本時間で 2026-12-01 08:30。UTC ではまだ11月
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 30, 23, 30) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("控えを読む", () => {
  it("会話の問いと答えを古い順で、前のページへたどって読める", async () => {
    claude([says("一"), says("二"), says("ほか"), says("三")]);
    const { rt } = host();
    await rt.ask(ask({ requestId: "a", text: "1" }));
    await rt.ask(ask({ requestId: "b", text: "2" }));
    await rt.ask(ask({ requestId: "x", conversationId: "c2" }));
    await rt.ask(ask({ requestId: "c", text: "3" }));
    const last = await rt.turns("c1", { limit: 3 });
    expect(last.map((t) => [t.role, t.text, t.requestId])).toEqual([
      ["assistant", "二", "b"],
      ["user", "3", "c"],
      ["assistant", "三", "c"],
    ]);
    const before = await rt.turns("c1", { before: last[0]!.seq });
    expect(before.map((t) => t.text)).toEqual(["1", "一", "2"]);
    expect(await rt.turns("無い")).toEqual([]);
  });

  it("回を新しい順に、会話・種類・時刻で絞って読める。消した会話は出ない", async () => {
    claude([says("一"), calls("helper"), says("調べた"), says("二")]);
    const helper = tool(async (_, scope) => {
      const r = await scope.delegate({ kind: "digest", text: "x", instructions: "係", toolNames: [], notes: { left: 1 } });
      return r.answer ?? "";
    });
    const { rt } = host(app({ tools: { helper } }));
    const a = await rt.ask(ask({ requestId: "a" }));
    const later = Date.now() + 60_000;
    vi.setSystemTime(later);
    const b = await rt.ask(ask({ requestId: "b", conversationId: "c2", toolNames: ["helper"] }));

    expect((await rt.runs({ kind: "talk" })).map((r) => r.requestId)).toEqual(["b", "a"]);
    expect(await rt.runs({ conversationId: "c1" })).toEqual([
      expect.objectContaining({ requestId: "a", runId: a.runId, kind: "talk", state: "done", result: a }),
    ]);
    expect(await rt.runs({ kind: "digest" })).toEqual([expect.objectContaining({ parentRunId: b.runId })]);
    expect((await rt.runs({ since: later })).map((r) => r.kind).sort()).toEqual(["digest", "talk"]);
    expect(await rt.runs({ limit: 1 })).toHaveLength(1);
    await rt.forget("c2");
    expect((await rt.runs()).map((r) => r.requestId)).toEqual(["a"]);
  });

  it("締めた時刻で絞ると、走っている回を除いて、締めた順で返る", async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const wait = tool(async () => {
      await gate;
      return "済み";
    });
    const fake = claude([says("前"), calls("wait"), says("短い"), says("長い")]);
    const { rt } = host(app({ tools: { wait } }));
    await rt.ask(ask({ requestId: "before", conversationId: "c0" }));
    const from = Date.now() + 1000;
    vi.setSystemTime(from);
    const long = rt.ask(ask({ requestId: "long", conversationId: "c1", toolNames: ["wait"] }));
    await vi.waitFor(() => expect(fake.bodies).toHaveLength(2));
    vi.setSystemTime(from + 1000);
    await rt.ask(ask({ requestId: "short", conversationId: "c2" }));
    expect((await rt.runs({ finishedSince: from })).map((r) => r.requestId)).toEqual(["short"]);
    vi.setSystemTime(from + 2000);
    open();
    await long;
    expect((await rt.runs()).map((r) => r.requestId)).toEqual(["short", "long", "before"]);
    expect((await rt.runs({ finishedSince: from })).map((r) => r.requestId)).toEqual(["long", "short"]);
    expect(await rt.runs({ finishedSince: from, limit: 1 })).toHaveLength(1);
    expect(await rt.runs({ finishedSince: from + 2001 })).toEqual([]);
  });

  it("走っている回と、結果を消した回も見分けられる", async () => {
    const fake = claude([says("一")]);
    const { rt } = host(app({ keepTurns: false }));
    await rt.ask(ask({ requestId: "a" }));
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await rt.alarm();
    void rt.ask(ask({ requestId: "b" })).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    expect((await rt.runs()).map((r) => r.state)).toEqual(["running", "expired"]);
    expect(await rt.turns("c1")).toEqual([]);
  });

  it("月の使用額を、種類・モデル・日本時間の日ごとに読める。頼んだ回と二重にならない", async () => {
    claude([{ ...says("途中"), stop: "max_tokens" }, says("済み"), calls("helper"), says("調べた"), says("二")]);
    const helper = tool(async (_, scope) => {
      const r = await scope.delegate({ kind: "digest", text: "x", instructions: "係", toolNames: [], notes: { left: 1 } });
      return r.answer ?? "";
    });
    const { rt } = host(app({ tools: { helper } }));
    const a = await rt.ask(ask({ requestId: "a", retry: { model: UPPER } }));
    const b = await rt.ask(ask({ requestId: "b", toolNames: ["helper"] }));
    const u = await rt.usage();
    const total = a.usage.costUsd + b.usage.costUsd;
    expect(u).toMatchObject({ month: "202612", runs: 2, retried: 1, reservedUsd: 0, inputTokens: 500 });
    expect(u.usd).toBeCloseTo(total, 12);
    expect(Object.keys(u.byKind)).toEqual(["digest", "talk"]);
    expect(Object.keys(u.byModel)).toHaveLength(2);
    expect(Object.keys(u.byDay)).toEqual(["2026-12-01"]);
    expect(u.byDay["2026-12-01"]).toBeCloseTo(total, 12);
    expect(await rt.usage("202611")).toMatchObject({ usd: 0, runs: 0, byKind: {} });
  });
});
