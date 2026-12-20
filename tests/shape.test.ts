import { describe, expect, it } from "vitest";
import { shapeOf } from "../src/core.ts";

// 値は別に計算した。変わると、使っているアプリの会話がすべて切れる
describe("会話の形のハッシュ", () => {
  const tools = { instructions: "短く答える", toolNames: ["look", "write"] };
  const plain = { instructions: "短く答える", toolNames: [] };
  const BASE = "claude-haiku-5-5";

  it.each([
    ["既定のモデルだけ", tools, "169c90ffb321d9282b47b0d111190db9251a874c53e892ff3e1b1a19d471bac7"],
    [
      "全部を明示",
      { ...tools, model: "claude-sonnet-5-5", thinkingLevel: "low", maxTokens: 8000 },
      "db327be1705c93e4f72c15b32c2b0addf8d10a646279253658e9077946505a2c",
    ],
    [
      "考える深さだけ",
      { ...plain, thinkingLevel: "high" },
      "ed59f9396cde6d444da1e704e54a858be1c695b5edca5c8742d8e32fedf2195d",
    ],
    [
      "出力の上限だけ",
      { ...plain, maxTokens: 4000 },
      "8e9450306b28e8ef7fd579e0f2d3b892d20b83b39c263e99186fef9ef5b10b56",
    ],
  ] as const)("%s", async (_, input, hash) => {
    const { toolNames, ...rest } = input;
    expect(await shapeOf({ ...rest, toolNames: [...toolNames] }, BASE)).toBe(hash);
  });
});
