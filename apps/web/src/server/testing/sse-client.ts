import { expect } from "vitest";

export interface SseMessage {
  readonly event: string;
  readonly data: string;
  readonly retry?: number;
}

/** Splits one server-sent event block into the fields an `EventSource` would see. */
function parseBlock(block: string): SseMessage {
  const fields = new Map<string, string>();
  for (const line of block.split("\n")) {
    const colon = line.indexOf(": ");
    fields.set(line.slice(0, colon), line.slice(colon + 2));
  }
  const retry = fields.get("retry");
  return {
    event: fields.get("event") ?? "message",
    data: fields.get("data") ?? "",
    ...(retry === undefined ? {} : { retry: Number(retry) }),
  };
}

/** Test-only: reads a server-sent event response message by message, as a browser would. */
export class SseClient {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffered = "";

  constructor(response: Response) {
    expect(response.status).toBe(200);
    if (response.body === null) {
      throw new Error("the response has no body");
    }
    this.reader = response.body.getReader();
  }

  /** The next message, or `undefined` once the server has closed the connection. */
  async next(): Promise<SseMessage | undefined> {
    for (;;) {
      const end = this.buffered.indexOf("\n\n");
      if (end >= 0) {
        const block = this.buffered.slice(0, end);
        this.buffered = this.buffered.slice(end + 2);
        return parseBlock(block);
      }
      const { done, value } = await this.reader.read();
      if (done) {
        return undefined;
      }
      this.buffered += this.decoder.decode(value, { stream: true });
    }
  }

  /** The next message with this event name, skipping the others; fails when the server closes. */
  async nextOf(event: string): Promise<SseMessage> {
    for (;;) {
      const message = await this.next();
      if (message === undefined) {
        throw new Error(`the connection closed before a "${event}" message`);
      }
      if (message.event === event) {
        return message;
      }
    }
  }

  /** Everything received until the server closes the connection. */
  async rest(): Promise<readonly SseMessage[]> {
    const messages: SseMessage[] = [];
    for (let message = await this.next(); message !== undefined; message = await this.next()) {
      messages.push(message);
    }
    return messages;
  }

  /** What the server sees when the browser goes away. */
  close(): Promise<void> {
    return this.reader.cancel();
  }
}
