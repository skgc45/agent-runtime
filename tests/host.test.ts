import { Harness } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreBookmark, RuntimeHost, takeBookmark } from "../src/cloudflare.ts";
import { type App, monthPrefix, nextExpiry } from "../src/index.ts";
import {
  app,
  ask,
  BASE,
  calls,
  claude,
  host,
  never,
  says,
  sqlStorage,
  TestGate,
  type TestShape,
  type Told,
  tool,
  UPPER,
} from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

describe("確定の通知", () => {
  it("締めた回ごとに、何の回か・使った分・締まり方を1回届け、届いたら材料を消す", async () => {
    const told: Told[] = [];
    const a = app({ tools: { look: tool(async () => "x") }, onSettled: async (t) => void told.push(t) });
    claude([calls("look"), says("はい", { input: 10, output: 5 })]);
    const { rt, s } = host(a);
    await rt.ask(ask({ runId: "run-1", toolNames: ["look"], gate: { forbid: "x" } }));
    pass(MINUTE * 2);
    await rt.alarm();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      runId: "run-1",
      kind: "talk",
      context: { owner: "o1" },
      status: "ok",
      error: null,
      startedAt: Date.UTC(2026, 10, 23, 3, 0, 0),
    });
    expect(told[0]?.usage.turns).toBe(2);
    expect(s.rows("select context_json, gate_json, gate_state, notes_json from rt_run")).toEqual([
      { context_json: null, gate_json: null, gate_state: null, notes_json: null },
    ]);
    expect(s.rows("select * from rt_call")).toEqual([]);
  });

  it("届かなければアラームで送り直す。落ちて開き直しても同じ内容で届く", async () => {
    const told: Told[] = [];
    const s = sqlStorage();
    const onSettled = vi.fn(async (_: Told): Promise<void> => {
      throw new Error("D1 が落ちている");
    });
    claude([says("はい")]);
    const first = host(app({ onSettled }), s);
    expect((await first.rt.ask(ask({ runId: "run-1" }))).status).toBe("ok");
    expect(onSettled).toHaveBeenCalledTimes(1);
    const due = Date.now() + MINUTE;
    await vi.waitFor(() => expect(s.alarm()).toBe(due));
    pass(MINUTE);
    await first.rt.alarm();
    expect(onSettled).toHaveBeenCalledTimes(2);

    pass(MINUTE * 2);
    const second = host(app({ onSettled: async (t) => void told.push(t) }), s);
    await second.rt.alarm();
    expect(told).toEqual([onSettled.mock.calls[0]?.[0]]);
    pass(MINUTE * 60);
    await second.rt.alarm();
    expect(told).toHaveLength(1);
  });

  it("知らせている途中で落ちても、次に開いたときに届く", async () => {
    const s = sqlStorage();
    const told: Told[] = [];
    claude([says("はい")]);
    const onSettled = vi.fn((_: Told) => never as Promise<void>);
    void host(app({ onSettled }), s).rt.ask(ask());
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalled());
    pass(MINUTE);
    await host(app({ onSettled: async (t) => void told.push(t) }), s).rt.alarm();
    expect(told).toHaveLength(1);
  });

  it("知らせが返らなくても、答えと同じ会話の次の回を待たせない", async () => {
    claude([says("はい"), says("次")]);
    const { rt } = host(app({ onSettled: () => never }));
    expect((await rt.ask(ask())).answer).toBe("はい");
    expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("次");
  });

  it("口を外した版で開いたら、残った予定を消す", async () => {
    const s = sqlStorage();
    claude([says("はい")]);
    await host(app({ onSettled: () => never }), s).rt.ask(ask());
    pass(MINUTE);
    await host(app(), s).rt.alarm();
    expect(s.rows("select notify_due from rt_run")).toEqual([{ notify_due: null }]);
  });

  it("始められなかった回・呼ばせなかった回も届く", async () => {
    const told: Told[] = [];
    const onSettled = async (t: Told) => void told.push(t);
    const blocked = app({
      onSettled,
      spend: {
        block: async () => ({ status: "capped", message: "今月の上限です" }),
        roomForRetry: async () => true,
      },
    });
    claude([]);
    const r = await host(blocked).rt.ask(ask());
    expect(r).toMatchObject({ status: "capped", error: "今月の上限です" });
    const broken = await host(app({ onSettled })).rt.ask(ask({ maxTokens: 1234 }));
    expect(broken).toMatchObject({ status: "error", error: "始められませんでした" });
    expect(told.map((t) => t.status)).toEqual(["capped", "error"]);
  });

  it("口が無ければ、送り直しの予定も残さない", async () => {
    claude([says("はい")]);
    const { rt, s } = host();
    await rt.ask(ask());
    expect(s.rows("select notify_due from rt_run")).toEqual([{ notify_due: null }]);
  });
});

describe("destroy", () => {
  it("回の途中で消しても、表もアラームも残らず、通知も落とし直しもしない", async () => {
    const onSettled = vi.fn(async () => {});
    const fake = claude([]);
    const { rt, s, abort } = host(app({ onSettled }));
    const running = rt.ask(ask());
    const queued = rt.ask(ask({ requestId: "r2" }));
    const ended = Promise.allSettled([running, queued]);
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    expect(s.tables()).not.toEqual([]);
    await rt.destroy();
    expect(fake.state.aborted).toBe(1);
    expect((await ended).map((e) => e.status)).toEqual(["rejected", "rejected"]);
    await new Promise((r) => setTimeout(r, 20));
    await rt.alarm();
    expect(s.tables()).toEqual([]);
    expect(s.alarm()).toBeNull();
    expect(onSettled).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it("道具の途中で消しても残らない", async () => {
    let release = (_: string) => {};
    const held = new Promise<string>((r) => {
      release = r;
    });
    const started = vi.fn();
    const look = tool(async () => {
      started();
      return held;
    });
    claude([calls("look")]);
    const { rt, s, abort } = host(app({ tools: { look } }));
    const ended = Promise.allSettled([rt.ask(ask({ toolNames: ["look"] }))]);
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    const gone = rt.destroy();
    release("遅れて届いた結果");
    await gone;
    await ended;
    await new Promise((r) => setTimeout(r, 20));
    expect(s.tables()).toEqual([]);
    expect(s.alarm()).toBeNull();
    expect(abort).not.toHaveBeenCalled();
  });

  it("消したあとは受けず、一度も開いていなくても消せる", async () => {
    const { rt, s } = host();
    await rt.destroy();
    await expect(rt.ask(ask())).rejects.toThrow("閉じています");
    expect(s.tables()).toEqual([]);
  });
});

describe("アラーム", () => {
  it("静かなときに鳴っても、60秒の見張りを残さず表を落とす時刻に戻す", async () => {
    claude([says("はい")]);
    const { rt, s } = host();
    await rt.ask(ask());
    await rt.alarm();
    expect(s.alarm()).toBe(nextExpiry([monthPrefix(Date.now())], Date.now()));
  });

  it("回の途中に鳴ったら、60秒の見張りを残す", async () => {
    const fake = claude([]);
    const { rt, s } = host();
    void rt.ask(ask()).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    await rt.alarm();
    expect(s.alarm()).toBe(Date.now() + MINUTE);
  });

  it("答えを残さない設定では、結果を1時間で消し、同じ番号で走り直さない", async () => {
    const fake = claude([says("はい"), says("2回目")]);
    const { rt, s } = host(app({ keepTurns: false }));
    await rt.ask(ask());
    expect(s.rows("select * from turn")).toEqual([]);
    const due = Date.now() + MINUTE * 60;
    await vi.waitFor(() => expect(s.alarm()).toBe(due));
    expect((await rt.start(ask())).state).toBe("done");
    pass(MINUTE * 60);
    await rt.alarm();
    expect(s.rows("select result_json from rt_run")).toEqual([{ result_json: null }]);
    expect((await rt.start(ask())).state).toBe("expired");
    expect(fake.bodies).toHaveLength(1);
  });

  it("月が替わって期限の過ぎた表と控えを消し、使用量は残す", async () => {
    claude([says("11月"), says("2月")]);
    const { rt, s } = host();
    await rt.ask(ask());
    vi.setSystemTime(Date.UTC(2027, 1, 10));
    await rt.ask(ask({ requestId: "r2" }));
    expect(s.tables().some((t) => t.startsWith("pi_202611_"))).toBe(false);
    expect(s.rows("select request_id from rt_run")).toEqual([{ request_id: "r2" }]);
    expect(s.rows("select text from turn")).toEqual([{ text: "いま何をする" }, { text: "2月" }]);
    expect(s.rows("select * from usage_event")).toHaveLength(2);
  });
});

describe("保存の位置", () => {
  it("pi を開けない状態でも、戻して実体を落とせる", async () => {
    const { ctx, abort } = host();
    const open = vi.spyOn(ctx, "blockConcurrencyWhile").mockRejectedValue(new Error("開けない"));
    Object.assign(ctx.storage, {
      getCurrentBookmark: async () => "b1",
      onNextSessionRestoreBookmark: async (b: string) => `undo-${b}`,
    });
    const rt = new RuntimeHost<TestShape>(ctx, { app });
    expect(open).not.toHaveBeenCalled();
    await expect(rt.ask(ask())).rejects.toThrow("開けない");
    vi.useFakeTimers();
    expect(await takeBookmark(ctx)).toBe("b1");
    expect(await restoreBookmark(ctx, "b1")).toBe("undo-b1");
    expect(abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(abort).toHaveBeenCalledOnce();
  });
});

describe("やり直し", () => {
  const retry = { model: UPPER, instructions: "詳しく答える", maxTokens: 4000 };
  const cut = { ...says("途中"), stop: "max_tokens" as const };

  it("新しい会話で、書き換えたものだけ替えて1回やり直し、使った分は両方入る", async () => {
    const fake = claude([cut, says("答え")]);
    const r = await host().rt.ask(ask({ retry }));
    expect(r).toMatchObject({ status: "ok", answer: "答え", retriedWith: UPPER, renewed: true });
    expect(r.usage.turns).toBe(2);
    expect(fake.bodies.map((b) => [b.model, b.max_tokens])).toEqual([
      [BASE, 2500],
      [UPPER, 4000],
    ]);
    expect(JSON.stringify(fake.bodies[1])).toContain("詳しく答える");
    expect(JSON.stringify(fake.bodies[1])).not.toContain("途中");
  });

  it("書いた回と、枠の無い回はやり直さない", async () => {
    const write = tool(async (_, scope) => {
      scope.markWrote();
      return "書いた";
    });
    const wrote = claude([calls("write"), cut]);
    const r = await host(app({ tools: { write } })).rt.ask(ask({ toolNames: ["write"], retry }));
    expect(r.status).toBe("error");
    expect(wrote.state.hung).toBe(0);

    const poor = claude([cut]);
    const a = app({ spend: { roomForRetry: async () => false } });
    expect((await host(a).rt.ask(ask({ retry }))).error).toBe("stop: length");
    expect(poor.state.hung).toBe(0);
  });
});

describe("回", () => {
  it("同じ番号を別の会話・別の種類に使うと conflict", async () => {
    claude([says("はい")]);
    const { rt } = host();
    await rt.ask(ask());
    expect((await rt.start(ask({ conversationId: "c2" }))).state).toBe("conflict");
    expect((await rt.start(ask({ requestId: "r2", kind: "digest" }))).state).toBe("conflict");
  });

  it("前のやり取りは、新しい pi の会話を始める回にだけ付く", async () => {
    const fake = claude([says("1"), says("2"), says("3")]);
    const { rt } = host();
    const history = vi.fn(async () => "前のやり取り");
    await rt.ask(ask({ history, preface: "前置き", text: "問い1" }));
    await rt.ask(ask({ requestId: "r2", history, text: "問い2" }));
    const third = await rt.ask(ask({ requestId: "r3", history: "渡した控え", instructions: "別" }));
    expect(history).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fake.bodies[0])).toContain("前のやり取り\\n\\n前置き\\n\\n問い1");
    expect(JSON.stringify(fake.bodies[1]?.messages).split("前のやり取り")).toHaveLength(2);
    expect(third.renewed).toBe(true);
    expect(JSON.stringify(fake.bodies[2])).toContain("渡した控え");
  });

  it("1回きりの文は、会話の対応も控えも残さない", async () => {
    claude([says("文")]);
    const { rt, s } = host();
    await rt.ask(ask({ once: true }));
    expect(s.rows("select * from rt_conversation")).toEqual([]);
    expect(s.rows("select * from turn")).toEqual([]);
  });

  it("道具の中で使った分は額に入り、往復と最後のモデルは変わらない", async () => {
    const look = tool(async (_, scope) => {
      await scope.addUsage({ model: "other", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 1 });
      return "x";
    });
    claude([calls("look"), says("はい")]);
    const r = await host(app({ tools: { look } })).rt.ask(ask({ toolNames: ["look"] }));
    expect(r.usage.costUsd).toBeGreaterThan(1);
    expect(r.usage.turns).toBe(2);
    expect(r.usage.model).not.toBe("other");
  });

  it("見込みを使わない設定では、応答の来なかった要求の行を作らない", async () => {
    const fake = claude([]);
    const { rt, s } = host(app({ reserve: false }));
    void rt.ask(ask()).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    expect(s.rows("select * from usage_event")).toEqual([]);
  });

  it("要求ごとの判定で断られたら、呼ばずに止まり、検査に止めた理由が渡る", async () => {
    let room = 2;
    const block = async () => (room-- > 0 ? null : { status: "capped" as const, message: "上限" });
    const look = tool(async () => "x");
    const fake = claude([calls("look")]);
    const a = app({ tools: { look }, spend: { block, roomForRetry: async () => false } });
    const r = await host(a).rt.ask(ask({ toolNames: ["look"] }));
    expect(r.error).toBe("stopped: spend 上限");
    expect(fake.bodies).toHaveLength(1);
    expect(fake.state.hung).toBe(0);
  });

  it("回の額・時間の上限で、続きを呼ばない", async () => {
    const look = tool(async () => "x");
    for (const [limits, reason] of [
      [{ maxTurns: 8, capUsd: 0.00001, deadlineMs: null }, "cap"],
      [{ maxTurns: 8, capUsd: null, deadlineMs: 0 }, "late"],
    ] as const) {
      const fake = claude([calls("look")]);
      const a = app({ tools: { look }, limits: () => limits });
      expect((await host(a).rt.ask(ask({ toolNames: ["look"] }))).error).toBe(`stopped: ${reason}`);
      expect(fake.state.hung).toBe(0);
    }
  });
});

describe("アプリの口の例外", () => {
  const boom = () => {
    throw new Error("検査の不具合");
  };
  const gate = (over: object): App<TestShape>["gate"] => (spec, run, state) =>
    Object.assign(new TestGate(spec, run, state), over);

  it.each([
    ["verdict", { verdict: async () => boom() }],
    ["conclude", { conclude: async () => boom() }],
  ])("検査の %s が投げたら、実体を落とさずこの回だけ失敗にする", async (_, over) => {
    claude([says("はい"), says("次")]);
    let broken = true;
    const { rt, s, abort } = host(
      app({ gate: (...a) => (broken ? gate(over)(...a) : new TestGate(...a)) }),
    );
    const r = await rt.ask(ask());
    expect(r).toMatchObject({ status: "error", error: "答えを確かめられませんでした", answer: null });
    expect(r.usage.turns).toBe(1);
    expect(abort).not.toHaveBeenCalled();
    expect(s.rows("select status from rt_run")).toEqual([{ status: "error" }]);
    broken = false;
    expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("次");
  });

  it("やり直しの枠を確かめられなければ、やり直さずに締める", async () => {
    claude([{ ...says("途中"), stop: "max_tokens" }]);
    const { rt, abort } = host(app({ spend: { roomForRetry: async () => boom() } }));
    const r = await rt.ask(ask({ retry: { model: UPPER } }));
    expect(r.status).toBe("error");
    expect(abort).not.toHaveBeenCalled();
  });
});

describe("pi が受け取らない", () => {
  it("その会話を捨て、次の回は新しい会話で始める", async () => {
    claude([says("はい"), says("次")]);
    const open = Harness.open.bind(Harness);
    let refuse = false;
    vi.spyOn(Harness, "open").mockImplementation(async (...a) => {
      const harness = await open(...a);
      const find = harness.conversation.bind(harness);
      harness.conversation = async (...b) => {
        const conv = await find(...b);
        if (conv && refuse) conv.submit = () => Promise.reject(new Error("受け取れない"));
        return conv;
      };
      return harness;
    });
    const { rt, s, abort } = host();
    await rt.ask(ask());
    refuse = true;
    expect((await rt.ask(ask({ requestId: "r2" }))).error).toBe("始められませんでした");
    expect(s.rows("select * from rt_conversation")).toEqual([]);
    expect(await rt.ask(ask({ requestId: "r3" }))).toMatchObject({ answer: "次", renewed: true });
    expect(abort).not.toHaveBeenCalled();
  });

  it("保存に1度失敗したら開き直し、聞き直すと最初から走る", async () => {
    claude([says("はい")]);
    const s = sqlStorage();
    let failed = false;
    const flaky: typeof s = {
      ...s,
      storage: {
        ...s.storage,
        async transaction<T>(fn: () => Promise<T>): Promise<T> {
          if (!failed && s.rows("select 1 from rt_run where pi_conv is not null").length > 0) {
            failed = true;
            throw new Error("保存に失敗");
          }
          return s.storage.transaction(fn);
        },
      },
    };
    const { rt, abort } = host(app(), flaky);
    await rt.ask(ask()).catch(() => {});
    await rt.ask(ask({ requestId: "r2" })).catch(() => {});
    expect(failed).toBe(true);
    expect(abort).toHaveBeenCalled();
    expect((await host(app(), s).rt.ask(ask({ requestId: "r2" }))).answer).toBe("はい");
  });
});
