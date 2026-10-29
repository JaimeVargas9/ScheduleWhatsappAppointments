import { DateTime } from 'luxon';
import { createUser } from '../src/admin/auth.js';
import { createAdminApp, type AdminDeps } from '../src/admin/server.js';
import { BookingService } from '../src/booking/service.js';
import { SyncWorker } from '../src/sync/worker.js';
import type { SessionManager } from '../src/whatsapp/manager.js';
import { fakeGoogle } from './fakes.js';
import { exampleTenant, testDb } from './helpers.js';

// A panel with an "admin" user (password secreto1234), fake Google and a fake WhatsApp manager.
export async function setup(over: Partial<AdminDeps> = {}) {
  const tenant = exampleTenant({ google: { calendar_id: 'cal', spreadsheet_id: 'sheet', pestana: 'Citas' } });
  const db = await testDb(tenant);
  await createUser(db, { username: 'admin', password: 'secreto1234', role: 'admin' });
  const g = fakeGoogle();
  const worker = new SyncWorker(db, g.google);
  const booking = new BookingService(
    db,
    g.google,
    () => DateTime.fromISO('2026-10-27T08:00', { zone: 'Europe/Madrid' }),
    () => worker.runOnce(),
  );
  const synced: string[] = [];
  const notified: { phone: string; text: string }[] = [];
  const notifyResult: { value: { sent: boolean; reason?: string } } = { value: { sent: true } };
  const sessions = {
    notify: async (_t: string, phone: string, text: string) => {
      notified.push({ phone, text });
      return notifyResult.value;
    },
    sync: async (ts: { id: string }[]) => void synced.push(...ts.map((t) => t.id)),
    status: async () => ({
      status: 'esperando_qr',
      qr: 'data:image/png;base64,xx',
      phone: null,
      needsRescan: false,
    }),
    logout: async () => {},
    unlink: async () => {},
  } as unknown as SessionManager;
  const llm = {
    chat: async () => ({ content: '', toolCalls: [] }),
    check: async () => ({ ok: true, message: 'ok' }),
  };
  const app = createAdminApp({
    db,
    google: g.google,
    booking,
    llm,
    sessions,
    sync: worker,
    model: 'qwen',
    ...over,
  });
  let cookie = '';
  const login = async (user: string, password: string, headers: Record<string, string> = {}) => {
    const res = await app.request('/login', {
      method: 'POST',
      body: new URLSearchParams({ user, password }),
      headers,
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    return res;
  };
  const req = async (path: string, init: RequestInit = {}) => {
    if (!cookie) await login('admin', 'secreto1234');
    return app.request(path, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
  };
  const as = (c: string) => (cookie = c);
  // Waits for any sync run the panel kicked off, then drains the queue.
  const settle = async () => {
    await worker.stop();
    await worker.runOnce();
  };
  return { app, req, login, as, settle, db, tenant, booking, worker, synced, notified, notifyResult, ...g };
}
