import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, ask, calls, claude, host, says, sqlStorage, tool, type Store, type Told } from "./fake.ts";

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("落ちたとき・鳴ったとき・送り直すとき", () => {
  it("pi に渡す前に落ちても、続いていた会話は切れない", async () => {
    const a = app();
    const s = sqlStorage();
    claude([says("一つめ")]);
    await host(a, s).rt.ask(ask());
    let dead = false;
    const dying: Store = { ...s, storage: { ...s.storage, async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (dead) return new Promise<never>(() => {});
      const out = await s.storage.transaction(fn);
      dead = s.rows("select 1 from rt_run where request_id='r2' and pi_conv is not null").length > 0;
      return out;
    } } };
    void host(a, dying).rt.ask(ask({ requestId: "r2" })).catch(() => {});
    await vi.waitFor(() => expect(dead).toBe(true));
    await tick(30);
    const next = claude([says("二つめ")]);
    const r = await host(a, s).rt.ask(ask({ requestId: "r2" }));
    expect(r.renewed).toBe(false);
    expect(JSON.stringify(next.bodies[0]?.messages)).toContain("一つめ");
  });

  it("締めたあとに足した分は、送り直した通知にも入らない", async () => {
    let add!: () => Promise<void>;
    const told: Told[] = [];
    const a = app({
      tools: { web: tool(async (_i, scope) => {
        add = () => scope.addUsage({ model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 9 });
        return "ok";
      }) },
      onSettled: async (t) => { told.push(t); if (told.length === 1) throw new Error("x"); },
    });
    claude([calls("web"), says("はい")]);
    const { rt } = host(a);
    const r = await rt.ask(ask({ toolNames: ["web"] }));
    await tick(20);
    await add();
    vi.setSystemTime(Date.now() + 120_000);
    await rt.alarm();
    expect(told.map((t) => t.usage.costUsd)).toEqual([r.usage.costUsd, r.usage.costUsd]);
  });

  it("使われなくなった DO は、いつか起きなくなる", async () => {
    claude([says("はい")]);
    const a = app({ keepTurns: false, reserve: false, compaction: true });
    const s = sqlStorage();
    await host(a, s).rt.ask(ask());
    for (let i = 0; i < 8 && s.alarm() !== null; i++) {
      vi.setSystemTime(s.alarm()! + 1000);
      await host(a, s).rt.alarm();
    }
    expect(s.alarm()).toBeNull();
  });

  it("月の切り替え中にアラームが鳴っても投げない", async () => {
    claude([says("一"), says("二")]);
    const { rt } = host(app({ compaction: true, reserve: false, keepTurns: false }));
    await rt.ask(ask());
    vi.setSystemTime(Date.UTC(2026, 11, 2, 3, 0, 0));
    const errs: string[] = [];
    const asked = rt.ask(ask({ requestId: "r2" }));
    for (let i = 0; i < 40; i++) await rt.alarm().catch((e: Error) => errs.push(e.message));
    await asked;
    expect(errs).toEqual([]);
  });

  it("新しい会話を控えた直後に落ちたら、空の会話の続きにはせず、前のやり取りを付け直す", async () => {
    const a = app();
    const s = sqlStorage();
    let dead = false;
    const exec = s.storage.sql.exec;
    const dying: Store = {
      ...s,
      storage: {
        ...s.storage,
        sql: {
          exec(q: string, ...p: (string | number | null)[]) {
            if (dead) throw new Error("落ちた");
            const out = exec(q, ...p);
            if (q.includes("into rt_conversation")) dead = true;
            return out;
          },
        },
      },
    };
    claude([]);
    void host(a, dying).rt.ask(ask({ history: "前のやり取り" })).catch(() => {});
    await vi.waitFor(() => expect(dead).toBe(true));
    await tick(30);
    const next = claude([says("はい")]);
    const r = await host(a, s).rt.ask(ask({ history: "前のやり取り" }));
    expect(r.renewed).toBe(true);
    expect(JSON.stringify(next.bodies[0])).toContain("前のやり取り");
  });
});
