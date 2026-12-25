import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeHost } from "../src/cloudflare.ts";
import { runtimeAsker } from "../src/index.ts";
import { app, ask, calls, claude, host, never, says, sqlStorage, type Store, TestGate, tool, UPPER } from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const drop = (p: Promise<unknown>) => void p.catch(() => {});
const logged = () => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  return () => spy.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string });
};

/** 眠り（再送の待ち）が明けるのをアラームで起こしながら、約束が片づくまで待つ */
async function wakeUntil<T>(rt: RuntimeHost<never>, work: Promise<T>): Promise<T> {
  let done = false;
  const end = work.finally(() => {
    done = true;
  });
  drop(end);
  for (let i = 0; i < 200 && !done; i++) {
    await rt.alarm();
    await new Promise((r) => setTimeout(r, 5));
    vi.setSystemTime(Date.now() + 1000);
  }
  if (!done) throw new Error("片づかない");
  return end;
}

/** sql が当たる保存のあと、何も返らなくなる。そこで落ちた形になる */
const dieAfter = (s: Store, sql: string): Store => {
  let dead = false;
  return {
    ...s,
    storage: {
      ...s.storage,
      async transaction<T>(fn: () => Promise<T>): Promise<T> {
        if (dead) return new Promise<never>(() => {});
        const out = await s.storage.transaction(fn);
        dead = s.rows(sql).length > 0;
        return out;
      },
    },
  };
};

describe("検査の例外", () => {
  it("review が投げた答えを、確かめないまま通さない", async () => {
    const lines = logged();
    claude([says("確かめていない答え")]);
    const a = app({
      gate: (spec, run, state) => {
        const gate = new TestGate(spec, run, state);
        gate.review = async () => {
          throw new Error("検査が壊れた");
        };
        return gate;
      },
    });
    const r = await host(a).rt.ask(ask());
    expect(r).toMatchObject({ status: "error", answer: null, error: "答えを確かめられませんでした" });
    expect(lines().map((l) => l.event)).toContain("agent.gate_failed");
  });
});

describe("取り直し", () => {
  it("review が投げたあとに落ちても、確かめていない答えを通さない", async () => {
    const s = sqlStorage();
    claude([says("確かめていない答え")]);
    const a = app({
      gate: (spec, run, state) =>
        Object.assign(new TestGate(spec, run, state), {
          review: async () => {
            throw new Error("検査が壊れた");
          },
        }),
    });
    let fail = true;
    const exec = s.storage.sql.exec;
    s.storage.sql.exec = (query, ...params) => {
      if (fail && query.startsWith("select * from rt_run where request_id = ? and status")) {
        fail = false;
        throw new Error("保存できない");
      }
      return exec(query, ...params);
    };
    await expect(host(a, s).rt.ask(ask())).rejects.toThrow("保存できない");
    const { rt } = host(a, s);
    expect(await wakeUntil(rt as never, rt.ask(ask()))).toMatchObject({
      status: "error",
      answer: null,
      error: "答えを確かめられませんでした",
    });
  });

  it("書く道具が終わった直後に落ちたら、中断ではなく、控えた結果をモデルに渡す", async () => {
    const s = sqlStorage();
    const write = vi.fn(async () => "3番に書いた");
    const a = app({ tools: { write: tool(write, { replay: false }) } });
    claude([calls("write")]);
    drop(host(a, dieAfter(s, "select 1 from rt_call")).rt.ask(ask({ toolNames: ["write"] })));
    await vi.waitFor(() => expect(s.rows("select 1 from rt_call")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));

    const next = claude([says("書きました")]);
    const { rt } = host(a, s);
    const r = await wakeUntil(rt as never, rt.ask(ask({ toolNames: ["write"] })));
    expect(r.answer).toBe("書きました");
    expect(write).toHaveBeenCalledTimes(1);
    const seen = JSON.stringify(next.bodies[0]);
    expect(seen).toContain("3番に書いた");
    expect(seen).not.toContain("interrupted");
  });

  it("列で待っていた回を締めても、前の回の会話は続く", async () => {
    const s = sqlStorage();
    const first = claude([]);
    const lost = host(app(), s).rt;
    drop(lost.ask(ask()));
    drop(lost.ask(ask({ requestId: "r2" })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    await vi.waitFor(() => expect(s.rows("select 1 from rt_run")).toHaveLength(2));

    claude([says("一つめ"), says("三つめ")]);
    const { rt } = host(app(), s);
    expect((await wakeUntil(rt as never, rt.ask(ask()))).answer).toBe("一つめ");
    expect(await rt.ask(ask({ requestId: "r3" }))).toMatchObject({ answer: "三つめ", renewed: false });
  });

  it("時間の上限を過ぎた回は、次の要求を出さずに締める", async () => {
    const s = sqlStorage();
    const a = app({ limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: 10_000 }) });
    const first = claude([]);
    drop(host(a, s).rt.ask(ask()));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    vi.setSystemTime(Date.now() + 60_000);
    const next = claude([]);
    const { rt } = host(a, s);
    expect((await wakeUntil(rt as never, rt.ask(ask()))).error).toBe("stopped: late");
    expect(next.state.hung).toBe(0);
  });

  it("月をまたいで開き直しても、前の月の回を続きから締め、次の回から新しい月にする", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 30, 14, 59, 50));
    const s = sqlStorage();
    const first = claude([]);
    drop(host(app(), s).rt.ask(ask()));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    vi.setSystemTime(Date.UTC(2026, 10, 30, 15, 0, 10));
    claude([says("月をまたいだ答え"), says("新しい月")]);
    const { rt } = host(app(), s);
    expect((await wakeUntil(rt as never, rt.ask(ask()))).answer).toBe("月をまたいだ答え");
    expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("新しい月");
    expect((await rt.status()).prefix).toBe("pi_202612_");
  });
});

describe("新しい会話の最初の回", () => {
  it("前のやり取りを取る間に落ちても、聞き直すと付く", async () => {
    const s = sqlStorage();
    const reading = vi.fn();
    claude([]);
    const history = () => {
      reading();
      return never;
    };
    drop(host(app(), s).rt.ask(ask({ history })));
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    const fake = claude([says("答え")]);
    await host(app(), s).rt.ask(ask({ history: async () => "前のやり取り" }));
    expect(JSON.stringify(fake.bodies[0])).toContain("前のやり取り");
  });

  it("前のやり取りが1度読めなくても、次の回に付く", async () => {
    const fake = claude([says("答え")]);
    const { rt } = host();
    const broken = async () => {
      throw new Error("読めない");
    };
    expect((await rt.ask(ask({ history: broken }))).error).toBe("始められませんでした");
    await rt.ask(ask({ requestId: "r2", history: async () => "前のやり取り" }));
    expect(JSON.stringify(fake.bodies[0])).toContain("前のやり取り");
  });
});

it("やり直しを始められなくても、実体を落とさず、1回目の判定で締める", async () => {
  claude([{ ...says("途中"), stop: "max_tokens" as const }]);
  let reads = 0;
  const { rt, abort } = host();
  const history = async () => {
    if (reads++ > 0) throw new Error("読めない");
    return "前のやり取り";
  };
  const r = await rt.ask(ask({ retry: { model: UPPER }, history }));
  expect(r).toMatchObject({ status: "error", error: "stop: length" });
  expect(r.retriedWith).toBeUndefined();
  expect(abort).not.toHaveBeenCalled();
});

it("やり直しを始められず1回目の答えを返したら、その会話を続けられる", async () => {
  const fake = claude([says("弱い答え"), says("次")]);
  const gate: ReturnType<typeof app>["gate"] = (spec, run, state) => {
    const g = new TestGate(spec, run, state);
    const verdict = g.verdict.bind(g);
    g.verdict = async (end) => {
      const v = await verdict(end);
      return v.answer === "弱い答え" ? { ...v, retry: "weak" } : v;
    };
    return g;
  };
  let reads = 0;
  const history = async () => {
    if (reads++ > 0) throw new Error("読めない");
    return "前";
  };
  const { rt } = host(app({ gate }));
  const r = await rt.ask(ask({ text: "REMEMBER-ME", retry: { model: UPPER }, history }));
  expect(r).toMatchObject({ status: "ok", answer: "弱い答え" });
  expect((await rt.ask(ask({ requestId: "r2" }))).renewed).toBe(false);
  expect(JSON.stringify(fake.bodies[1])).toContain("REMEMBER-ME");
});

describe("1行に収まらない history で保存に失敗したら、実体を落として開き直させる", () => {
  const limited = () => {
    const s = sqlStorage();
    const exec = s.storage.sql.exec;
    s.storage.sql.exec = ((q: string, ...p: never[]) => {
      if (p.some((v) => typeof v === "string" && (v as string).length > 2_000_000)) {
        throw new Error("string or blob too big: SQLITE_TOOBIG");
      }
      return exec(q, ...p);
    }) as typeof exec;
    return s;
  };
  const history = "x".repeat(2_100_000);

  it("1回目", async () => {
    claude([]);
    const { rt, abort } = host(app(), limited());
    await rt.ask(ask({ history })).catch(() => {});
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("やり直し", async () => {
    claude([says("一つめ"), { ...says("途中"), stop: "max_tokens" as const }]);
    const { rt, abort } = host(app(), limited());
    await rt.ask(ask({ requestId: "r0" }));
    await rt.ask(ask({ retry: { model: UPPER }, history })).catch(() => {});
    expect(abort).toHaveBeenCalledTimes(1);
  });
});

describe("返らないアプリの口", () => {
  it.each(["review", "verdict", "conclude", "history", "roomForRetry", "block"])(
    "%s が返らなくても回は締まり、同じ会話の次の回が始まる",
    async (where) => {
      vi.useFakeTimers({
        toFake: ["Date", "setTimeout", "clearTimeout"],
        now: Date.UTC(2026, 10, 23, 3, 0, 0),
      });
      let hung = false;
      const hang = () => {
        if (hung) return Promise.resolve(null as never);
        hung = true;
        return never;
      };
      const at = (name: string) => where === name;
      const cut = { ...says("途中"), stop: "max_tokens" as const };
      claude(at("roomForRetry") ? [cut, says("次")] : at("history") || at("block") ? [says("次")] : [says("1"), says("次")]);
      let made = 0;
      const { rt } = host(
        app({
          spend: {
            roomForRetry: at("roomForRetry") ? hang : async () => true,
            block: at("block") ? hang : async () => null,
          },
          gate: (spec, run, state) => {
            const gate = new TestGate(spec, run, state);
            if (made++ > 0) return gate;
            return at("review") || at("verdict") || at("conclude") ? Object.assign(gate, { [where]: hang }) : gate;
          },
        }),
      );
      const first = rt.ask(
        ask({ ...(at("history") ? { history: hang } : {}), ...(at("roomForRetry") ? { retry: { model: UPPER } } : {}) }),
      );
      const second = rt.ask(ask({ requestId: "r2" }));
      let done = false;
      drop(second.finally(() => (done = true)));
      for (let i = 0; i < 20_000 && !done; i++) {
        if (hung) await vi.advanceTimersByTimeAsync(60_000);
        await new Promise((r) => setImmediate(r));
      }
      expect((await first).status).toBe("error");
      expect((await second).answer).toBe("次");
      expect((await rt.status()).inflight).toBe(0);
    },
  );
});

it("アプリの片づけが投げても、開けて、回を受ける", async () => {
  const lines = logged();
  claude([says("はい")]);
  const { ctx } = host();
  const rt = new RuntimeHost(ctx, {
    app: () => app(),
    onSweep: async () => {
      throw new Error("表が無い");
    },
  });
  expect((await rt.ask(ask())).answer).toBe("はい");
  await rt.alarm();
  expect(lines().map((l) => l.event)).toContain("agent.sweep_failed");
});

it("新しい版を出して落ち直した回も、やり直す", async () => {
  logged();
  let n = 0;
  const asker = runtimeAsker(
    () => ({
      ask: async (_: string) => {
        if (n++ === 0) throw new Error("Durable Object reset because its code was updated.");
        return "はい";
      },
    }),
    { retryable: () => true, wait: async () => {} },
  );
  expect(await asker.ask("x")).toBe("はい");
});
