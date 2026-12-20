import { afterEach, beforeEach, vi } from "vitest";

let outbound: string[] = [];
beforeEach(() => {
  outbound = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      outbound.push(url);
      throw new Error(`テストから外へ通信しようとした: ${url}`);
    }),
  );
});
afterEach(() => {
  if (outbound.length > 0) throw new Error(`差し替えていない通信: ${outbound.join(", ")}`);
});
