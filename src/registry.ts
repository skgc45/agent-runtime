import {
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { z } from "zod";
import type { Metering } from "./metering.ts";
import { answerOf, type LiveRun, type Stop } from "./run.ts";
import type { RunLedger } from "./ledger.ts";
import { log, reasonOf } from "./log.ts";
import type { App, Shape, ToolContent, ToolScope } from "./types.ts";
import { APP_TIMEOUT_MS, within } from "./within.ts";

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
  signal: AbortSignal,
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
    signal,
    markWrote: () => {
      run.wrote = true;
    },
    addUsage: (usage) => metering.addTool(run, usage),
  };
}

/** 返らない道具を待ち続けない。約束は止められないので、signal を見ない道具は裏で動き続ける */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cut = () => {};
  const aborted = new Promise<never>((_, reject) => {
    cut = () => reject(signal.reason);
    if (signal.aborted) cut();
    else signal.addEventListener("abort", cut, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", cut);
  }
}

/** 止めた回を pi から降ろす。要求の途中で切ると使用量が届かないので、応答と道具が終わってから */
export function haltIfIdle<S extends Shape>(run: LiveRun<S>, halt: () => void): void {
  if (run.stopped !== null && run.idle) halt();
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
      execute: async (args, api, context) => {
        const run = deps.runs.get(api.conversationId);
        if (!run) return { output: [{ type: "text", text: REFUSED }] };
        if (run.stopped !== null) return { output: [{ type: "text", text: REFUSED }] };
        run.doing.set(api.callId, name);
        const limitMs = tool.timeoutMs ?? APP_TIMEOUT_MS;
        const late = new AbortController();
        const timer = setTimeout(
          () => late.abort(new Error(`${name} が ${limitMs}ms で返らない`)),
          limitMs,
        );
        const dropped = context.abortSignal;
        const signal = dropped ? AbortSignal.any([dropped, late.signal]) : late.signal;
        try {
          const scope = scopeOf(run, api.callId, deps.metering, signal);
          const output = await untilAborted((async () => tool.run(args, scope))(), signal);
          const call = { name, input: args as unknown, result: textOf(output) };
          run.record(api.callId, call);
          await deps.ledger.recordCall(run, api.callId, call, run.notes);
          return {
            output: typeof output === "string" ? [{ type: "text", text: output }] : output,
          };
        } catch (cause) {
          if (dropped?.aborted) throw cause;
          if (late.signal.aborted && !tool.replay) run.wrote = true;
          const failure = { name, reason: reasonOf(cause) };
          log("agent.tool_failed", { runId: run.runId, ...failure });
          run.fail(api.callId, failure);
          await deps.ledger.recordFailure(run, api.callId, failure);
          throw cause;
        } finally {
          clearTimeout(timer);
          run.doing.delete(api.callId);
          haltIfIdle(run, () => deps.stop(api.conversationId, run));
        }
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
    // 道具の間・列で待つ間・再試行を待つ間に、上限を過ぎていることがある
    beforeRequest: async (_, api, context) => {
      const run = runs.get(api.conversationId);
      if (!run) return undefined;
      const over = await metering.overLimit(run);
      run.stopped ??= over; // 待つ間に stop が入っていることがある
      const signal = context.abortSignal;
      if (run.stopped === null || !signal) return undefined;
      deps.stop(api.conversationId, run);
      // フックの例外は飲み込まれて要求が出るので、降ろされるまで待つ
      return untilAborted(new Promise<never>(() => {}), signal);
    },
    beforeProviderRequest: async ({ model, payload }, api) => {
      const run = runs.get(api.conversationId);
      if (run) {
        run.asked = true;
        run.asking = true;
      }
      await metering.reserve(api.conversationId, run, model, payload);
      return undefined;
    },
    afterResponse: async (message, api) => {
      const run = runs.get(api.conversationId);
      if (run) run.asking = false;
      await metering.record(api.conversationId, run, message);
      if (!run) return;
      if (message.stopReason !== "error") run.responses++;
      run.modelError = message.stopReason === "error" ? (message.errorMessage ?? "error") : null;
      await ledger.progress(run.requestId, { responses: run.responses, notes: run.notes });
      // 書き終えた答え（stop・length）の回はもう要求を出さないので、捨てずに通す
      if (!["toolUse", "error"].includes(message.stopReason)) return;
      if (run.stopped !== null) return deps.stop(api.conversationId, run);
      const turnsSpent =
        message.stopReason === "toolUse" && run.responses >= run.limits.maxTurns;
      const reason: Stop | null = turnsSpent
        ? { reason: "turns", message: null }
        : await metering.stopReason(run);
      run.stopped ??= reason;
      if (run.stopped !== null) deps.stop(api.conversationId, run);
    },
    onYield: async (message, api) => {
      const run = runs.get(api.conversationId);
      if (!run || run.stopped?.reason === "user") return undefined;
      try {
        const request = await within(run.gate.review(answerOf(message)));
        await ledger.saveGate(run.requestId, run.gate.state());
        return request === undefined ? undefined : { kind: "continue" as const, continue: request };
      } catch (cause) {
        run.gateError = reasonOf(cause);
        await ledger.saveGateError(run.requestId, run.gateError);
        return undefined;
      }
    },
  });
  // 書く道具が終わり、pi が結果を確定する前に落ちた。中断と伝えると、モデルがもう一度書く
  const recovered = hook(ToolTask, {
    afterTool: async (call, result, api) => {
      if (!result.diagnostics?.some((d) => d.code === "interrupted")) return undefined;
      const done = runs.get(api.conversationId)?.callOf(call.id);
      return done && { output: [{ type: "text" as const, text: done.result }] };
    },
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "agent-runtime", tools: Object.values(tools), hooks: [hooks, recovered] }),
  );
  return { registry, tools };
}
