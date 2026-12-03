// NEG-02: messages the bot sends on its own (panel notices, reminders) go out one at a time per
// business, spaced and with random jitter, and with an hourly ceiling. Bursts of identical-looking
// messages are what gets WhatsApp numbers flagged. Replies to clients do not go through here.

export type SendQueueOptions = {
  minGapMs?: number;
  jitterMs?: number;
  maxPerHour?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

export class SendQueue {
  private tails = new Map<string, Promise<unknown>>();
  private last = new Map<string, number>();
  private sent = new Map<string, number[]>();
  private o: Required<SendQueueOptions>;

  constructor(opts: SendQueueOptions = {}) {
    this.o = {
      minGapMs: 8_000,
      jitterMs: 7_000,
      maxPerHour: 40,
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      random: Math.random,
      ...opts,
    };
  }

  // Waits for its turn, then runs fn. Rejects without sending when the hourly ceiling is reached.
  run<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const turn = (this.tails.get(tenantId) ?? Promise.resolve()).then(async () => {
      const now = this.o.now();
      const recent = (this.sent.get(tenantId) ?? []).filter((t) => t > now - 3_600_000);
      if (recent.length >= this.o.maxPerHour)
        throw new Error('se ha llegado al máximo de mensajes automáticos por hora; se reintentará más tarde');
      const wait =
        (this.last.get(tenantId) ?? -Infinity) + this.o.minGapMs + this.o.random() * this.o.jitterMs - now;
      if (wait > 0) await this.o.sleep(wait);
      const at = this.o.now();
      this.last.set(tenantId, at);
      this.sent.set(tenantId, [...recent, at]);
      return fn();
    });
    this.tails.set(
      tenantId,
      turn.catch(() => undefined),
    );
    return turn;
  }
}
