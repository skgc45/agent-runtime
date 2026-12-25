import { describe, expect, it, vi } from "vitest";
import { app, ask, calls, claude, host, says, sqlStorage, type Told, tool } from "./fake.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 番号を控えた直後に落ちた形にする */
const claimOnly = (rt: ReturnType<typeof host>["rt"]) =>
  rt.ledger.claim({
    requestId: "r1",
    convKey: "c1",
    kind: "talk",
    runId: "old-run",
    now: Date.now(),
    context: { owner: "o1" },
    notes: { left: 1 },
    once: false,
  });

describe("回が重なるとき", () => {
  it("渡す前に落ちた回を聞き直しても、前の通知は届く", async () => {
    const s = sqlStorage();
    const told: Told[] = [];
    const a = app({ onSettled: async (t) => void told.push(t) });
    const h1 = host(a, s);
    await h1.rt.core();
    await claimOnly(h1.rt);
    claude([says("答え")]);
    const h2 = host(a, s);
    await h2.rt.ask(ask());
    await sleep(30);
    s.exec("update rt_run set notify_due = 0 where notify_due is not null");
    await h2.rt.alarm();
    expect(told.map((t) => t.runId)).toContain("old-run");
  });

  it("前の通知の配達が、聞き直した回の控えを消さない", async () => {
    const s = sqlStorage();
    const told: Told[] = [];
    let release: (() => void) | undefined;
    let finish: ((v: string) => void) | undefined;
    const a = app({
      onSettled: async (t) => {
        told.push(t);
        if (t.runId === "old-run") await new Promise<void>((r) => (release = r));
      },
      tools: { look: tool(() => new Promise<string>((r) => (finish = r))) },
    });
    const h1 = host(a, s);
    await h1.rt.core();
    await claimOnly(h1.rt);
    const h2 = host(a, s);
    await h2.rt.core();
    s.exec("update rt_run set notify_due = 0 where notify_due is not null");
    const alarm = h2.rt.alarm();
    await vi.waitFor(() => expect(release).toBeDefined());
    claude([calls("look"), says("答え")]);
    const second = h2.rt.ask(ask({ toolNames: ["look"] }));
    await vi.waitFor(() => expect(finish).toBeDefined());
    release!();
    await alarm;
    finish!("x");
    await second;
    await vi.waitFor(() => expect(told).toHaveLength(2));
    expect(told[1]?.context).toEqual({ owner: "o1" });
  });

  it("列で待つ回を止めても、会話は続く", async () => {
    let finish: ((v: string) => void) | undefined;
    const a = app({ tools: { look: tool(() => new Promise<string>((r) => (finish = r))) } });
    const fake = claude([says("A0"), calls("look"), says("A1"), says("A2")]);
    const { rt } = host(a);
    const t = { toolNames: ["look"] };
    await rt.ask(ask({ ...t, requestId: "r0", text: "REMEMBER-ME" }));
    const p1 = rt.ask(ask({ ...t, requestId: "r1" }));
    await vi.waitFor(() => expect(finish).toBeDefined());
    const p2 = rt.ask(ask({ ...t, requestId: "r2" }));
    await sleep(20);
    await rt.stop("r2");
    finish!("x");
    await Promise.all([p1, p2]);
    await rt.ask(ask({ ...t, requestId: "r3" }));
    expect(JSON.stringify(fake.bodies.at(-1))).toContain("REMEMBER-ME");
  });

  it("once の文は会話に残らない", async () => {
    const fake = claude([says("1"), says("2"), says("3")]);
    const { rt } = host();
    await rt.ask(ask());
    await rt.ask(ask({ requestId: "r2", text: "ONCE-SECRET", once: true }));
    await rt.ask(ask({ requestId: "r3" }));
    expect(JSON.stringify(fake.bodies[2])).not.toContain("ONCE-SECRET");
  });

  it("聞き直しが同じ runId なら、前の失敗は知らせず、終わりの1回だけ届く", async () => {
    const s = sqlStorage();
    const told: Told[] = [];
    const a = app({ onSettled: async (t) => void told.push(t) });
    const h1 = host(a, s);
    await h1.rt.core();
    await claimOnly(h1.rt);
    claude([says("答え")]);
    const { rt } = host(a, s);
    await rt.ask(ask({ runId: "old-run" }));
    await vi.waitFor(() => expect(told).toHaveLength(1));
    s.exec("update rt_run set notify_due = 0 where notify_due is not null");
    await rt.alarm();
    expect(told.map((t) => t.status)).toEqual(["ok"]);
  });

  it("once の回が失敗しても、同じ会話IDの続きは切れない", async () => {
    const fake = claude([says("1"), { ...says("途中"), stop: "max_tokens" }, says("3")]);
    const { rt } = host();
    await rt.ask(ask({ text: "REMEMBER-ME" }));
    expect((await rt.ask(ask({ requestId: "r2", once: true }))).status).toBe("error");
    expect((await rt.ask(ask({ requestId: "r3" }))).renewed).toBe(false);
    expect(JSON.stringify(fake.bodies[2])).toContain("REMEMBER-ME");
  });
});
