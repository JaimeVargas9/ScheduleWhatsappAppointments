// Protections against abuse and overload of the local model (SEG-03 / REN-01).

export class DeadlineError extends Error {
  constructor() {
    super('Se ha agotado el tiempo para responder este mensaje');
  }
}

// Sliding windows per phone number, in memory.
// ponytail: per-process counters; if the bot ever runs as several processes they belong in MySQL.
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private warned = new Map<string, number>();

  constructor(
    private perMinute: number,
    private perHour: number,
    private now: () => number = Date.now,
  ) {}

  // 'ok', or 'limited' the first time a number goes over (time to warn it), then 'silent'.
  hit(key: string): 'ok' | 'limited' | 'silent' {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - 3_600_000);
    const lastMinute = recent.filter((t) => t > now - 60_000).length;
    if (lastMinute >= this.perMinute || recent.length >= this.perHour) {
      this.hits.set(key, recent);
      if ((this.warned.get(key) ?? 0) > now) return 'silent';
      this.warned.set(key, now + 60_000);
      return 'limited';
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.sweep(now);
    return 'ok';
  }

  private sweep(now: number) {
    for (const [k, list] of this.hits) if (!list.some((t) => t > now - 3_600_000)) this.hits.delete(k);
    for (const [k, until] of this.warned) if (until <= now) this.warned.delete(k);
  }
}

// At most `size` conversations talk to the model at once; the rest wait in order.
export class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private size: number) {}

  get waiting() {
    return this.queue.length;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.size) {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this.queue = this.queue.filter((g) => g !== go);
          reject(signal!.reason);
        };
        signal?.addEventListener('abort', cancel, { once: true });
        this.queue.push(go);
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

// Runs fn with an AbortSignal that fires after `ms`; rejects with DeadlineError at that point.
export function withDeadline<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort(new DeadlineError());
      reject(new DeadlineError());
    }, ms);
    fn(controller.signal).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(controller.signal.aborted ? new DeadlineError() : e);
      },
    );
  });
}

export type InboundLimits = {
  maxChars: number;
  rate: RateLimiter;
  llm: Semaphore;
  deadlineMs: number;
};

export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  const chars = [...text];
  return chars.length <= max
    ? { text, truncated: false }
    : { text: chars.slice(0, max).join(''), truncated: true };
}
