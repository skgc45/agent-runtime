import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/index.ts";
import { streamOf } from "./piFake.ts";
import {
  app,
  ask,
  calls,
  claude,
  claudeFetch,
  host,
  says,
  type TestShape,
  type Told,
  tool,
  UPPER,
} from "./fake.ts";

const using = (fetch: typeof globalThis.fetch, over: Partial<App<TestShape>> = {}, idleTimeoutMs = 30) => {
  const base = app(over);
  return host({ ...base, models: { ...base.models, fetch, idleTimeoutMs } });
};

afterEach(() => {
  vi.useRealTimers();
});

const encoder = new TextEncoder();
/** 途中まで送って黙る。signal も見ない */
const silent = (text: string) =>
  new Response(
    new ReadableStream({ start: (c) => c.enqueue(encoder.encode(text)) }),
    { headers: { "content-type": "text/event-stream" } },
  );

describe("モデルの応答が黙ったとき", () => {
  it.each([
    ["始まらない", () => new Promise<Response>(() => {})],
    ["途中で黙る", async () => silent(streamOf(says("途中")).slice(0, 700))],
  ])("%s 応答は切って送り直し、続きから締まる", async (_, stuck) => {
    const fake = claudeFetch([says("はい")]);
    let n = 0;
    const { rt } = using((...a) => (n++ === 0 ? stuck() : fake.fetch(...a)));
    vi.useFakeTimers({ toFake: ["Date"] });
    void rt.ask(ask());
    // 送り直しの待ちは、アラームで明ける
    await vi.waitFor(async () => {
      vi.setSystemTime(Date.now() + 3000);
      await rt.alarm();
      expect(await rt.result("r1")).toMatchObject({ result: { status: "ok", answer: "はい" } });
    }, { interval: 40, timeout: 4000 });
    expect(n).toBe(2);
  });

  it("ゆっくりでも流れていれば切らない", async () => {
    const bytes = encoder.encode(streamOf(says("ゆっくり")));
    const step = Math.ceil(bytes.length / 8);
    let at = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(c) {
        await new Promise((r) => setTimeout(r, 25));
        if (at >= bytes.length) return c.close();
        c.enqueue(bytes.slice(at, (at += step)));
      },
    });
    const send = vi.fn(async () => new Response(slow, { headers: { "content-type": "text/event-stream" } }));
    const { rt } = using(send, {}, 120);
    expect((await rt.ask(ask())).answer).toBe("ゆっくり");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("締まり方", () => {
  const settledOf = async (a: Partial<App<TestShape>>, replies: Parameters<typeof claude>[0], stop = false) => {
    claude(replies);
    const told: Told[] = [];
    const { rt } = host(app({ tools: { look: tool(async () => "x") }, ...a, onSettled: async (t) => void told.push(t) }));
    if (stop) await rt.stop("r1");
    const r = await rt.ask(ask({ toolNames: ["look"] }));
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(told[0]?.stopReason).toBe(r.stopReason);
    return r.stopReason;
  };

  it("止めた理由が、結果と通知の両方に入る", async () => {
    const limits = (over: object) => ({ limits: () => ({ maxTurns: 8, capUsd: null, deadlineMs: null, ...over }) });
    expect(await settledOf({}, [says("はい")])).toBeUndefined();
    expect(await settledOf({}, [], true)).toBe("user");
    expect(await settledOf(limits({ maxTurns: 1 }), [calls("look")])).toBe("turns");
    expect(await settledOf(limits({ capUsd: 0.00001 }), [calls("look")])).toBe("cap");
    expect(await settledOf(limits({ deadlineMs: 0 }), [])).toBe("late");
    const block = async () => ({ status: "capped" as const, message: "上限" });
    expect(await settledOf({ spend: { block, roomForRetry: async () => false } }, [])).toBe("spend");
  });

  it("鍵の前で断られた回も spend", async () => {
    let room = 2;
    const block = async () => (room-- > 0 ? null : { status: "capped" as const, message: "上限" });
    expect(await settledOf({ spend: { block, roomForRetry: async () => false } }, [calls("look")])).toBe("spend");
  });
});

describe("番号だけで結果を引く", () => {
  it("無い・途中・締めた・期限切れを分け、回は始めない", async () => {
    const fake = claude([]);
    const { rt } = host(app({ keepTurns: false }));
    expect(await rt.result("r1")).toEqual({ state: "unknown" });
    void rt.ask(ask()).catch(() => {});
    await vi.waitFor(() => expect(fake.state.hung).toBe(1));
    expect(await rt.result("r1")).toMatchObject({ state: "running" });

    claude([says("はい")]);
    const done = host(app({ keepTurns: false }));
    const r = await done.rt.ask(ask());
    expect(await done.rt.result("r1")).toEqual({ state: "done", result: r });
    done.s.exec("update rt_run set result_json = null");
    expect(await done.rt.result("r1")).toEqual({ state: "expired", runId: r.runId });
  });
});

describe("問いの画像", () => {
  const images = [{ data: "AAAA", mimeType: "image/png" }];

  it("文の前に付き、上のモデルでのやり直しにも付く。turn には残らない", async () => {
    const fake = claude([{ ...says("途中"), stop: "max_tokens" }, says("答え")]);
    const { rt, s } = host();
    await rt.ask(ask({ images, preface: "前置き", retry: { model: UPPER } }));
    for (const body of fake.bodies) {
      expect((body.messages[0] as { content: object[] }).content).toMatchObject([
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "前置き\n\nいま何をする" },
      ]);
    }
    expect(fake.bodies).toHaveLength(2);
    expect(s.rows("select text from turn where role = 'user'")).toEqual([{ text: "いま何をする" }]);
  });

  it("保存に入らない大きさは、回を始める前に断る", async () => {
    const { rt, s, abort } = host();
    const big = [{ data: "A".repeat(1_600_000), mimeType: "image/png" }];
    await expect(rt.ask(ask({ images: big }))).rejects.toThrow("画像が大きすぎます");
    expect(s.rows("select 1 from rt_run")).toEqual([]);
    const near = [{ data: "A".repeat(1_400_000), mimeType: "image/png" }];
    const r = await rt.ask(ask({ images: near, history: "あ".repeat(100_000) }));
    expect(r.error).toBe("始められませんでした");
    expect(s.rows("select 1 from rt_conversation")).toEqual([]);
    expect(abort).not.toHaveBeenCalled();
  });
});
