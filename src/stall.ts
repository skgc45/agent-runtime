import { APP_TIMEOUT_MS, within } from "./within.ts";

/** pi が一時的な失敗と見て送り直す文 */
const stalled = (ms: number) => new Error(`Model response timed out: ${ms}ms`);

/** 応答が始まらない、または途中で黙ったら切る。SDK の時間切れは応答が始まるまでしか見ない */
export function patient(send: typeof fetch, ms = APP_TIMEOUT_MS): typeof fetch {
  return async (input, init) => {
    const stall = new AbortController();
    const wait = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await within(work, ms, stalled(ms));
      } catch (cause) {
        stall.abort(cause);
        throw cause;
      }
    };
    const signal = init?.signal ? AbortSignal.any([init.signal, stall.signal]) : stall.signal;
    const response = await wait(send(input, { ...init, signal }));
    if (!response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await wait(reader.read());
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, response);
  };
}
