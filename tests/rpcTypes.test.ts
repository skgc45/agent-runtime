import { expectTypeOf, it } from "vitest";
import type { Approval, Progress, Turn, UsageReport } from "../src/index.ts";

interface Runtime extends Rpc.DurableObjectBranded {
  progress(): Promise<Progress | null>;
  approvals(): Promise<Approval[]>;
  turns(): Promise<Turn[]>;
  usage(): Promise<UsageReport>;
}
type Got<K extends keyof Runtime & string> = Awaited<ReturnType<DurableObjectStub<Runtime>[K]>>;

it("別の Worker から呼んでも、戻り値の型が残る", () => {
  expectTypeOf<NonNullable<Got<"progress">>["calls"]>().toEqualTypeOf<string[]>();
  expectTypeOf<Got<"approvals">[number]["reason"]>().toEqualTypeOf<string>();
  expectTypeOf<Got<"turns">[number]["text"]>().toEqualTypeOf<string>();
  expectTypeOf<Got<"usage">["usd"]>().toEqualTypeOf<number>();
});
