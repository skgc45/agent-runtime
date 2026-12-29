import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { App } from "../src/index.ts";
import { app, ask, calls, claudeFetch, host, never, says, sqlStorage, type Store, type TestShape, tool } from "./fake.ts";
import type { PiReply } from "./piFake.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** 保存の操作を limit 回だけ通し、その先は何も届かない */
export function dying(s: Store, limit: () => number) {
  const state = { dead: false, ops: 0 };
  const { sql, transaction, setAlarm } = s.storage;
  const storage = {
    ...s.storage,
    sql: {
      exec(q: string, ...p: (string | number | null)[]) {
        if (state.dead || ++state.ops > limit()) {
          state.dead = true;
          throw new Error("落ちた");
        }
        return sql.exec(q, ...p);
      },
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (state.dead) return never;
      return transaction(fn).catch((cause: unknown) => {
        if (state.dead) return never;
        throw cause;
      });
    },
    setAlarm: async (at: number) => (state.dead ? never : setAlarm(at)),
  };
  return { store: { ...s, storage }, state };
}

type Rt = ReturnType<typeof host>["rt"];
type Scene = { replies: PiReply[]; after: PiReply; toolNames: string[]; output?: unknown; drive?: (rt: Rt) => Promise<unknown> };

/** part は、落とす場所を分けて並列に確かめるための番号 */
export function crashEverywhere(name: string, scene: Scene, part: number, parts: number) {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 3, 0, 0) });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it(`保存のどこで落ちても、1度だけ書いて締まる: ${name} ${part}/${parts}`, async () => {
    const bad: string[] = [];
    let at = part;
    for (; at < 1500; at += parts) {
      const s = sqlStorage();
      const write = vi.fn(async () => "書いた");
      const open = (fetch: typeof globalThis.fetch, store = s) => {
        const helper = tool(async (_, scope) => {
          const r = await scope.delegate({
            kind: "digest",
            text: "調べて",
            instructions: "調べる係",
            toolNames: ["write"],
            notes: { left: 1 },
          });
          if (r.status !== "ok") throw new Error(`頼んだ回: ${r.error}`);
          return r.answer ?? "";
        });
        const base = app({
          tools: { write: tool(write, { replay: false }), helper },
          outputs: { plan: z.object({ n: z.number() }) },
          beforeTool: (async (use) =>
            use.name === "write" && scene.drive ? { approval: "よいか" } : undefined) as App<TestShape>["beforeTool"],
        } as Partial<App<TestShape>>);
        return host({ ...base, models: { ...base.models, fetch } }, store).rt;
      };
      const input = ask({ toolNames: scene.toolNames, ...(scene.output ? { output: "plan" } : {}) });
      const { store, state } = dying(s, () => at);
      const first = claudeFetch(scene.replies);
      let done = false;
      const send: typeof fetch = (...a) => (state.dead ? never : first.fetch(...a));
      const early = open(send, store);
      const end = () => (done = true);
      early.ask(input).then(end, end);
      let driving = false;
      const free = () => (driving = false);
      for (let i = 0; !state.dead && !done; i++) {
        await tick();
        // 落ちた実体への decide は返らないので、待たない
        if (scene.drive && !driving && i % 5 === 4) {
          driving = true;
          scene.drive(early).then(free, free);
        }
      }
      if (!state.dead) break;
      await tick();

      const second = claudeFetch(Array(8).fill(scene.after));
      const rt = open(second.fetch);
      let r: Awaited<ReturnType<Rt["ask"]>> | string | undefined;
      rt.ask(input).then((x) => (r = x), (cause) => (r = String(cause)));
      for (let i = 1; i < 600 && r === undefined; i++) {
        await tick();
        if (i % 10 === 0) {
          await scene.drive?.(rt);
          vi.setSystemTime(Date.now() + 2000);
          await rt.alarm();
        }
      }
      const note = (what: string) => bad.push(`${at}: ${what}`);
      if (typeof r !== "object") {
        note(r ?? "締まらない");
        continue;
      }
      if (r.status !== "ok") note(`${r.error}`);
      if (JSON.stringify(r.output) !== JSON.stringify(scene.output)) note(`値が違う ${JSON.stringify(r.output)}`);
      if (r.failures?.length) note(`道具の失敗 ${r.failures[0]?.reason}`);
      if (write.mock.calls.length > 1) note("二重に書いた");
      const rows = s.rows<{ reserved: number }>("select reserved from usage_event");
      const sent = first.bodies.length + second.bodies.length;
      if (rows.filter((x) => x.reserved === 0).length > sent) note("使用量を重ねて数えた");
      if (rows.length < sent) note(`使用量が漏れた ${rows.length}/${sent}`);
      if (Math.abs(r.usage.costUsd + r.usage.reservedUsd - (s.rows<{ c: number }>("select sum(cost_usd) as c from usage_event")[0]?.c ?? 0)) > 1e-9) note("額が合わない");
      if (s.rows("select 1 from rt_run where status = 'running'").length > 0) note("実行中のまま");
    }
    expect(bad).toEqual([]);
    expect(at).toBeGreaterThan(50);
    expect(at).toBeLessThan(1500);
  }, 60_000);
}

export const approve = async (rt: Rt) => {
  for (const { requestId, callId } of await rt.approvals()) await rt.decide(requestId, callId, { approve: true });
};

export const approvalScene: Scene = {
  replies: [calls("write"), says("済み")],
  after: says("済み"),
  toolNames: ["write"],
  drive: approve,
};
export const delegateScene: Scene = {
  replies: [calls("helper"), calls("write", {}, "c1"), says("調べた"), says("まとめ")],
  after: says("まとめ"),
  toolNames: ["helper"],
};
export const outputScene: Scene = {
  replies: [calls("write"), says("形が違う"), says('{"n":1}')],
  after: says('{"n":1}'),
  toolNames: ["write"],
  output: { n: 1 },
};
