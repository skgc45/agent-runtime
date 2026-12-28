import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRefusal, type ToolOutcome } from "../src/index.ts";
import { UNHOOKED } from "../src/ledger.ts";
import { app, ask, calls, claude, host, never, says, sqlStorage, tool, UPPER } from "./fake.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const looking = (over: object = {}) => ask({ toolNames: ["look"], ...over });

describe("道具の前のフック", () => {
  it("理由を返すと、走らせずに断りをモデルへ返す", async () => {
    const run = vi.fn(async () => "見た");
    const fake = claude([calls("look", { q: "畝" }), says("はい")]);
    const beforeTool = vi.fn(async () => "もう読めません");
    const r = await host(app({ tools: { look: tool(run) }, beforeTool })).rt.ask(looking());
    expect(run).not.toHaveBeenCalled();
    expect(beforeTool).toHaveBeenCalledWith(
      { name: "look", input: { q: "畝" }, replay: true },
      expect.objectContaining({ runId: r.runId }),
    );
    expect(r).toMatchObject({ status: "ok", refused: 1, failures: [] });
    expect(JSON.stringify(fake.bodies[1])).toContain("もう読めません");
  });

  it("ToolRefusal を投げても、断りになる", async () => {
    claude([calls("look"), says("はい")]);
    const run = vi.fn(async () => "見た");
    const beforeTool = async () => {
      throw new ToolRefusal("もう読めません");
    };
    const r = await host(app({ tools: { look: tool(run) }, beforeTool })).rt.ask(looking());
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ refused: 1, failures: [], calls: [{ result: '{"refused":"もう読めません"}' }] });
  });

  it("投げたら走らせず、道具の失敗にする。書いた扱いにはしない", async () => {
    const run = vi.fn(async () => "書いた");
    claude([calls("look"), { ...says("途中"), stop: "max_tokens" as const }, says("上の答え")]);
    const a = app({
      tools: { look: tool(run, { replay: false }) },
      beforeTool: async () => {
        throw new Error("権限が読めない");
      },
    });
    const r = await host(a).rt.ask(looking({ retry: { model: UPPER } }));
    expect(run).not.toHaveBeenCalled();
    expect(r).toMatchObject({ answer: "上の答え", retriedWith: UPPER });
  });

  it("待つ間に止められたら、走らせない", async () => {
    const run = vi.fn(async () => "書いた");
    claude([calls("look"), says("届かない")]);
    let open = () => {};
    const beforeTool = vi.fn(
      () => new Promise<undefined>((done) => (open = () => done(undefined))),
    );
    const { rt } = host(app({ tools: { look: tool(run) }, beforeTool }));
    const asked = rt.ask(looking());
    await vi.waitFor(() => expect(beforeTool).toHaveBeenCalled());
    await rt.stop("r1");
    open();
    expect(await asked).toMatchObject({ error: "stopped: user" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("書く道具の前のフックの途中で落ちる", () => {
  const crashed = async (over: object) => {
    const s = sqlStorage();
    const write = vi.fn(async () => "書いた");
    const tools = { look: tool(write, { replay: false }) };
    claude([calls("look", { q: "畝" })]);
    const hung = vi.fn(() => never);
    void host(app({ tools, beforeTool: async () => undefined, ...over, ...hang(over, hung) }), s)
      .rt.ask(looking())
      .catch(() => {});
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    return { s, write, tools };
  };
  const hang = (over: object, hung: () => Promise<never>) =>
    "beforeTool" in over ? { afterTool: hung } : { beforeTool: hung };

  it("開き直したら、フックから通し直して1度だけ書く", async () => {
    const { s, write, tools } = await crashed({});
    const fake = claude([says("書きました")]);
    const beforeTool = vi.fn(async () => undefined);
    const r = await host(app({ tools, beforeTool }), s).rt.ask(looking());
    expect(r).toMatchObject({ status: "ok", calls: [{ input: { q: "畝" }, result: "書いた" }] });
    expect(beforeTool).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fake.bodies[0])).not.toContain("partially run");
  });

  it("開き直したあとに断れば、書かずに断りを伝える", async () => {
    const { s, write, tools } = await crashed({});
    const fake = claude([says("やめました")]);
    const r = await host(app({ tools, beforeTool: async () => "枠が尽きた" }), s).rt.ask(looking());
    expect(r.status).toBe("ok");
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.bodies[0])).toContain("枠が尽きた");
    expect(JSON.stringify(fake.bodies[0])).not.toContain("partially run");
  });

  it("断ったあとに落ちたら、判定は変えず、後のフックだけを通す", async () => {
    const { s, write, tools } = await crashed({ beforeTool: async () => "枠が尽きた" });
    const fake = claude([says("やめました")]);
    const beforeTool = vi.fn(async () => undefined);
    const afterTool = vi.fn(async () => undefined);
    await host(app({ tools, beforeTool, afterTool }), s).rt.ask(looking());
    expect(beforeTool).not.toHaveBeenCalled();
    expect(afterTool).toHaveBeenCalledTimes(1);
    expect(afterTool.mock.calls[0]).toMatchObject([{ name: "look" }, { kind: "refused" }, {}]);
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.bodies[0])).toContain("枠が尽きた");
  });

  it("失敗の後のフックで落ちても、走ったかもしれないとは伝えない", async () => {
    const beforeTool = async () => {
      throw new Error("判定できない");
    };
    const { s, write, tools } = await crashed({ beforeTool });
    const fake = claude([says("だめでした")]);
    const r = await host(app({ tools, beforeTool }), s).rt.ask(looking());
    expect(r.failures).toMatchObject([{ name: "look", reason: "Error: 判定できない" }]);
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.bodies[0])).toContain("判定できない");
    expect(JSON.stringify(fake.bodies[0])).not.toContain("partially run");
  });
});

describe("道具の後のフック", () => {
  it("返した値がモデルと calls に渡り、notes の書き換えも残る", async () => {
    const fake = claude([calls("look", {}, "t1"), calls("look", {}, "t2"), says("はい")]);
    const run = vi.fn(async () => "x".repeat(900));
    const a = app({
      tools: { look: tool(run) },
      beforeTool: async (_, { notes }) => (notes.left <= 0 ? "もう読めません" : undefined),
      afterTool: async (_, outcome, { notes }) => {
        if (outcome.kind !== "ok" || typeof outcome.output !== "string") return undefined;
        const text = outcome.output.slice(0, notes.left);
        notes.left -= text.length;
        return text.length < outcome.output.length ? `${text}…切れた` : undefined;
      },
    });
    const r = await host(a).rt.ask(looking({ notes: { left: 500 } }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.calls.map((c) => c.result)).toEqual([
      `${"x".repeat(500)}…切れた`,
      '{"refused":"もう読めません"}',
    ]);
    expect(JSON.stringify(fake.bodies[1])).not.toContain("x".repeat(501));
  });

  it("成功・断り・失敗のどれでも呼ばれる", async () => {
    const seen: ToolOutcome[] = [];
    const results = [
      () => "見た",
      () => {
        throw new ToolRefusal("その畝はありません");
      },
      () => {
        throw new Error("DB が落ちた");
      },
    ];
    claude([
      calls("look", {}, "t1"),
      calls("look", {}, "t2"),
      calls("look", {}, "t3"),
      says("はい"),
    ]);
    const a = app({
      tools: { look: tool(async () => results.shift()?.() ?? "") },
      afterTool: async (_, outcome) => {
        seen.push(outcome);
        return undefined;
      },
    });
    const r = await host(a).rt.ask(looking());
    expect(seen).toMatchObject([
      { kind: "ok", output: "見た" },
      { kind: "refused", output: '{"refused":"その畝はありません"}' },
      { kind: "failed", reason: "Error: DB が落ちた" },
    ]);
    expect(r).toMatchObject({ refused: 1, failures: [{ reason: "Error: DB が落ちた" }] });
  });

  it("失敗の文を差し替えると、モデルには元の理由を見せず、結果には残す", async () => {
    const fake = claude([calls("look"), says("はい")]);
    const a = app({
      tools: {
        look: tool(async () => {
          throw new Error("表 secret が無い");
        }),
      },
      afterTool: async (_, { kind }) => (kind === "failed" ? "道具が失敗しました" : undefined),
    });
    const r = await host(a).rt.ask(looking());
    expect(JSON.stringify(fake.bodies[1])).toContain("道具が失敗しました");
    expect(JSON.stringify(fake.bodies[1])).not.toContain("secret");
    expect(r.failures).toEqual([{ name: "look", reason: "Error: 表 secret が無い" }]);
  });

  it("投げても、道具の結果は捨てない", async () => {
    const fake = claude([calls("look"), says("はい")]);
    const a = app({
      tools: { look: tool(async () => "書いた", { replay: false }) },
      afterTool: async () => {
        throw new Error("記録できない");
      },
    });
    const r = await host(a).rt.ask(looking());
    expect(r).toMatchObject({ status: "ok", failures: [], calls: [{ result: "書いた" }] });
    expect(JSON.stringify(fake.bodies[1])).toContain("書いた");
  });

  it("書く道具のあと、フックの途中で落ちても、続きでもう一度書かない", async () => {
    const s = sqlStorage();
    const write = vi.fn(async () => "書いた");
    claude([calls("look")]);
    const afterTool = vi.fn(() => never);
    const tools = { look: tool(write, { replay: false }) };
    void host(app({ tools, afterTool }), s).rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(afterTool).toHaveBeenCalled());
    const fake = claude([says("書きました")]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    const r = await host(app({ tools }), s).rt.ask(looking());
    expect(r).toMatchObject({ status: "ok", answer: "書きました", calls: [{ result: "書いた" }] });
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fake.bodies[0])).toContain("書いた");
  });

  it("フックの途中で落ちたら、開き直してから通し直す", async () => {
    const s = sqlStorage();
    const write = vi.fn(async () => "書いた-SECRET");
    const tools = { look: tool(write, { replay: false }) };
    claude([calls("look", { q: "畝" })]);
    const hung = vi.fn(() => never);
    void host(app({ tools, afterTool: hung }), s).rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    const fake = claude([says("書きました")]);
    const afterTool = vi.fn(async () => "書いた");
    const r = await host(app({ tools, afterTool }), s).rt.ask(looking());
    expect(afterTool).toHaveBeenCalledTimes(1);
    expect(afterTool).toHaveBeenCalledWith(
      { name: "look", input: { q: "畝" }, replay: false },
      { kind: "ok", output: "書いた-SECRET", ms: 0 },
      expect.objectContaining({ runId: r.runId }),
    );
    expect(r).toMatchObject({ status: "ok", calls: [{ result: "書いた" }] });
    expect(JSON.stringify(fake.bodies[0])).not.toContain("SECRET");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("フックを通したあとに落ちたら、もう一度は通さない", async () => {
    const s = sqlStorage();
    const first = claude([calls("look")]);
    const afterTool = vi.fn(async () => "短く");
    const a = app({ tools: { look: tool(async () => "書いた", { replay: false }) }, afterTool });
    void host(a, s).rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
    claude([]);
    const r = await host(a, s).rt.ask(looking());
    expect(r.calls).toMatchObject([{ result: "短く" }]);
    expect(afterTool).toHaveBeenCalledTimes(1);
  });

  it("失敗した道具で書き換えた notes も、控えに残る", async () => {
    const first = claude([calls("look")]);
    const { rt, s } = host(
      app({
        tools: {
          look: tool(async () => {
            throw new Error("DB が落ちた");
          }),
        },
        afterTool: async (_, __, { notes }) => {
          notes.left -= 100;
          return undefined;
        },
      }),
    );
    void rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(first.state.hung).toBe(1));
    expect(JSON.parse(String(s.rows("select notes_json from rt_run")[0]?.["notes_json"]))).toEqual({
      left: 900,
    });
  });

  it("フックの途中で落ちたまま締めた回には、加工前の結果を残さない", async () => {
    const s = sqlStorage();
    const tools = { look: tool(async () => "書いた-SECRET", { replay: false }) };
    claude([calls("look")]);
    const hung = vi.fn(() => never);
    void host(app({ tools, afterTool: hung }), s).rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    claude([]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
    const r = await host(app({ tools, afterTool: async () => "書いた" }), s).rt.ask(looking());
    expect(r.calls).toMatchObject([{ name: "look", result: UNHOOKED }]);
  });

  it("フックの途中で止めて落ちた回にも、加工前の結果を残さない", async () => {
    const s = sqlStorage();
    const tools = { look: tool(async () => "書いた-SECRET", { replay: false }) };
    claude([calls("look")]);
    const hung = vi.fn(() => never);
    const first = host(app({ tools, afterTool: hung }), s);
    void first.rt.ask(looking()).catch(() => {});
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    await first.rt.stop("r1");
    claude([]);
    const r = await host(app({ tools, afterTool: async () => "書いた" }), s).rt.ask(looking());
    expect(r.error).toBe("stopped: user");
    expect(r.calls).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });
});
