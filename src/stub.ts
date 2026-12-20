import { log, reasonOf } from "./log.ts";
import type { Asker, AskInput, AskResult, Shape } from "./types.ts";

const RESET = /caused object to be reset/;
const RETRY_WAIT_MS = 1_000;

/** Cloudflare 側で Durable Object が落ち直したか。ストレージの確定が30秒を超えたときなど */
export function isRuntimeReset(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  return (
    (cause as { durableObjectReset?: boolean }).durableObjectReset === true ||
    RESET.test(cause.message)
  );
}

/** retryable な回は、Durable Object が落ち直したら新しい stub で1回だけやり直す。同じ requestId なので、再開中の回に合流する */
export function runtimeAsker<S extends Shape>(
  open: () => Asker<S>,
  retryable: (input: AskInput<S>) => boolean,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Asker<S> {
  return {
    async ask(input: AskInput<S>): Promise<AskResult<S>> {
      try {
        return await open().ask(input);
      } catch (cause) {
        if (!(retryable(input) && isRuntimeReset(cause))) throw cause;
        log("agent.runtime_reset", { kind: input.kind, reason: reasonOf(cause) });
        await wait(RETRY_WAIT_MS);
        return open().ask(input);
      }
    },
  };
}
