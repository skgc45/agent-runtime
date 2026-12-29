import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dying } from "./crashGaps.ts";
import { app, ask, claude, host, says, sqlStorage } from "./fake.ts";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("消している途中のどこで落ちても、印が付いていれば開き直して消し終える", async () => {
  const bad: string[] = [];
  let at = 0;
  for (; at < 500; at++) {
    const s = sqlStorage();
    claude([says("ひみつの答え"), says("ほかの答え"), says("ほかの続き")]);
    let limit = Number.POSITIVE_INFINITY;
    const { store, state } = dying(s, () => limit);
    const { rt } = host(app(), store);
    await rt.ask(ask({ text: "ひみつ" }));
    await rt.ask(ask({ requestId: "o1", conversationId: "c2" }));
    await new Promise((r) => setTimeout(r, 0));
    limit = state.ops + at;
    let done = false;
    const end = () => (done = true);
    rt.forget("c1").then(end, end);
    while (!state.dead && !done) await new Promise((r) => setTimeout(r, 0));
    if (!state.dead) break;
    const marked = s.rows("select 1 from rt_run where forget > 0").length > 0;
    const gone = s.rows("select 1 from rt_run where request_id = 'r1'").length === 0;
    const again = host(app(), s).rt;
    await again.alarm();
    const left = s.tables().filter((t) => JSON.stringify(s.rows(`select * from "${t}"`)).includes("ひみつ"));
    if ((marked || gone) && left.length > 0) bad.push(`${at}: 残った ${left.join(",")}`);
    if (!marked && !gone && (await again.result("r1")).state !== "done") bad.push(`${at}: 半端に消えた`);
    const next = await again.ask(ask({ requestId: "o2", conversationId: "c2" }));
    if (next.answer !== "ほかの続き" || next.renewed) bad.push(`${at}: ほかの会話が切れた ${next.error}`);
  }
  expect(bad).toEqual([]);
  expect(at).toBeGreaterThan(5);
  expect(at).toBeLessThan(500);
}, 60_000);
