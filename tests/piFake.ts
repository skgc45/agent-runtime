// Anthropic の Messages API（stream）の代わり。pi-ai はこの形の SSE を読む
type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

export type PiReply = {
  blocks: Block[];
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  stop?: "max_tokens" | "refusal";
  model?: string;
};

const sse = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`;

export function streamOf(reply: PiReply, id = "msg_1"): string {
  const u = reply.usage ?? { input: 100, output: 20 };
  const stop =
    reply.stop ?? (reply.blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
  let out = sse("message_start", {
    message: {
      id,
      type: "message",
      role: "assistant",
      model: reply.model ?? "claude-sonnet-5-6",
      content: [],
      stop_reason: null,
      usage: {
        input_tokens: u.input,
        output_tokens: 1,
        cache_read_input_tokens: u.cacheRead ?? 0,
        cache_creation_input_tokens: u.cacheWrite ?? 0,
      },
    },
  });
  reply.blocks.forEach((b, index) => {
    if (b.type === "text") {
      out += sse("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += sse("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else {
      out += sse("content_block_start", {
        index,
        content_block: { type: "tool_use", id: b.id, name: b.name, input: {} },
      });
      out += sse("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
      });
    }
    out += sse("content_block_stop", { index });
  });
  out += sse("message_delta", { delta: { stop_reason: stop }, usage: { output_tokens: u.output } });
  out += sse("message_stop", {});
  return out;
}

type Body = { messages: unknown[]; [k: string]: unknown };
type Thread = { type: "create" } | { type: "continue"; previous_message_id: string };

const contentOf = (reply: PiReply) =>
  reply.blocks.map((b) =>
    b.type === "text"
      ? { type: "text", text: b.text }
      : { type: "tool_use", id: b.id, name: b.name, input: b.input },
  );

/**
 * 呼ばれるたびに次の返事を返す。pi-ai は message threads で続きの回に差分だけを送るので、
 * サーバと同じく応答IDごとに会話を覚え、bodies にはモデルに見える全文を、sent には送られたままを残す
 */
export function fakeAnthropic(replies: PiReply[]) {
  const queue = [...replies];
  const bodies: Body[] = [];
  const sent: Body[] = [];
  const threads = new Map<string, Body>();
  let seq = 0;
  const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("api.anthropic.com")) throw new Error(`unexpected fetch ${url}`);
    const raw = JSON.parse(String(init?.body)) as Body & { thread?: Thread };
    sent.push(raw);
    const { thread, ...rest } = raw;
    let full: Body = rest;
    if (thread?.type === "continue") {
      const base = threads.get(thread.previous_message_id);
      if (!base) throw new Error(`unknown thread ${thread.previous_message_id}`);
      threads.delete(thread.previous_message_id);
      full = { ...base, ...rest, messages: [...base.messages, ...rest.messages] };
    }
    bodies.push(full);
    const next = queue.shift();
    if (!next) throw new Error("no more replies");
    const id = `msg_${++seq}`;
    if (thread) {
      threads.set(id, {
        ...full,
        messages: [...full.messages, { role: "assistant", content: contentOf(next) }],
      });
    }
    return new Response(streamOf(next, id), { headers: { "content-type": "text/event-stream" } });
  };
  return { fetchMock, bodies, sent };
}
