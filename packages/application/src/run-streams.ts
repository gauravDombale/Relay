import { ApplicationError } from './errors.ts';
import type { Identity } from './identity.ts';
import type { RunEvent, TenantStores } from './ports.ts';

/** FINISHED: nothing more can happen. RESYNC: events are missing, so the run must be read again. */
export type StreamEnd = 'FINISHED' | 'RESYNC' | 'UNAVAILABLE';

export interface StreamClient {
  /** False while earlier events are still on their way. Then nothing more is read for it. */
  ready(): boolean;
  send(events: readonly RunEvent[]): void;
  /** Called at most once. Nothing follows it. */
  end(reason: StreamEnd): void;
}

export interface Subscription {
  /** Looks for news now. For a client that is ready again. */
  wake(): void;
  stop(): void;
}

export interface StreamLimits {
  /** How often a watched run is read, however many clients watch it. */
  readonly intervalMs: number;
  readonly total: number;
  readonly perIdentity: number;
  /** The most events that one client can hold in memory. */
  readonly batch: number;
  /** Below the pool size, so that streams never take every connection from normal requests. */
  readonly concurrentReads: number;
}

/** From ADR 0006. */
export const streamLimits: StreamLimits = {
  intervalMs: 1_000,
  total: 100,
  perIdentity: 5,
  batch: 256,
  concurrentReads: 3,
};

interface News {
  readonly events: readonly RunEvent[];
  readonly more: boolean;
  readonly lastSeq: bigint;
  readonly finished: boolean;
}

/** Lets a few pieces of work run at the same time. The others wait in order. */
class Gate {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(places: number) {
    this.#free = places;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#free += 1;
      else next();
    }
  }
}

/**
 * One run that somebody watches. PostgreSQL is the only buffer: every client has a position, and
 * each read starts after the position of the client that is furthest behind. So catching up and
 * following live are the same thing, and no event can get lost between them.
 */
class WatchedRun {
  readonly #positions = new Map<StreamClient, bigint>();
  readonly #read: (after: bigint) => Promise<News | undefined>;
  readonly #intervalMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #onEmpty: () => void;
  #timer: NodeJS.Timeout | undefined;
  #reading = false;
  #again = false;

  constructor(options: {
    readonly read: (after: bigint) => Promise<News | undefined>;
    readonly intervalMs: number;
    readonly onError: (error: unknown) => void;
    readonly onEmpty: () => void;
  }) {
    this.#read = options.read;
    this.#intervalMs = options.intervalMs;
    this.#onError = options.onError;
    this.#onEmpty = options.onEmpty;
  }

  add(client: StreamClient, after: bigint): Subscription {
    this.#positions.set(client, after);
    const wake = () => {
      if (this.#positions.has(client)) this.#look();
    };
    wake();
    return {
      wake,
      stop: () => {
        this.#remove(client);
      },
    };
  }

  endAll(reason: StreamEnd): void {
    for (const client of [...this.#positions.keys()]) this.#end(client, reason);
  }

  #end(client: StreamClient, reason: StreamEnd): void {
    if (this.#remove(client)) client.end(reason);
  }

  #remove(client: StreamClient): boolean {
    if (!this.#positions.delete(client)) return false;
    if (this.#positions.size === 0) {
      clearTimeout(this.#timer);
      this.#onEmpty();
    }
    return true;
  }

  #look(): void {
    this.#again = true;
    if (!this.#reading) void this.#readUntilQuiet();
  }

  async #readUntilQuiet(): Promise<void> {
    this.#reading = true;
    clearTimeout(this.#timer);
    try {
      let more = false;
      while (more || this.#again) {
        this.#again = false;
        more = await this.#readOnce();
      }
    } catch (error) {
      // The clients ask again by themselves, and then they also learn the reason.
      this.#onError(error);
      this.endAll('UNAVAILABLE');
    } finally {
      this.#reading = false;
    }
    if (this.#positions.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#look();
    }, this.#intervalMs);
  }

  /** Returns true if there is more to read at once. */
  async #readOnce(): Promise<boolean> {
    // Fixed before reading. A client that joins meanwhile may need earlier events than these.
    const readers = [...this.#positions].filter(([client]) => client.ready());
    const [first, ...others] = readers.map(([, position]) => position);
    if (first === undefined) return false;
    const news = await this.#read(others.reduce((a, b) => (b < a ? b : a), first));
    if (news === undefined) {
      this.endAll('UNAVAILABLE');
      return false;
    }
    for (const [client, position] of readers) {
      if (this.#positions.has(client)) this.#deliver(client, position, news);
    }
    return news.more;
  }

  #deliver(client: StreamClient, position: bigint, news: News): void {
    const events = news.events.filter(({ seq }) => BigInt(seq) > position);
    const [first] = events;
    const last = events.at(-1);
    // Numbers have no gaps, so a missing one was removed.
    const complete =
      first === undefined
        ? news.more || position === news.lastSeq
        : BigInt(first.seq) === position + 1n;
    if (!complete) {
      this.#end(client, 'RESYNC');
      return;
    }
    const reached = last === undefined ? position : BigInt(last.seq);
    if (last !== undefined) {
      this.#positions.set(client, reached);
      client.send(events);
    }
    if (news.finished && reached >= news.lastSeq) this.#end(client, 'FINISHED');
  }
}

/** Sends the events of runs to many clients, with one reader per run. */
export class RunStreams {
  readonly #stores: Pick<TenantStores, 'inTenant'>;
  readonly #limits: StreamLimits;
  readonly #onError: (error: unknown) => void;
  readonly #gate: Gate;
  readonly #runs = new Map<string, WatchedRun>();
  readonly #open = new Map<string, number>();
  #total = 0;
  #closed = false;

  constructor(
    stores: Pick<TenantStores, 'inTenant'>,
    onError: (error: unknown) => void,
    limits: Partial<StreamLimits> = {},
  ) {
    this.#stores = stores;
    this.#onError = onError;
    this.#limits = { ...streamLimits, ...limits };
    this.#gate = new Gate(this.#limits.concurrentReads);
  }

  /** Streams that are open now. */
  get size(): number {
    return this.#total;
  }

  /** Runs that are read regularly now. */
  get watched(): number {
    return this.#runs.size;
  }

  /** Takes a place, or refuses. Call the returned function once to give the place back. */
  reserve(identity: Identity): () => void {
    if (this.#closed) {
      throw new ApplicationError('TEMPORARILY_UNAVAILABLE', 'The service is stopping');
    }
    const key = `${identity.kind}:${identity.id}`;
    const own = this.#open.get(key) ?? 0;
    if (own >= this.#limits.perIdentity) {
      throw new ApplicationError('TOO_MANY_STREAMS', 'You have too many open event streams');
    }
    if (this.#total >= this.#limits.total) {
      throw new ApplicationError('TOO_MANY_STREAMS', 'There are too many open event streams');
    }
    this.#open.set(key, own + 1);
    this.#total += 1;
    return () => {
      const left = (this.#open.get(key) ?? 0) - 1;
      if (left > 0) this.#open.set(key, left);
      else this.#open.delete(key);
      this.#total -= 1;
    };
  }

  /** The caller must have checked that this person may read the run. */
  watch(
    { tenantId, runId }: { readonly tenantId: string; readonly runId: string },
    after: string,
    client: StreamClient,
  ): Subscription {
    const key = `${tenantId}/${runId}`;
    let run = this.#runs.get(key);
    if (run === undefined) {
      run = new WatchedRun({
        read: (position) => this.#gate.run(() => this.#load(tenantId, runId, position)),
        intervalMs: this.#limits.intervalMs,
        onError: this.#onError,
        onEmpty: () => this.#runs.delete(key),
      });
      this.#runs.set(key, run);
    }
    return run.add(client, BigInt(after));
  }

  /** Ends every stream and accepts no new one. */
  close(): void {
    this.#closed = true;
    for (const run of [...this.#runs.values()]) run.endAll('UNAVAILABLE');
  }

  #load(tenantId: string, runId: string, after: bigint): Promise<News | undefined> {
    const { batch } = this.#limits;
    return this.#stores.inTenant(tenantId, async (store) => {
      // The state first: if the run has finished here, the events read next are all there are.
      const progress = await store.findProgress(runId);
      if (progress === undefined) return undefined;
      const events = await store.listEvents(runId, String(after), batch);
      return {
        events,
        more: events.length === batch,
        lastSeq: BigInt(progress.lastSeq),
        finished: progress.finished,
      };
    });
  }
}
