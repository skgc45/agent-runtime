import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, ask, calls, claude, host, says, sqlStorage, type Store, type Told, tool, UPPER } from "./fake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

/** どの表のどの列にも、この語が残っていないか */
const traces = (s: Store, word: string): string[] =>
  s.tables().filter((t) => JSON.stringify(s.rows(`select * from "${t}"`)).includes(word));

const SECRET = "ひみつの畝";

describe("会話を消す", () => {
  it("問い・答え・道具・やり直す前の会話まで消え、ほかの会話と使用量は残る", async () => {
    const { rt, s } = host(app({ tools: { look: tool(async () => `${SECRET}の結果`) } }));
    claude([
      calls("look", { q: SECRET }),
      { ...says(`${SECRET}の途中`), stop: "max_tokens" },
      says(`${SECRET}の答え`),
      says("ほかの答え"),
      says("ほかの続き"),
      says("新しい答え"),
    ]);
    await rt.ask(ask({ text: SECRET, toolNames: ["look"], retry: { model: UPPER } }));
    await rt.ask(ask({ requestId: "o1", conversationId: "c2" }));
    expect(traces(s, SECRET)).toContain("pi_202611_entries");
    const used = s.rows("select * from usage_event").length;

    await rt.forget("c1");
    expect(traces(s, SECRET)).toEqual([]);
    expect(s.rows("select request_id from rt_run")).toEqual([{ request_id: "o1" }]);
    expect(s.rows("select * from usage_event")).toHaveLength(used);
    expect(await rt.result("r1")).toEqual({ state: "unknown" });

    expect((await rt.ask(ask({ requestId: "o2", conversationId: "c2" }))).renewed).toBe(false);
    const { rt: again } = host(app(), s);
    expect(await again.ask(ask({ requestId: "r2" }))).toMatchObject({ answer: "新しい答え", renewed: true });
  });

  it("走っている回は止めてから消す", async () => {
    claude([calls("look")]);
    let open = (_: string) => {};
    const held = new Promise<string>((r) => (open = r));
    const { rt, s } = host(app({ tools: { look: tool(async () => held) } }));
    const asked = rt.ask(ask({ text: SECRET, toolNames: ["look"] }));
    await vi.waitFor(async () => expect((await rt.progress("r1"))?.doing).toEqual(["look"]));
    const gone = rt.forget("c1");
    open(SECRET);
    await gone;
    expect((await asked).stopReason).toBe("user");
    expect(traces(s, SECRET)).toEqual([]);
    expect(s.rows("select 1 from rt_run")).toEqual([]);
  });

  it("通知が届いていない回は、本文を消して使用量の通知だけを残し、届いたら行も消す", async () => {
    let down = true;
    const told: Told[] = [];
    const { rt, s } = host(
      app({
        onSettled: async (t) => {
          if (down) throw new Error("届かない");
          told.push(t);
        },
      }),
    );
    claude([says(`${SECRET}の答え`)]);
    const r = await rt.ask(ask({ text: SECRET }));
    await rt.forget("c1");
    expect(traces(s, SECRET)).toEqual([]);
    expect((await rt.start(ask({ text: "同じ番号" }))).state).toBe("expired");
    down = false;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await rt.alarm();
    expect(told[0]).toMatchObject({ runId: r.runId, context: { owner: "o1" }, usage: r.usage });
    expect(s.rows("select 1 from rt_run")).toEqual([]);
  });

  it("印を付けたところで落ちても、アラームで開き直して消し終える", async () => {
    const s = sqlStorage();
    claude([says(`${SECRET}の答え`)]);
    const { rt } = host(app(), s);
    await rt.ask(ask({ text: SECRET }));
    await rt.ledger.forget("c1");
    expect(traces(s, SECRET)).not.toEqual([]);
    const { rt: again } = host(app(), s);
    await again.core();
    expect(s.alarm()).toBeLessThanOrEqual(Date.now());
    await again.alarm();
    expect(traces(s, SECRET)).toEqual([]);
    expect(s.alarm()).toBeGreaterThan(Date.now());
  });

  it("走っている回に印を付けたところで落ちても、続きを走らせず、承認もさせない", async () => {
    const s = sqlStorage();
    const write = vi.fn(async () => "書いた");
    const a = app({ tools: { write: tool(write, { replay: false }) }, beforeTool: async () => ({ approval: "よいか" }) });
    const fake = claude([calls("write"), says("済み")]);
    const { rt } = host(a, s);
    void rt.ask(ask({ text: SECRET, toolNames: ["write"] })).catch(() => {});
    await vi.waitFor(async () => expect(await rt.approvals()).toHaveLength(1));
    await rt.ledger.forget("c1");
    const { rt: again } = host(a, s);
    expect(await again.decide("r1", "t1", { approve: true })).toBe(false);
    await vi.waitFor(async () => {
      await again.alarm();
      expect(s.rows("select 1 from rt_run")).toEqual([]);
    });
    expect(traces(s, SECRET)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(fake.bodies).toHaveLength(1);
  });

  it("道具から頼んだ回の本文も消える", async () => {
    const helper = tool(async (_, scope) => {
      const task = { kind: "digest", text: SECRET, instructions: "係", toolNames: [], notes: { left: 1 } } as const;
      return (await scope.delegate({ ...task, toolNames: [] })).answer ?? "";
    });
    const { rt, s } = host(app({ tools: { helper } }));
    claude([calls("helper"), says(SECRET), says("まとめ")]);
    await rt.ask(ask({ toolNames: ["helper"] }));
    await rt.forget("c1");
    expect(traces(s, SECRET)).toEqual([]);
    expect(s.rows("select 1 from rt_run")).toEqual([]);
  });
});
