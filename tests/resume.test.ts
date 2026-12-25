import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeHost } from "../src/cloudflare.ts";
import type { App, AskResult } from "../src/index.ts";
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
  type Store,
  type TestShape,
  type Told,
  tool,
  UPPER,
} from "./fake.ts";

/** 開き直し、眠り（再送の待ち）が明けるのをアラームで起こしながら、締まるまで待つ */
async function reopen(a: App<TestShape>, s: Store): Promise<AskResult<TestShape>> {
  const { rt } = host(a, s);
  return settle(rt, s);
}

async function settle(rt: RuntimeHost<TestShape>, s: Store): Promise<AskResult<TestShape>> {
  for (let i = 0; i < 400; i++) {
    await rt.alarm();
    await new Promise((r) => setTimeout(r, 5));
    const row = s.rows<{ status: string; result_json: string }>("select * from rt_run")[0];
    if (row && row.status !== "running") return JSON.parse(row.result_json) as AskResult<TestShape>;
    vi.setSystemTime(Date.now() + 3000);
  }
  throw new Error("回が締まらない");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});

afterEach(() => {
  vi.useRealTimers();
});

const drop = (p: Promise<unknown>) => void p.catch(() => {});

describe("落として開き直す", () => {
  it("読む道具の途中なら、道具を走り直して続きから締まる", async () => {
    const s = sqlStorage();
    claude([calls("look", { q: "a" })]);
    const started = vi.fn();
    const hang = app({
      tools: {
        look: tool(async () => {
          started();
          return never;
        }),
      },
    });
    drop(host(hang, s).rt.ask(ask({ toolNames: ["look"] })));
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));

    const next = claude([says("見た結果です")]);
    const look = vi.fn(async () => "畝は3本");
    const r = await reopen(app({ tools: { look: tool(look) } }), s);
    expect(look).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ status: "ok", answer: "見た結果です" });
    expect(r.calls).toEqual([{ name: "look", input: { q: "a" }, result: "畝は3本" }]);
    expect(JSON.stringify(next.bodies[0])).toContain("畝は3本");
  });

  it("書く道具の途中なら、走り直さずに続きから締まる", async () => {
    const s = sqlStorage();
    claude([calls("write")]);
    const started = vi.fn();
    const hang = tool(
      async () => {
        started();
        return never;
      },
      { replay: false },
    );
    drop(host(app({ tools: { write: hang } }), s).rt.ask(ask({ toolNames: ["write"] })));
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));

    claude([says("書けたか確かめてください")]);
    const write = vi.fn(async () => "書いた");
    const again = app({ tools: { write: tool(write, { replay: false }) } });
    const r = await reopen(again, s);
    expect(write).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: "ok", answer: "書けたか確かめてください" });
  });

  it("応答待ちの途中なら、前の道具の結果・控え・使用量を持ったまま締まる", async () => {
    const s = sqlStorage();
    const look = tool(async (_, scope) => {
      scope.notes.left -= 300;
      return "畝は3本";
    });
    const write = tool(async (_, scope) => JSON.stringify({ left: scope.notes.left }));
    const a = app({ tools: { look, write }, limits: () => ({ maxTurns: 3, capUsd: 1, deadlineMs: null }) });
    const first = claude([calls("look")]);
    drop(host(a, s).rt.ask(ask({ toolNames: ["look", "write"] })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    claude([calls("write", {}, "t2"), says("終わり")]);
    const r = await reopen(a, s);
    expect(r.calls.map((c) => c.result)).toEqual(["畝は3本", '{"left":700}']);
    expect(r).toMatchObject({ status: "ok", answer: "終わり" });
    expect(r.usage.turns).toBe(3);
    // 落ちたときに応答を待っていた要求の分は、見込みのまま残る
    expect(r.usage.reservedUsd).toBeGreaterThan(0);
  });

  it("往復の数も引き継ぎ、上限を超えて呼ばない", async () => {
    const s = sqlStorage();
    const look = tool(async () => "x");
    const a = app({ tools: { look }, limits: () => ({ maxTurns: 2, capUsd: null, deadlineMs: null }) });
    const first = claude([calls("look")]);
    drop(host(a, s).rt.ask(ask({ toolNames: ["look"] })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    const next = claude([calls("look", {}, "t2"), says("超えた")]);
    const r = await reopen(a, s);
    expect(r.error).toBe("stopped: turns");
    expect(next.bodies).toHaveLength(1);
  });

  it("応答待ちのまま落ち続ける回は、呼び直しをやめて締まる", async () => {
    const s = sqlStorage();
    let asked = 0;
    for (let i = 0; i < 12; i++) {
      const fake = claude([]);
      const { rt } = host(app(), s);
      if (i === 0) drop(rt.ask(ask()));
      for (let n = 0; n < 20 && fake.state.hung === 0; n++) {
        await rt.alarm();
        await new Promise((r) => setTimeout(r, 5));
        if (s.rows<{ status: string }>("select status from rt_run")[0]?.status !== "running") break;
        vi.setSystemTime(Date.now() + 3000);
      }
      asked += fake.state.hung;
    }
    expect(s.rows("select status from rt_run")).toEqual([{ status: "error" }]);
    expect(asked).toBe(3);
  });

  it("上のモデルでのやり直しの途中なら、そのモデルで締まり、1回目の道具の結果は混ざらない", async () => {
    const s = sqlStorage();
    const look = tool(async () => "1回目の結果");
    const told: Told[] = [];
    const a = app({
      tools: { look },
      onSettled: async (t) => void told.push(t),
    });
    const first = claude([calls("look"), { ...says("途中"), stop: "max_tokens" }]);
    drop(host(a, s).rt.ask(ask({ toolNames: ["look"], retry: { model: UPPER } })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    const next = claude([{ ...says("やり直した答え"), model: UPPER }]);
    const r = await reopen(a, s);
    expect(r).toMatchObject({ status: "ok", answer: "やり直した答え", retriedWith: UPPER });
    expect(r.calls).toEqual([]);
    expect(next.bodies[0]?.model).toBe(UPPER);
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(told[0]).toMatchObject({ retriedWith: UPPER, context: { owner: "o1" } });
    expect(told[0]?.usage.turns).toBe(3);
  });

  it("検査の書き直しの途中なら、書き直しの回数を引き継いで締まる", async () => {
    const s = sqlStorage();
    const gate = { forbid: "禁句" };
    const first = claude([says("禁句です")]);
    drop(host(app(), s).rt.ask(ask({ gate })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    const next = claude([says("また禁句です"), says("呼ばれないはず")]);
    const r = await reopen(app(), s);
    expect(next.bodies).toHaveLength(1);
    expect(r).toMatchObject({ status: "error", extra: { rewrites: 1 } });
  });

  it("画像つきの応答待ちの途中でも、画像を持ったまま締まる", async () => {
    const s = sqlStorage();
    const data = "QUJD".repeat(50_000);
    const photo = tool((async () => [
      { type: "text", text: "写真1枚" },
      { type: "image", data, mimeType: "image/jpeg" },
    ]) as never);
    const a = app({ tools: { photo } });
    const first = claude([calls("photo")]);
    drop(host(a, s).rt.ask(ask({ toolNames: ["photo"] })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));

    const next = claude([says("葉が見えます")]);
    const r = await reopen(a, s);
    expect(r).toMatchObject({ status: "ok", answer: "葉が見えます" });
    expect(r.calls).toEqual([{ name: "photo", input: {}, result: "写真1枚" }]);
    expect(JSON.stringify(next.bodies[0])).toContain(data);
    // 画像は1枚ぶんのトークンで見込む。字数で数えると、0.02ドルを超える
    expect(r.usage.reservedUsd).toBeGreaterThan(0);
    expect(r.usage.reservedUsd).toBeLessThan(0.005);
  });

  it("列を足す前の表も開け、残り枠は budget_left から戻る", async () => {
    const s = sqlStorage();
    const first = claude([calls("look")]);
    const look = tool(async (_, scope) => `left=${scope.notes.left}`);
    const a = app({ tools: { look } });
    drop(host(a, s).rt.ask(ask({ toolNames: ["look"] })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    s.exec("update rt_run set budget_left = 250");
    for (const c of ["context_json", "notes_json", "once", "retry_model", "notify_due"]) {
      s.exec(`alter table rt_run drop column ${c}`);
    }
    s.exec("alter table usage_event drop column source");
    s.exec("drop table rt_call");

    claude([calls("look", {}, "t2"), says("終わり")]);
    const r = await reopen(a, s);
    expect(r).toMatchObject({ status: "ok", answer: "終わり" });
    expect(r.calls[0]?.result).toBe("left=250");
  });

  it("同じ番号の2回目は、再開中なら終わりを待ち、終わっていれば控えを返す", async () => {
    const s = sqlStorage();
    const first = claude([]);
    drop(host(app(), s).rt.ask(ask()));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    const next = claude([says("続きの答え")]);
    const { rt } = host(app(), s);
    const joined = rt.ask(ask());
    await settle(rt, s);
    expect((await joined).answer).toBe("続きの答え");
    expect((await rt.ask(ask())).answer).toBe("続きの答え");
    expect(next.bodies).toHaveLength(1);
    expect(next.bodies[0]?.model).toBe(BASE);
  });

  it("検査を作り直せない回があっても開け、その回だけ締める", async () => {
    const s = sqlStorage();
    const fake = claude([]);
    drop(host(app(), s).rt.ask(ask({ gate: { forbid: "x" } })));
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    const broken = app({
      gate: () => {
        throw new Error("控えの形が違う");
      },
    });
    const { rt } = host(broken, s);
    await rt.alarm();
    expect(s.rows("select status from rt_run")).toEqual([{ status: "error" }]);
    claude([says("次")]);
    expect((await host(app(), s).rt.ask(ask({ requestId: "r2" }))).answer).toBe("次");
  });

  /** sql が n 件になった保存のあと、何も返らなくなる。そこで落ちた形になる */
  const dieAfter = (s: Store, sql: string): Store => {
    let dead = false;
    return {
      ...s,
      storage: {
        ...s.storage,
        async transaction<T>(fn: () => Promise<T>): Promise<T> {
          if (dead) return never;
          const out = await s.storage.transaction(fn);
          dead = s.rows(sql).length > 0;
          return out;
        },
      },
    };
  };

  it.each([
    ["番号を控えた直後", "select 1 from rt_run"],
    ["会話を控えた直後", "select 1 from rt_run where pi_conv is not null"],
  ])("pi に渡す前（%s）に落ちた回は、聞き直すと最初から走る", async (_, sql) => {
    const s = sqlStorage();
    const fake = claude([says("はい")]);
    drop(host(app(), dieAfter(s, sql)).rt.ask(ask()));
    await vi.waitFor(() => expect(s.rows(sql)).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    const { rt } = host(app(), s);
    await rt.alarm();
    expect(s.rows("select status, unsent from rt_run")).toEqual([{ status: "error", unsent: 1 }]);
    expect((await rt.ask(ask())).answer).toBe("はい");
    expect((await rt.ask(ask())).answer).toBe("はい");
    expect(fake.bodies).toHaveLength(1);
    expect(s.rows("select role from turn order by seq")).toEqual([
      { role: "user" },
      { role: "assistant" },
    ]);
  });

  it("モデルを呼んだあとで止めた回は、聞き直しても走らない", async () => {
    const s = sqlStorage();
    const fake = claude([]);
    drop(host(app(), s).rt.ask(ask()));
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const { rt } = host(app(), s);
    expect(await rt.ask(ask())).toMatchObject({ error: "途中で止まりました" });
    expect(fake.state.hung).toBe(1);
  });

  it("30分を過ぎた回は走らせず、使った分だけ知らせて締める", async () => {
    const s = sqlStorage();
    const told: Told[] = [];
    const a = app({ tools: { look: tool(async () => "x") }, onSettled: async (t) => void told.push(t) });
    const first = claude([calls("look")]);
    drop(host(a, s).rt.ask(ask({ toolNames: ["look"], now: Date.now() - 31 * 60_000 })));
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    const next = claude([]);
    const r = await reopen(a, s);
    expect(r).toMatchObject({ status: "error", error: "途中で止まりました" });
    expect(next.state.hung).toBe(0);
    s.exec("update rt_run set notify_due = 0 where notify_due is not null");
    await host(a, s).rt.alarm();
    expect(told).toHaveLength(1);
    expect(told[0]?.usage.turns).toBe(1);
  });
});
