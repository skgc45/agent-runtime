import {
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { z } from "zod";
import type { Metering } from "./metering.ts";
import { answerOf, type LiveRun } from "./run.ts";
import type { RunLedger } from "./ledger.ts";
import type { App, Shape, ToolContent, ToolScope } from "./types.ts";

export const REFUSED = JSON.stringify({ refused: "この会話からは呼べません" });

type Deps<S extends Shape> = {
  runs: ReadonlyMap<number, LiveRun<S>>;
  ledger: RunLedger;
  metering: Metering<S>;
  stop(conversationId: number, run: LiveRun<S>): void;
};

const textOf = (output: string | ToolContent[]): string =>
  typeof output === "string"
    ? output
    : output.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");

function scopeOf<S extends Shape>(
  run: LiveRun<S>,
  callId: string,
  metering: Metering<S>,
): ToolScope<S> {
  return {
    requestId: run.requestId,
    runId: run.runId,
    conversationId: run.conversationId,
    kind: run.kind,
    context: run.context,
    attempt: run.attempt,
    now: run.now,
    notes: run.notes,
    get calls() {
      return run.calls;
    },
    callId,
    markWrote: () => {
      run.wrote = true;
    },
    addUsage: (usage) => metering.addTool(run, usage),
  };
}

/** 道具の表を pi の道具にする。replay の道具だけ、落ちたあとに走り直してよいと宣言する */
export function piTools<S extends Shape>(
  table: App<S>["tools"],
  deps: Deps<S>,
): Record<string, ToolRegistration> {
  const out: Record<string, ToolRegistration> = {};
  for (const [name, tool] of Object.entries(table)) {
    const { $schema: _, ...schema } = z.toJSONSchema(tool.inputSchema) as Record<string, unknown>;
    out[name] = defineTool({
      name,
      description: tool.description,
      parameters: schema as Schema,
      ...(tool.replay ? { replay: "safe" as const } : {}),
      ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
      execute: async (args, api) => {
        const run = deps.runs.get(api.conversationId);
        if (!run) return { output: [{ type: "text", text: REFUSED }] };
        const output = await tool.run(args, scopeOf(run, api.callId, deps.metering));
        const call = { name, input: args as unknown, result: textOf(output) };
        run.record(api.callId, call);
        await deps.ledger.recordCall(run, api.callId, call, run.notes);
        return {
          output: typeof output === "string" ? [{ type: "text", text: output }] : output,
        };
      },
    }) as ToolRegistration;
  }
  return out;
}

/** 道具と、応答ごとの使用量・上限・検査を入れた登録簿。指示書は会話ごとに渡す */
export function buildRegistry<S extends Shape>(table: App<S>["tools"], deps: Deps<S>) {
  const tools = piTools(table, deps);
  const { metering, runs, ledger } = deps;
  const hooks = hook(GenerationTask, {
    beforeProviderRequest: async ({ model, payload }, api) => {
      await metering.reserve(api.conversationId, runs.get(api.conversationId), model, payload);
      return undefined;
    },
    afterResponse: async (message, api) => {
      const run = runs.get(api.conversationId);
      await metering.record(api.conversationId, run, message);
      if (!run) return;
      run.responses++;
      run.modelError = message.stopReason === "error" ? (message.errorMessage ?? "error") : null;
      await ledger.progress(run.requestId, { responses: run.responses, notes: run.notes });
      // 書き終えた答え（stop・length）の回はもう要求を出さないので、捨てずに通す
      if (run.stopped !== null || !["toolUse", "error"].includes(message.stopReason)) return;
      const turnsSpent =
        message.stopReason === "toolUse" && run.responses >= run.limits.maxTurns;
      run.stopped = turnsSpent
        ? { reason: "turns", message: null }
        : await metering.stopReason(run);
      if (run.stopped !== null) deps.stop(api.conversationId, run);
    },
    onYield: async (message, api) => {
      const run = runs.get(api.conversationId);
      if (!run) return undefined;
      const request = await run.gate.review(answerOf(message));
      await ledger.saveGate(run.requestId, run.gate.state());
      return request === undefined ? undefined : { kind: "continue" as const, continue: request };
    },
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "agent-runtime", tools: Object.values(tools), hooks: [hooks] }),
  );
  return { registry, tools };
}
