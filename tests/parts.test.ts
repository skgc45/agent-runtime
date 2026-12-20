import { describe, expect, it, vi } from "vitest";
import { expiredMonths, isRuntimeReset, monthPrefix, nextExpiry, runtimeAsker } from "../src/index.ts";
import { alarmAt, expiredPrefixes } from "../src/prefix.ts";
import { PI_VERSION } from "../src/testing.ts";
import { IMAGE_TOKENS, worstUsd } from "../src/usage.ts";
import type { AskInput, AskResult } from "../src/types.ts";
import { ask, type TestShape } from "./fake.ts";

const at = (y: number, m: number, d = 1, h = 0) => Date.UTC(y, m - 1, d, h - 9);

describe("表の接頭辞", () => {
  it("日本時間の月で決まり、年をまたぐ", () => {
    expect(monthPrefix(at(2027, 1, 1) - 1)).toBe("pi_202612_");
    expect(monthPrefix(at(2027, 1, 1))).toBe("pi_202701_");
  });

  it("月 M は M+3 の月に入ったら消し、その時刻が次の期限になる", () => {
    const all = ["pi_202611_", "pi_202612_", "pi_202702_"];
    expect(expiredPrefixes(all, at(2027, 2) - 1)).toEqual([]);
    expect(nextExpiry(all, at(2027, 2) - 1)).toBe(at(2027, 2));
    expect(expiredPrefixes(all, at(2027, 2))).toEqual(["pi_202611_"]);
    expect(expiredMonths(["202611", "202612"], at(2027, 2))).toEqual(["202611"]);
  });

  it("アラームは、見張り・眠りの明け・控えの片づけ・表の期限のいちばん早いもの", () => {
    const now = at(2026, 11, 23);
    const o = { now, prefixes: ["pi_202611_"], due: null };
    expect(alarmAt({ ...o, wake: { active: false } })).toBe(at(2027, 2));
    expect(alarmAt({ ...o, wake: { active: false }, due: now + 5 })).toBe(now + 5);
    expect(alarmAt({ ...o, wake: { active: false, at: now + 3 }, due: now + 5 })).toBe(now + 3);
    expect(alarmAt({ ...o, wake: { active: true } })).toBe(now + 60_000);
    expect(alarmAt({ ...o, prefixes: [], wake: { active: false } })).toBeNull();
  });
});

describe("見込み", () => {
  const model = { maxTokens: 1000, cost: { input: 1, cacheWrite: 2, output: 10 } };

  it("画像は字数ではなく1枚あたりのトークンで数える", () => {
    const image = { type: "image", source: { type: "base64", data: "A".repeat(1_000_000) } };
    const one = worstUsd(model, { messages: [{ content: [image] }] });
    const two = worstUsd(model, { messages: [{ content: [image, image] }] });
    expect(one).toBeLessThan(0.03);
    expect(two - one).toBeCloseTo(((IMAGE_TOKENS + ",null".length) * 2) / 1_000_000, 9);
  });
});

describe("runtimeAsker", () => {
  const reset = Object.assign(new Error("x"), { durableObjectReset: true });
  const result = { status: "ok" } as never;
  const failing = (times: number, cause: unknown) => {
    const call = vi.fn(async () => {
      if (call.mock.calls.length <= times) throw cause;
      return result;
    });
    const asker = runtimeAsker<AskInput<TestShape>, AskResult<TestShape>>(() => ({ ask: call }), {
      retryable: (input) => input.once === true,
      wait: async () => {},
    });
    return { call, asker };
  };

  it("やり直してよい回だけ、落ち直しで1回だけ、同じ番号でやり直す", async () => {
    const one = failing(1, reset);
    await expect(one.asker.ask(ask({ once: true }))).resolves.toBe(result);
    expect(one.call.mock.calls).toEqual([[ask({ once: true })], [ask({ once: true })]]);
    const two = failing(2, reset);
    await expect(two.asker.ask(ask({ once: true }))).rejects.toBe(reset);
    const talk = failing(1, reset);
    await expect(talk.asker.ask(ask())).rejects.toBe(reset);
    expect(talk.call).toHaveBeenCalledTimes(1);
  });

  it("落ち直し以外の失敗はやり直さない", async () => {
    const other = new Error("別の失敗");
    const { asker, call } = failing(1, other);
    await expect(asker.ask(ask({ once: true }))).rejects.toBe(other);
    expect(call).toHaveBeenCalledTimes(1);
    expect(isRuntimeReset(new Error("storage caused object to be reset"))).toBe(true);
  });
});

it("pi の版を出す", () => {
  expect(PI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
