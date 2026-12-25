import type { UsageNumbers, UsageTotals } from "./types.ts";

export type UsageRow = UsageNumbers & { reserved: boolean; source: "model" | "tool" | "summary" };

/** 回の使用量は、いつも usage_event の行から数える。落ちても数え直しが要らない */
export function totalsOf(rows: UsageRow[]): UsageTotals {
  const out: UsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    reservedUsd: 0,
    model: null,
    turns: 0,
  };
  for (const r of rows) {
    out.inputTokens += r.input;
    out.outputTokens += r.output;
    out.cacheReadTokens += r.cacheRead;
    out.cacheWriteTokens += r.cacheWrite;
    if (r.reserved) out.reservedUsd += r.costUsd;
    else out.costUsd += r.costUsd;
    if (r.source !== "model") continue;
    out.model = r.model;
    // 失敗した要求や、鍵の前で断った要求は、使用量が無い
    if (!r.reserved && r.input + r.output + r.cacheRead + r.cacheWrite > 0) out.turns++;
  }
  return out;
}

export const spentUsd = (u: UsageTotals): number => u.costUsd + u.reservedUsd;

// 高解像度のモデル（Claude 4.7 以降）が1枚に数える上限。https://platform.claude.com/docs/en/build-with-claude/vision
export const IMAGE_TOKENS = 4_784;

type Priced = {
  maxTokens: number;
  cost: { input: number; cacheWrite: number; output: number };
};

/** 1回の要求の見込み。1字を1トークン、入力は高い方の単価、出力は上限いっぱいと見る */
export function worstUsd(model: Priced, payload: unknown): number {
  let images = 0;
  const text = JSON.stringify(payload, (_, v: unknown) => {
    if ((v as { type?: unknown } | null)?.type !== "image") return v;
    images++;
    return undefined;
  });
  const tokens = (text?.length ?? 0) + images * IMAGE_TOKENS;
  const input = Math.max(model.cost.input, model.cost.cacheWrite);
  return (tokens * input + model.maxTokens * model.cost.output) / 1_000_000;
}
