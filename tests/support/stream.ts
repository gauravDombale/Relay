import assert from 'node:assert/strict';
import { waitFor } from './engine.ts';

export interface Message {
  readonly event: string;
  readonly id: string | undefined;
  readonly data: unknown;
}

/** Reads server-sent events over a real connection. */
export class StreamReader {
  readonly status: number;
  readonly headers: Headers;
  readonly messages: Message[] = [];
  readonly #controller: AbortController;
  /** Resolves when the server has ended the stream, or after `leave`. */
  readonly closed: Promise<void>;
  #isClosed = false;

  private constructor(response: Response, controller: AbortController) {
    this.status = response.status;
    this.headers = response.headers;
    this.#controller = controller;
    this.closed = this.#read(response)
      .catch(() => undefined)
      .then(() => {
        this.#isClosed = true;
      });
  }

  static async open(url: string, headers: Record<string, string>): Promise<StreamReader> {
    const controller = new AbortController();
    const response = await fetch(url, { headers, signal: controller.signal });
    return new StreamReader(response, controller);
  }

  async #read(response: Response): Promise<void> {
    assert.ok(response.body);
    let text = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const blocks = text.split('\n\n');
      text = blocks.pop() ?? '';
      for (const block of blocks) {
        const fields = new Map(
          block.split('\n').map((line) => {
            const at = line.indexOf(': ');
            return [line.slice(0, at), line.slice(at + 2)];
          }),
        );
        const data = fields.get('data');
        if (data === undefined) continue;
        const parsed: unknown = JSON.parse(data);
        this.messages.push({
          event: fields.get('event') ?? 'message',
          id: fields.get('id'),
          data: parsed,
        });
      }
    }
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** The numbers of the events received so far. */
  get seqs(): number[] {
    return this.messages.flatMap(({ event, id }) => (event === 'message' ? [Number(id)] : []));
  }

  has(event: string): boolean {
    return this.messages.some((message) => message.event === event);
  }

  until(what: string, check: () => boolean): Promise<true> {
    return waitFor(what, () => Promise.resolve(check() || undefined));
  }

  async leave(): Promise<void> {
    this.#controller.abort();
    await this.closed;
  }
}
