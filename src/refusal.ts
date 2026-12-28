import type { ToolContent } from "./types.ts";

/** 道具が投げると、失敗ではなく断りになる。モデルには {"refused": 理由} で渡る */
export class ToolRefusal extends Error {
  override readonly name = "ToolRefusal";
}

export const refusalOf = (reason: string): string => JSON.stringify({ refused: reason });

export const isRefusal = (output: string | ToolContent[]): boolean =>
  typeof output === "string" && output.startsWith('{"refused"');
