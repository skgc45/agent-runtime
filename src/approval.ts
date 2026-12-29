import { defineSignal } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";

/** 決めたことの正は rt_approval の行。合図は、眠っている道具を起こすだけ */
export const Decided = defineSignal({
  name: "agent-runtime.decided",
  version: 1,
  schema: obj({ approve: bool() }),
});

export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
export const NOT_APPROVED = "承認されませんでした";
export const APPROVAL_EXPIRED = "承認されないまま期限を過ぎました";

/** 承認を待った区間。to が null なら、まだ待っている */
export type Wait = { from: number; to: number | null; expires: number };

/** since から now までに、承認を待っていた長さ。並んで待った分は1度だけ数える */
export function waitedMs(waits: Iterable<Wait>, since: number, now: number): number {
  const spans = [...waits]
    .map(({ from, to, expires }) => [Math.max(from, since), Math.min(to ?? now, expires, now)] as const)
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = since;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}
