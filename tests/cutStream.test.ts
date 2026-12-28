import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, AskInput } from "../src/index.ts";
import { app, ask, claudeFetch, host, says, sqlStorage, type TestShape } from "./fake.ts";
import { type PiReply, streamOf } from "./piFake.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const cutAfter = (reply: PiReply, mark: string) => {
  const all = streamOf(reply);
  return new Response(all.slice(0, all.indexOf(mark) + mark.length), {
    headers: { "content-type": "text/event-stream" },
  });
};

/** at 本目の要求だけ、mark のすぐ後ろで静かに終わらせる */
async function run(
  replies: PiReply[],
  at: number,
  mark: string,
  over: Partial<App<TestShape>>,
  asks: Partial<AskInput<TestShape>>[],
) {
  const fake = claudeFetch(replies);
  let sent = 0;
  const fetch: typeof globalThis.fetch = async (...a) =>
    ++sent === at ? cutAfter(says("SECRET の途中"), mark) : fake.fetch(...a);
  const base = app(over);
  const { rt } = host({ ...base, models: { ...base.models, fetch } }, sqlStorage());
  const results = [];
  for (const [i, a] of asks.entries()) {
    let done = false;
    const asked = rt.ask(ask({ requestId: `r${i}`, ...a })).finally(() => (done = true));
    for (let n = 1; n < 400 && !done; n++) {
      await new Promise((r) => setTimeout(r, 0));
      if (n % 10 === 0) {
        vi.setSystemTime(Date.now() + 2000);
        await rt.alarm();
      }
    }
    results.push(await asked);
  }
  return { results, sent };
}

describe("応答がイベントの途中で静かに終わる", () => {
  it.each([
    ["値の前", '"type":'],
    ["文字列の中", "SECRET"],
    ["終わりの直前", "event: message_stop\ndata: "],
  ])("送り直して答える: %s", async (_, mark) => {
    const { results, sent } = await run([says("答え")], 1, mark, {}, [{}]);
    expect(results[0]).toMatchObject({ status: "ok", answer: "答え" });
    expect(sent).toBe(2);
  });

  it("会話の要約でも送り直す", async () => {
    const text = "あ".repeat(120_000);
    const replies = [says("零"), says("一", { input: 960_000, output: 20 }), says("要約"), says("二")];
    const asks = [{ text }, { text }, { text }];
    const { results } = await run(replies, 3, '"type":', { compaction: true }, asks);
    expect(results.map((r) => r.answer)).toEqual(["零", "一", "二"]);
  });

  it("続けて切れたら、応答の断片を見せずに失敗で締める", async () => {
    const fetch = vi.fn(async () => cutAfter(says("SECRET の途中"), "SECRET"));
    const base = app();
    const { rt } = host({ ...base, models: { ...base.models, fetch } }, sqlStorage());
    let done = false;
    const asked = rt.ask(ask()).finally(() => (done = true));
    for (let n = 1; n < 400 && !done; n++) {
      await new Promise((r) => setTimeout(r, 0));
      if (n % 10 === 0) {
        vi.setSystemTime(Date.now() + 5000);
        await rt.alarm();
      }
    }
    const r = await asked;
    expect(r.status).toBe("error");
    expect(r.error).not.toContain("SECRET");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
