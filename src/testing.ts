import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export { MemoryStorage } from "@earendil-works/pi-durable";
export { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
export { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
export { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
export { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
export { shapeOf } from "./core.ts";

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url).href), "utf8"),
) as {
  dependencies: Record<string, string>;
};

/** 使っている pi の版。評価の記録に残す */
export const PI_VERSION = manifest.dependencies["@earendil-works/pi-durable"] as string;
