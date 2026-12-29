import type { WatchEvent } from "./types.ts";

// 読み手が遅れてこれだけ溜まったら切る。回の側は待たない
const MAX_WAITING_BYTES = 1_000_000;

const encoder = new TextEncoder();
const lineOf = (event: WatchEvent): Uint8Array => encoder.encode(`${JSON.stringify(event)}\n`);

type Reader = { send(event: WatchEvent): void; close(): void };

/** 走っている回の途中を、見ている人に流す。1行に1つの JSON */
export class Watchers {
  readonly #readers = new Map<string, Set<Reader>>();
  /** 書きかけの文。途中から見始めた人に渡す */
  readonly #drafts = new Map<string, string>();

  emit(requestId: string, event: WatchEvent): void {
    if (event.type === "reset") {
      if (!this.#drafts.delete(requestId)) return;
    } else if (event.type === "text") {
      this.#drafts.set(requestId, (this.#drafts.get(requestId) ?? "") + event.text);
    }
    for (const reader of [...(this.#readers.get(requestId) ?? [])]) reader.send(event);
  }

  end(requestId: string): void {
    this.#drafts.delete(requestId);
    for (const reader of [...(this.#readers.get(requestId) ?? [])]) {
      reader.send({ type: "done" });
      reader.close();
    }
  }

  open(requestId: string, first: WatchEvent[]): ReadableStream<Uint8Array> {
    const readers = this.#readers.get(requestId) ?? new Set<Reader>();
    this.#readers.set(requestId, readers);
    const drop = (reader: Reader) => {
      readers.delete(reader);
      if (readers.size === 0 && this.#readers.get(requestId) === readers) this.#readers.delete(requestId);
    };
    let reader: Reader;
    // DO の RPC が通すのは type: "bytes" の stream だけ
    return new ReadableStream({
      type: "bytes",
      start: (controller) => {
        reader = {
          send: (event) => {
            if ((controller.desiredSize ?? 0) > 0) return controller.enqueue(lineOf(event));
            drop(reader);
            controller.error(new Error("読み取りが遅れています"));
          },
          close: () => {
            if (!readers.has(reader)) return;
            drop(reader);
            controller.close();
          },
        };
        readers.add(reader);
        const draft = this.#drafts.get(requestId);
        for (const event of first) reader.send(event);
        if (draft) reader.send({ type: "text", text: draft });
      },
      cancel: () => drop(reader),
    }, { highWaterMark: MAX_WAITING_BYTES });
  }
}

export const finishedStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    type: "bytes",
    start(controller) {
      controller.enqueue(lineOf({ type: "done" }));
      controller.close();
    },
  });
