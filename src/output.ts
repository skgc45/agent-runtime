import { z } from "zod";
import type { Answer, Closing, End, Gate, Shape, Verdict } from "./types.ts";

const MAX_FIXES = 2;
const MAX_ISSUES = 5;
export const OUTPUT_BROKEN = "答えの形が決まりに合いませんでした";

/** 問いの後ろに付ける。指示書に入れると会話の形が変わり、続きの会話が切れる */
export function outputHint(schema: z.ZodType): string {
  const { $schema: _, ...shape } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return `最後の答えは、次の JSON Schema に合う JSON だけにしてください。説明やコードブロックは付けません。\n${JSON.stringify(shape)}`;
}

/** 前後に説明やコードブロックが付いた答えも読む */
function parseLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    const start = text.search(/[{[]/);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start < 0 || end <= start) throw cause;
    return JSON.parse(text.slice(start, end + 1));
  }
}

type Read = { value: unknown; problem?: undefined } | { problem: string };

export async function readOutput(schema: z.ZodType, text: string): Promise<Read> {
  let raw: unknown;
  try {
    raw = parseLoose(text);
  } catch {
    return { problem: "JSON として読めません" };
  }
  const read = await schema.safeParseAsync(raw);
  // 控えから返すときと同じ値にする
  if (read.success) return { value: JSON.parse(JSON.stringify(read.data ?? null)) };
  const issues = read.error.issues.slice(0, MAX_ISSUES);
  return { problem: issues.map((i) => `${i.path.join(".") || "全体"}: ${i.message}`).join("\n") };
}

/** 形を先に見て、合った答えだけをアプリの検査に渡す。控える状態はアプリの検査のものだけ */
export function typedGate<S extends Shape>(
  schema: z.ZodType | undefined,
  inner: Gate<S>,
  mayContinue: () => Promise<boolean>,
  keep: (value: unknown) => void,
): Gate<S> {
  let fixes = 0;
  const read = (text: string): Promise<Read> => {
    if (!schema) throw new Error("登録の無い output");
    return readOutput(schema, text);
  };
  const checked = async (v: Verdict<S>): Promise<Verdict<S>> => {
    keep(undefined);
    if (v.status !== "ok" || v.answer === null) return v;
    const got = await read(v.answer);
    if (got.problem !== undefined) {
      return { ...v, status: "error", answer: null, error: OUTPUT_BROKEN, retry: "output", discard: true };
    }
    keep(got.value);
    return v;
  };
  return {
    review: async (answer: Answer) => {
      const got = await read(answer.text);
      if (got.problem === undefined) return inner.review(answer);
      // 上限で切れた答えは、書き直しても同じ所で切れる
      if (answer.stopReason === "length" || fixes >= MAX_FIXES || !(await mayContinue())) return undefined;
      fixes++;
      return `答えの形が違います。直した JSON だけを、もう一度全部書いてください。\n${got.problem}`;
    },
    verdict: async (end: End) => checked(await inner.verdict(end)),
    conclude: async (verdict: Verdict<S>, closing: Closing<S>) =>
      checked(inner.conclude ? await inner.conclude(verdict, closing) : verdict),
    state: () => inner.state(),
  };
}
