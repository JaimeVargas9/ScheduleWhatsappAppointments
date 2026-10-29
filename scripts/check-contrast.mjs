// ACC-02: checks the WCAG 2.2 AA contrast of the panel's colour pairs, in the light and dark themes.
// Reads the CSS variables of src/admin/public/app.css. Runs in `npm run lint`; exits 1 on failure.
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/admin/public/app.css', import.meta.url), 'utf8');

function vars(block) {
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], m[2]]),
  );
}
const light = vars(css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {'))));
const darkStart = css.indexOf('@media (prefers-color-scheme: dark)');
const dark = { ...light, ...vars(css.slice(darkStart, css.indexOf('}', css.indexOf(':root {', darkStart)))) };

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

// [foreground, background, minimum]: 4.5 for text, 3 for borders, focus rings and icons.
const PAIRS = [
  ['ink', 'bg', 4.5],
  ['ink', 'surface', 4.5],
  ['ink-2', 'surface', 4.5],
  ['ink-2', 'bg', 4.5],
  ['muted', 'surface', 4.5],
  ['muted', 'surface-2', 4.5],
  ['muted', 'bg', 4.5],
  ['brand', 'surface', 4.5],
  ['brand', 'brand-soft', 4.5],
  ['brand-ink', 'brand', 4.5],
  ['brand-ink', 'brand-strong', 4.5],
  ['ok', 'ok-soft', 4.5],
  ['warn', 'warn-soft', 4.5],
  ['bad', 'bad-soft', 4.5],
  ['bad', 'surface', 4.5],
  ['info', 'info-soft', 4.5],
  ['ink', 'bubble-in', 4.5],
  ['ink', 'bubble-out', 4.5],
  ['muted', 'chat-bg', 4.5],
  ['line-strong', 'surface', 3],
  ['brand', 'bg', 3],
];

let failed = 0;
for (const [name, theme] of [
  ['claro', light],
  ['oscuro', dark],
]) {
  for (const [fg, bg, min] of PAIRS) {
    if (!theme[fg] || !theme[bg]) {
      console.error(`Tema ${name}: falta la variable --${theme[fg] ? bg : fg}`);
      failed++;
      continue;
    }
    const ratio = contrast(theme[fg], theme[bg]);
    if (ratio < min) {
      failed++;
      console.error(`Tema ${name}: --${fg} sobre --${bg} = ${ratio.toFixed(2)}:1 (mínimo ${min}:1)`);
    }
  }
}
if (failed) {
  console.error(`${failed} par(es) de colores sin el contraste mínimo WCAG AA.`);
  process.exit(1);
}
console.log(`Contraste WCAG AA correcto en ${PAIRS.length} pares de colores, temas claro y oscuro.`);
