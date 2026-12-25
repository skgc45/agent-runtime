import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/index.ts";
import {
  app,
  ask,
  BASE,
  calls,
  claude,
  claudeFetch,
  host,
  says,
  sqlStorage,
  type TestShape,
  type Told,
  tool,
  UPPER,
} from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

const via = (
  models: Partial<App<TestShape>["models"]>,
  over: Partial<App<TestShape>> = {},
): App<TestShape> => {
  const base = app(over);
  return { ...base, models: { ...base.models, ...models } };
};
const look = tool(async () => "畝は3本");

// グローバルの fetch が呼ばれたら setup.ts が落とす
describe("渡した fetch", () => {
  it("道具・書き直し・上のモデルでのやり直しを通り、どの要求の前にも上限の判定がある", async () => {
    const fake = claudeFetch([
      calls("look"),
      says("禁句です"),
      { ...says("途中"), stop: "max_tokens" },
      { ...says("やり直した答え"), model: UPPER },
    ]);
    const events: string[] = [];
    const a = via(
      {
        fetch: (...args) => {
          events.push("send");
          return fake.fetch(...args);
        },
      },
      {
        tools: { look },
        spend: {
          block: async (run) => {
            if (!run) events.push("allow");
            return null;
          },
          roomForRetry: async () => true,
        },
      },
    );
    const r = await host(a).rt.ask(
      ask({ toolNames: ["look"], gate: { forbid: "禁句" }, retry: { model: UPPER } }),
    );
    expect(r).toMatchObject({ status: "ok", answer: "やり直した答え", retriedWith: UPPER });
    expect(fake.bodies.map((b) => b.model)).toEqual([BASE, BASE, BASE, UPPER]);
    const sends = events.flatMap((e, i) => (e === "send" ? [events[i - 1]] : []));
    expect(sends).toEqual(["allow", "allow", "allow", "allow"]);
  });

  it("出力の上限を替えた提供元も通る", async () => {
    const fake = claudeFetch([says("はい")]);
    const r = await host(via({ fetch: fake.fetch })).rt.ask(ask({ maxTokens: 4000 }));
    expect(r.answer).toBe("はい");
    expect(fake.bodies[0]?.max_tokens).toBe(4000);
  });

  it("落ちて開き直した続きも通る", async () => {
    const s = sqlStorage();
    const first = claudeFetch([calls("look")]);
    const lost = host(via({ fetch: first.fetch }, { tools: { look } }), s).rt;
    void lost.ask(ask({ toolNames: ["look"] })).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    const next = claudeFetch([says("続きの答え")]);
    const { rt } = host(via({ fetch: next.fetch }, { tools: { look } }), s);
    const joined = rt.ask(ask({ toolNames: ["look"] }));
    for (let i = 0; i < 400 && next.bodies.length === 0; i++) {
      await rt.alarm();
      await new Promise((r) => setTimeout(r, 5));
      vi.setSystemTime(Date.now() + 3000);
    }
    expect((await joined).answer).toBe("続きの答え");
    expect(JSON.stringify(next.bodies[0])).toContain("畝は3本");
  });

  it("会話の要約も通る", async () => {
    const long = "あ".repeat(120_000);
    const fake = claudeFetch([
      says("一つめ"),
      says("二つめ", { input: 5_000_000, output: 20 }),
      says("ここまでの要約"),
      says("三つめ"),
    ]);
    const { rt } = host(via({ fetch: fake.fetch }, { compaction: true }));
    await rt.ask(ask({ text: long }));
    await rt.ask(ask({ requestId: "r2", text: long }));
    const r = await rt.ask(ask({ requestId: "r3" }));
    expect(r.answer).toBe("三つめ");
    expect(JSON.stringify(fake.bodies[3]?.messages)).toContain("ここまでの要約");
  });

  it("要約に使った分は、その回の額に入り、往復と最後のモデルは変わらない", async () => {
    const long = "あ".repeat(120_000);
    const fake = claudeFetch([
      says("一つめ"),
      says("二つめ", { input: 5_000_000, output: 20 }),
      { ...says("ここまでの要約", { input: 40_000, output: 500 }), model: UPPER },
      { ...says("三つめ", { input: 100, output: 20 }), model: BASE },
    ]);
    const told: Told[] = [];
    const { rt, s } = host(
      via({ fetch: fake.fetch }, { compaction: true, onSettled: async (t) => void told.push(t) }),
    );
    await rt.ask(ask({ text: long }));
    await rt.ask(ask({ requestId: "r2", text: long }));
    const r = await rt.ask(ask({ requestId: "r3" }));
    expect(r.usage).toMatchObject({ inputTokens: 40_100, outputTokens: 520, turns: 1, model: BASE });
    expect(told.at(-1)?.usage).toEqual(r.usage);
    expect(s.rows("select source, run_id from usage_event order by id").slice(2)).toEqual([
      { source: "summary", run_id: r.runId },
      { source: "model", run_id: r.runId },
    ]);
  });

  it("裏では要約を始めず、要る大きさになったら回の中で済ませる", async () => {
    const long = "あ".repeat(120_000);
    const fake = claudeFetch([
      says("一つめ"),
      says("二つめ", { input: 960_000, output: 20 }),
      says("ここまでの要約"),
      says("三つめ"),
    ]);
    const { rt, s } = host(via({ fetch: fake.fetch }, { compaction: true }));
    await rt.ask(ask({ text: long }));
    await rt.ask(ask({ requestId: "r2", text: long }));
    const r = await rt.ask(ask({ requestId: "r3" }));
    expect(r.answer).toBe("三つめ");
    expect(JSON.stringify(fake.bodies[3]?.messages)).toContain("ここまでの要約");
    expect(s.rows("select 1 from usage_event where run_id = 'untracked'")).toEqual([]);
  });
});

describe("thread", () => {
  const twice = async (models: Partial<App<TestShape>["models"]>) => {
    const fake = claude([calls("look"), says("はい")].map((r) => ({ ...r, model: BASE })));
    await host(via(models, { tools: { look } })).rt.ask(ask({ toolNames: ["look"] }));
    return fake;
  };

  it("省くと、今までどおり続きは差分だけを送る", async () => {
    const { sent } = await twice({});
    expect(sent.map((b) => (b.thread as { type: string }).type)).toEqual(["create", "continue"]);
  });

  it("false なら使わず、続きも全文を送る", async () => {
    const { sent } = await twice({ messageThreads: false });
    expect(sent.map((b) => "thread" in b)).toEqual([false, false]);
    expect(sent[1]?.messages.length).toBeGreaterThan(sent[0]?.messages.length ?? 0);
    expect(JSON.stringify(sent[1])).toContain("いま何をする");
  });
});

it("fetch と thread の指定を足しても外しても、保存済みの会話の続きになる", async () => {
  const s = sqlStorage();
  const shape = () => s.rows("select pi_id, shape from rt_conversation");
  claude([says("一つめ")]);
  await host(app(), s).rt.ask(ask());
  const before = shape();

  const fake = claudeFetch([says("二つめ")]);
  const over = via({ fetch: fake.fetch, messageThreads: false });
  const second = await host(over, s).rt.ask(ask({ requestId: "r2" }));
  expect(second).toMatchObject({ answer: "二つめ", renewed: false });
  expect(JSON.stringify(fake.sent[0])).toContain("一つめ");

  claude([says("三つめ")]);
  const third = await host(app(), s).rt.ask(ask({ requestId: "r3" }));
  expect(third).toMatchObject({ answer: "三つめ", renewed: false });
  expect(shape()).toEqual(before);
});
