import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeHost } from "../src/cloudflare.ts";
import { runtimeAsker } from "../src/index.ts";
import { app, ask, calls, claude, host, says, sqlStorage, type Store, TestGate, tool } from "./fake.ts";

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
