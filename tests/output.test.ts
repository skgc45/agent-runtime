import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { App } from "../src/index.ts";
import { OUTPUT_BROKEN, readOutput } from "../src/output.ts";
import { app, ask, calls, claude, host, says, sqlStorage, type TestShape, tool, UPPER } from "./fake.ts";

const plan = z.object({ drafts: z.array(z.object({ id: z.string(), n: z.number().int() })) });
const typed = (over: Partial<App<TestShape>> = {}) => app({ outputs: { plan }, ...over });
const input = ask({ output: "plan" });
const good = '{"drafts":[{"id":"a","n":1}]}';
const value = { drafts: [{ id: "a", n: 1 }] };

describe("答えの形を決める", () => {
  it("形を伝え、読んだ値を返す。聞き直しと番号でも同じ値が返る", async () => {
    const fake = claude([says(good)]);
    const { rt } = host(typed());
    const r = await rt.ask(input);
    expect(r).toMatchObject({ status: "ok", answer: good, output: value });
    expect(JSON.stringify(fake.bodies[0]?.messages)).toContain("JSON Schema");
    expect(await rt.ask(input)).toEqual(r);
    expect(await rt.result("r1")).toEqual({ state: "done", result: r });
  });

  it("形が違えば、どこが違うかを添えて書き直させる", async () => {
    const fake = claude([says("分かりました"), says('{"drafts":[{"id":"a","n":"1"}]}'), says(good)]);
    const r = await host(typed()).rt.ask(input);
    expect(r).toMatchObject({ status: "ok", output: value });
    expect(JSON.stringify(fake.bodies[1]?.messages)).toContain("JSON として読めません");
    expect(JSON.stringify(fake.bodies[2]?.messages)).toContain("drafts.0.n");
  });

  it("2回直しても違えば失敗にし、値も答えも返さない", async () => {
    const fake = claude([says("a"), says("b"), says("c"), says("d")]);
    const r = await host(typed()).rt.ask(input);
    expect(r).toMatchObject({ status: "error", answer: null, error: OUTPUT_BROKEN });
    expect(r).not.toHaveProperty("output");
    expect(fake.bodies).toHaveLength(3);
  });

  it("直らなければ、上のモデルでやり直す", async () => {
    claude([says("a"), says("b"), says("c"), says(good)]);
    const r = await host(typed()).rt.ask({ ...input, retry: { model: UPPER } });
    expect(r).toMatchObject({ status: "ok", output: value, retriedWith: UPPER });
  });

  it("アプリの検査は、形の合った答えにだけかかる", async () => {
    claude([says("だめ"), says('{"drafts":[],"x":"禁句"}'), says(good)]);
    const r = await host(typed()).rt.ask({ ...input, gate: { forbid: "禁句" } });
    expect(r).toMatchObject({ status: "ok", output: value, extra: { rewrites: 1 } });
  });

  it("アプリが締めるときに差し替えた答えも、形を確かめる", async () => {
    claude([says(good)]);
    const base = typed();
    const gate: App<TestShape>["gate"] = (...x) =>
      Object.assign(base.gate(...x), { conclude: async (v: object) => ({ ...v, answer: "差し替えた文" }) }) as ReturnType<
        App<TestShape>["gate"]
      >;
    const r = await host({ ...base, gate }).rt.ask(input);
    expect(r).toMatchObject({ status: "error", error: OUTPUT_BROKEN });
    expect(r).not.toHaveProperty("output");
  });

  it("登録の無い名前と、JSON Schema にできない形は、回を始める前に断る", async () => {
    const fake = claude([]);
    const { rt, s } = host(typed({ outputs: { when: z.object({ at: z.date() }) } }));
    await expect(rt.ask(input)).rejects.toThrow("登録の無い output");
    await expect(rt.ask(ask({ output: "when" }))).rejects.toThrow();
    expect(s.rows("select 1 from rt_run")).toEqual([]);
    expect(fake.bodies).toHaveLength(0);
  });

  it("走っている間に形が消えても、その回だけ失敗で締まる", async () => {
    const s = sqlStorage();
    const fake = claude([]);
    void host(typed(), s).rt.ask(input).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    claude([says(good), says("次")]);
    const { rt } = host(app(), s);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await vi.waitFor(async () => {
        vi.setSystemTime(Date.now() + 3000);
        await rt.alarm();
        expect(await rt.result("r1")).toMatchObject({ result: { status: "error" } });
      });
      expect((await rt.ask(ask({ requestId: "r2" }))).answer).toBe("次");
    } finally {
      vi.useRealTimers();
    }
  });

  it("形を頼んでも会話は切れず、頼まない問いに続く", async () => {
    claude([says("はい"), says(good), says("続き")]);
    const { rt } = host(typed());
    await rt.ask(ask({ requestId: "a" }));
    expect((await rt.ask({ ...input, requestId: "b" })).renewed).toBe(false);
    expect((await rt.ask(ask({ requestId: "c" }))).renewed).toBe(false);
  });

  it("道具から頼む回でも使える", async () => {
    const seen: unknown[] = [];
    const helper = tool(async (_, scope) => {
      const task = { kind: "digest", text: "案", instructions: "係", toolNames: [], notes: { left: 1 } } as const;
      seen.push((await scope.delegate({ ...task, toolNames: [], output: "plan" })).output);
      return "済み";
    });
    claude([calls("helper"), says(good), says("まとめ")]);
    await host(typed({ tools: { helper } })).rt.ask(ask({ toolNames: ["helper"] }));
    expect(seen).toEqual([value]);
  });

  it.each([
    ["コードブロック", "```json\n[1,2]\n```", { value: [1, 2] }],
    ["前後の説明", "案です: [1] 以上", { value: [1] }],
    ["途中で切れた", "[1, 2", { problem: "JSON として読めません" }],
    ["入れ子の場所", '["x"]', { problem: expect.stringContaining("0:") }],
  ])("読み方: %s", async (_, text, want) => {
    expect(await readOutput(z.array(z.number()), text)).toEqual(want);
  });
});
