import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// Runs against tests/e2e/server.ts (seeded with two appointments: Lucía Martín 10:00, Pedro Sanz 12:00).
const USER = 'e2e-admin';
const PASSWORD = 'e2e-clave-segura';
const TENANT = 'mi-estudio-web';

test.describe.configure({ mode: 'serial' });

let page: Page;
const cspErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext()).newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) cspErrors.push(m.text());
  });
});

test.afterAll(async () => {
  await page.close();
});

async function openEvent(name: string) {
  await page.goto('/#/agenda');
  const event = page.locator('.fc-event', { hasText: name });
  for (let i = 0; i < 3 && !(await event.count()); i++) {
    await page.locator('.fc-next-button').click();
    await page.waitForTimeout(400);
  }
  await event.first().click();
  await expect(page.locator('#drawer')).toBeVisible();
}

const toast = () => page.locator('#toast');

test('rechaza una contraseña incorrecta y entra con la buena', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.fill('input[name=user]', USER);
  await page.fill('input[name=password]', 'mala');
  await page.click('button[type=submit]');
  await expect(page.locator('#error')).toBeVisible();
  await page.fill('input[name=user]', USER);
  await page.fill('input[name=password]', PASSWORD);
  await page.click('button[type=submit]');
  await expect(page.locator('h1')).toContainText(/Buen|Resumen|Mi Estudio/);
});

test('la agenda muestra las citas guardadas y su estado de sincronización', async () => {
  await openEvent('Lucía Martín');
  await expect(page.locator('#drawer')).toContainText('Reunión inicial gratuita');
  await expect(page.locator('#drawer')).toContainText('Al día en Calendar y Sheets');
  await expect(page.locator('#sync-box')).toContainText(/al día/);
  await page.locator('#drawer [data-close]').click();
});

test('cambia una cita de hora y avisa al cliente', async () => {
  await openEvent('Lucía Martín');
  await page.locator('[data-mode="move"]').click();
  const slot = page.locator('.slot-pick:not(.current)').first();
  await expect(slot).toBeVisible();
  await slot.click();
  await page.locator('[data-confirm-move]').click();
  await expect(toast()).toContainText(/avisado por WhatsApp/);
  const r = await page.request.get(`/api/tenants/${TENANT}/events?start=2000-01-01&end=2100-01-01`);
  const events = (
    (await r.json()) as {
      events: { extendedProps: { clientName?: string; pendingConfirmation?: boolean } }[];
    }
  ).events;
  expect(
    events.find((e) => e.extendedProps.clientName === 'Lucía Martín')!.extendedProps.pendingConfirmation,
  ).toBe(true);
});

test('cancela una cita', async () => {
  await openEvent('Pedro Sanz');
  await page.locator('[data-mode="cancel"]').click();
  await page.locator('[data-confirm-cancel]').click();
  await expect(toast()).toContainText(/cancelada|Cancelada/);
  const r = await page.request.get(`/api/tenants/${TENANT}/events?start=2000-01-01&end=2100-01-01`);
  const events = (
    (await r.json()) as { events: { extendedProps: { clientName?: string; status?: string } }[] }
  ).events;
  expect(events.find((e) => e.extendedProps.clientName === 'Pedro Sanz')!.extendedProps.status).toBe(
    'cancelada',
  );
});

test('resincroniza con Google desde la agenda', async () => {
  await page.goto('/#/agenda');
  await page.locator('#resync').click();
  await expect(toast()).toContainText(/Google/);
});

test('borra los datos de un cliente con confirmación', async () => {
  const convs = (await (await page.request.get(`/api/tenants/${TENANT}/conversations`)).json()) as {
    id: number;
    phone: string;
  }[];
  const lucia = convs.find((c) => c.phone === '34600111222')!;
  await page.goto('/#/conversaciones');
  await page.locator(`.chat-item[data-id="${lucia.id}"]`).click();
  await expect(page.locator('#chat-pane')).toContainText('Lucía Martín');
  page.once('dialog', (d) => d.accept('34600111222'));
  await page.locator('[data-erase]').click();
  await expect(toast()).toContainText(/Datos borrados/);
  const r = await page.request.get(`/api/tenants/${TENANT}/conversations`);
  expect(JSON.stringify(await r.json())).not.toContain('34600111222');
});

test('accesibilidad básica: objetivos táctiles de 24 px y sin bloqueos de CSP', async () => {
  for (const route of ['inicio', 'agenda', 'negocio', 'estadisticas', 'cuenta']) {
    await page.goto(`/#/${route}`);
    await page.waitForTimeout(600);
    // WCAG 2.5.8: a checkbox inside a <label> is covered by the label, which is clickable too.
    const small = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('button, select, input, nav a, .btn, [role=button]')]
        .map((el) => {
          const target = el.matches('input[type=checkbox], input[type=radio]')
            ? (el.closest('label') ?? el)
            : el;
          const r = target.getBoundingClientRect();
          return { el, w: r.width, h: r.height };
        })
        .filter(({ el, w, h }) => {
          const visible = w > 0 && h > 0 && getComputedStyle(el).visibility !== 'hidden';
          return visible && (w < 24 || h < 24) && el.getAttribute('type') !== 'hidden';
        })
        .map(
          ({ el, w, h }) =>
            `${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 20)}" ${Math.round(w)}x${Math.round(h)}`,
        ),
    );
    expect(small, `elementos de menos de 24x24 px en #/${route}`).toEqual([]);
  }
  expect(cspErrors).toEqual([]);
});

test('axe: sin infracciones WCAG 2.2 A/AA en las páginas principales', async () => {
  const report: string[] = [];
  for (const route of [
    'login',
    'inicio',
    'agenda',
    'citas',
    'conversaciones',
    'negocio',
    'estadisticas',
    'cuenta',
  ]) {
    if (route === 'login') {
      const ctx = await page.context().browser()!.newContext();
      const anon = await ctx.newPage();
      await anon.goto('/login');
      const r = await new AxeBuilder({ page: anon })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
        .analyze();
      report.push(...r.violations.map((v) => `login: ${v.id} (${v.nodes.length}) ${v.help}`));
      await ctx.close();
      continue;
    }
    await page.goto(`/#/${route}`);
    if (page.url().endsWith('/login')) {
      await page.fill('input[name=user]', USER);
      await page.fill('input[name=password]', PASSWORD);
      await page.click('button[type=submit]');
      await page.goto(`/#/${route}`);
    }
    await page.waitForTimeout(800);
    expect(page.url()).not.toMatch(/\/login$/);
    const r = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    report.push(
      ...r.violations.map(
        (v) =>
          `${route}: ${v.id} (${v.nodes.length}) ${v.help} -> ${v.nodes
            .slice(0, 2)
            .map((n) => n.target.join(' '))
            .join(' | ')}`,
      ),
    );
  }
  expect(report).toEqual([]);
});
