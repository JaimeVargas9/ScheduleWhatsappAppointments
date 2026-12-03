import { log } from '../util/log.js';

// Alerts for the person who runs the bot (OPS-03). They never contain client data.

export interface Notifier {
  readonly name: string;
  send(title: string, message: string): Promise<void>;
}

export class TelegramNotifier implements Notifier {
  readonly name = 'telegram';
  constructor(
    private token: string,
    private chatId: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(title: string, message: string) {
    const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: this.chatId, text: `${title}\n\n${message}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Telegram respondió ${res.status}`);
  }
}

export class NtfyNotifier implements Notifier {
  readonly name = 'ntfy';
  // url: full topic URL, e.g. https://ntfy.sh/agendo-alertas-x7k2 (or your own ntfy server).
  constructor(
    private url: string,
    private token?: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(title: string, message: string) {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        // Header values must be ASCII-safe: ntfy decodes RFC 2047 encoded titles.
        Title: `=?UTF-8?B?${Buffer.from(title).toString('base64')}?=`,
        Priority: 'high',
        Tags: 'warning',
        ...(this.token && { Authorization: `Bearer ${this.token}` }),
      },
      body: message,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy respondió ${res.status}`);
  }
}

export type AlertOptions = {
  // The same problem (same key) is reported again only after this long.
  dedupMs?: number;
  // Hard ceiling for all alerts together, so a storm never floods the phone.
  maxPerHour?: number;
  now?: () => number;
};

export class Alerts {
  private lastByKey = new Map<string, number>();
  private sent: number[] = [];
  private o: Required<AlertOptions>;

  constructor(
    private notifiers: Notifier[],
    opts: AlertOptions = {},
  ) {
    this.o = { dedupMs: 30 * 60_000, maxPerHour: 20, now: Date.now, ...opts };
  }

  get configured() {
    return this.notifiers.length > 0;
  }

  // Returns true if the alert went out (to at least one channel).
  async alert(key: string, title: string, message: string): Promise<boolean> {
    const now = this.o.now();
    if ((this.lastByKey.get(key) ?? -Infinity) > now - this.o.dedupMs) return false;
    log.warn({ alerta: key }, `${title}: ${message}`);
    this.sent = this.sent.filter((t) => t > now - 3_600_000);
    if (this.sent.length >= this.o.maxPerHour) return false;
    this.lastByKey.set(key, now);
    this.sent.push(now);
    const results = await Promise.allSettled(
      this.notifiers.map((n) => n.send(`⚠️ Agendo: ${title}`, message)),
    );
    results.forEach((r, i) => {
      if (r.status === 'rejected')
        log.error(
          { canal: this.notifiers[i]!.name, err: (r.reason as Error).message },
          'No se pudo enviar la alerta',
        );
    });
    return results.some((r) => r.status === 'fulfilled');
  }

  // When a problem is over: say so once, and let the next occurrence alert straight away.
  async resolved(key: string, title: string, message: string): Promise<void> {
    if (!this.lastByKey.delete(key)) return;
    log.info({ alerta: key }, `${title}: ${message}`);
    await Promise.allSettled(this.notifiers.map((n) => n.send(`✅ Agendo: ${title}`, message)));
  }
}

export function notifiersFromEnv(e: {
  ALERT_TELEGRAM_BOT_TOKEN?: string;
  ALERT_TELEGRAM_CHAT_ID?: string;
  ALERT_NTFY_URL?: string;
  ALERT_NTFY_TOKEN?: string;
}): Notifier[] {
  const out: Notifier[] = [];
  if (e.ALERT_TELEGRAM_BOT_TOKEN && e.ALERT_TELEGRAM_CHAT_ID)
    out.push(new TelegramNotifier(e.ALERT_TELEGRAM_BOT_TOKEN, e.ALERT_TELEGRAM_CHAT_ID));
  if (e.ALERT_NTFY_URL) out.push(new NtfyNotifier(e.ALERT_NTFY_URL, e.ALERT_NTFY_TOKEN));
  return out;
}
