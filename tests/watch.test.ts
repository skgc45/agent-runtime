import { afterEach, describe, expect, it, vi } from "vitest";
import type { WatchEvent } from "../src/index.ts";
import { Watchers } from "../src/watch.ts";
import { app, ask, calls, claude, type claudeFetch, host, says, sqlStorage, tool, UPPER } from "./fake.ts";

afterEach(() => {
  vi.useRealTimers();
});

const read = async (stream: ReadableStream<Uint8Array> | null): Promise<WatchEvent[]> =>
  (await new Response(stream).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as WatchEvent);

function hold() {
  let open = () => {};
  const until = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { until, open: () => open() };
}

/** 最初の道具で止めておき、見始めてから先へ進める */
async function watched(drafts: boolean, replies: Parameters<typeof claudeFetch>[0], over: object = {}) {
  const gate = hold();
  const look = vi.fn(async () => {
    await gate.until;
    return "畝";
  });
  claude([calls("look"), ...replies]);
  const { rt } = host(app({ tools: { look: tool(look) }, drafts }));
  const asked = rt.ask(ask({ toolNames: ["look"], ...over }));
  await vi.waitFor(() => expect(look).toHaveBeenCalled());
  const events = read(await rt.watch("r1"));
  gate.open();
  return { result: await asked, events: await events };
}

const start = { type: "tool", name: "look", state: "start" };
const end = { type: "tool", name: "look", state: "end" };

describe("途中を流す", () => {
  it("動いている道具から始まり、書いている文を流して done で閉じる", async () => {
    const { events } = await watched(true, [says("終わり")]);
    expect(events).toEqual([start, end, { type: "text", text: "終わり" }, { type: "done" }]);
  });

  it("書き直しと、上のモデルでのやり直しでは、前の文を捨てさせる", async () => {
    const { events, result } = await watched(
      true,
      [says("禁句"), { ...says("途中"), stop: "max_tokens" }, says("答え")],
      { gate: { forbid: "禁句" }, retry: { model: UPPER } },
    );
    expect(result.answer).toBe("答え");
    expect(events.slice(2)).toEqual([
      { type: "text", text: "禁句" },
      { type: "reset" },
      { type: "text", text: "途中" },
      { type: "reset" },
      { type: "text", text: "答え" },
      { type: "done" },
    ]);
  });

  it("drafts を付けなければ、検査前の文は流さない", async () => {
    const { events } = await watched(false, [says("終わり")]);
    expect(events).toEqual([start, end, { type: "done" }]);
  });

  it("無い回は null、締めた回は done だけ", async () => {
    claude([says("はい")]);
    const { rt } = host();
    expect(await rt.watch("r1")).toBeNull();
    await rt.ask(ask());
    expect(await read(await rt.watch("r1"))).toEqual([{ type: "done" }]);
  });

  it("落ちて開き直した回も、続きを流す", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = sqlStorage();
    const a = app({ drafts: true });
    const dead = claude([]);
    void host(a, s).rt.ask(ask()).catch(() => {});
    await vi.waitFor(() => expect(dead.state.hung).toBe(1));
    claude([says("続き")]);
    const { rt } = host(a, s);
    const events = read(await rt.watch("r1"));
    await vi.waitFor(async () => {
      vi.setSystemTime(Date.now() + 3000);
      await rt.alarm();
      expect((await rt.result("r1")).state).toBe("done");
    });
    expect(await events).toEqual([{ type: "text", text: "続き" }, { type: "done" }]);
  });

  it("会話の要約の文は流さない", async () => {
    const long = "あ".repeat(120_000);
    claude([says("一"), says("二", { input: 960_000, output: 20 }), says("要約の文"), says("三")]);
    const { rt } = host(app({ compaction: true, drafts: true, reserve: false }));
    await rt.ask(ask({ text: long }));
    await rt.ask(ask({ requestId: "r2", text: long }));
    const asked = rt.start(ask({ requestId: "r3" }));
    await asked;
    const events = await read(await rt.watch("r3"));
    expect(events).toEqual([{ type: "text", text: "三" }, { type: "done" }]);
  });

  it("読み手が離れても遅れても、ほかの読み手には届く", async () => {
    const w = new Watchers();
    await w.open("r", []).cancel();
    const slow = w.open("r", []);
    const big = "x".repeat(600_000);
    const first = slow.getReader();
    w.emit("r", { type: "text", text: big });
    w.emit("r", { type: "text", text: big });
    w.emit("r", { type: "text", text: "a" });
    await expect(
      (async () => {
        while (!(await first.read()).done);
      })(),
    ).rejects.toThrow("遅れています");
    const late = read(w.open("r", []));
    w.end("r");
    expect((await late)[1]).toEqual({ type: "done" });
  });
});
