import { type LogFields, log, reasonOf } from "./log.ts";

const RESET = /caused object to be reset|reset because its code was updated/;
const RETRY_WAIT_MS = 1_000;

/** Cloudflare 側で Durable Object が落ち直したか。ストレージの確定が30秒を超えたときなど */
export function isRuntimeReset(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  return (
    (cause as { durableObjectReset?: boolean }).durableObjectReset === true ||
    RESET.test(cause.message)
  );
}

type Ask<In, Out> = { ask(input: In): Promise<Out> };

export type RetryOptions<In> = {
  /** やり直してよい回。同じ requestId で聞き直すので、再開中の回に合流する */
  retryable: (input: In) => boolean;
  logFields?: (input: In) => LogFields;
  wait?: (ms: number) => Promise<void>;
};

/** Durable Object が落ち直した回を、新しい stub で1回だけやり直す。In はアプリの stub が受ける形 */
export function runtimeAsker<In, Out>(
  open: () => Ask<In, Out>,
  { retryable, logFields, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }: RetryOptions<In>,
): Ask<In, Out> {
  return {
    async ask(input: In): Promise<Out> {
      try {
        return await open().ask(input);
      } catch (cause) {
        if (!(retryable(input) && isRuntimeReset(cause))) throw cause;
        log("agent.runtime_reset", { ...logFields?.(input), reason: reasonOf(cause) });
        await wait(RETRY_WAIT_MS);
        return open().ask(input);
      }
    },
  };
}
