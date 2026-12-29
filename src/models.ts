import type { AssistantMessage, AssistantMessageEvent, CredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { patient } from "./stall.ts";
import type { ModelOptions } from "./types.ts";

const PROVIDER = "anthropic";

/** allow が断ったとき、pi-ai が errorMessage に書く文 */
export const KEY_READ_FAILED = /Credential store read failed/;

const UNREADABLE = /^Could not parse Anthropic SSE event/;

/** pi は、イベントの途中で終わった応答を一時的な失敗と見ない。送り直す文に替え、応答の断片も残さない */
export function markCut(message: AssistantMessage): AssistantMessage {
  if (message.stopReason === "error" && UNREADABLE.test(message.errorMessage ?? "")) {
    message.errorMessage = "Anthropic stream ended before message_stop";
  }
  return message;
}

function keyStore(key: string, allow: () => Promise<void>): CredentialStore {
  const cred = { type: "api_key", key } as const;
  return {
    // 再開ややり直しも含め、どの要求も鍵を読む。上限の判定をここに置くと素通りが無い
    read: async (id) => {
      if (!id.startsWith(PROVIDER)) return undefined;
      await allow();
      return cred;
    },
    list: async () => [{ providerId: PROVIDER, type: "api_key" }],
    modify: async () => {
      throw new Error("read only");
    },
    delete: async () => {},
  };
}

/** 出力の上限に合う提供元の名前。pi は会話ごとの上限を持たないので、値ごとに提供元を分ける */
export function providerFor(maxTokens: number | undefined, customCaps: number[]): string {
  if (maxTokens === undefined) return PROVIDER;
  if (!customCaps.includes(maxTokens)) throw new Error(`未登録の出力上限: ${maxTokens}`);
  return `${PROVIDER}-${maxTokens}`;
}

type Anthropic = ReturnType<typeof anthropicProvider>;

export function runtimeModels(
  o: ModelOptions,
  allow: () => Promise<void>,
  summarize: (
    session: string | undefined,
    signal: AbortSignal | undefined,
    send: () => Promise<AssistantMessage>,
  ) => Promise<AssistantMessage>,
  /** 会話の応答の途中。要約の応答は来ない */
  heard: (session: string | undefined, event: AssistantMessageEvent) => void,
) {
  const capped = (provider: Anthropic, id: string, cap?: number): Anthropic => {
    const limit = <M extends { id: string; maxTokens: number; compat?: object }>(m: M): M => ({
      ...m,
      maxTokens: cap ?? o.outputCaps[m.id] ?? m.maxTokens,
      ...(id === PROVIDER ? {} : { provider: id }),
      ...(o.messageThreads === undefined
        ? {}
        : { compat: { ...m.compat, supportsMessageThreads: o.messageThreads } }),
    });
    const send = { fetch: patient((...a) => (o.fetch ?? fetch)(...a), o.idleTimeoutMs) };
    return {
      ...provider,
      id,
      getModels: () => provider.getModels().map(limit),
      stream: (model, context, options) =>
        provider.stream(model, context, { ...options, ...send } as typeof options),
      streamSimple: (model, context, options) =>
        provider.streamSimple(model, context, { ...options, ...send }),
    };
  };
  const models = createModels({ credentials: keyStore(o.apiKey, allow) });
  const base = anthropicProvider();
  models.setProvider(capped(base, PROVIDER));
  for (const cap of o.customCaps) {
    models.setProvider(capped(base, providerFor(cap, o.customCaps), cap));
  }
  // pi が completeSimple を使うのは会話の要約だけで、要約は回のフックを通らない
  const stream = models.streamSimple.bind(models);
  models.completeSimple = (model, context, options) =>
    summarize(options?.sessionId, options?.signal, async () =>
      markCut(await stream(model, context, options).result()),
    );
  models.streamSimple = (model, context, options) => {
    const events = stream(model, context, options);
    const each = events[Symbol.asyncIterator].bind(events);
    events[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: each }) {
        heard(options?.sessionId, event);
        yield event;
      }
    };
    return events;
  };
  return models;
}
