import { describe, expect, it } from 'vitest';
import { SHEET_HEADER, googleSheets, type SheetsApi } from '../src/google/sheets.js';

type Call = { range: string; values: string[][] };

// Minimal stand-in for the Sheets REST API: one tab whose values can be read and overwritten.
function fakeApi(opts: { rows?: string[][]; tabExists?: boolean; failReads?: Error[] } = {}) {
  const state = {
    rows: opts.rows ?? [],
    tabExists: opts.tabExists ?? true,
    writes: [] as Call[],
    reads: [] as string[],
  };
  const failReads = [...(opts.failReads ?? [])];
  const api = {
    spreadsheets: {
      get: async () => ({
        data: {
          sheets: state.tabExists
            ? [{ properties: { title: 'Citas', sheetId: 1, gridProperties: { rowCount: 1000 } } }]
            : [],
        },
      }),
      batchUpdate: async () => {
        state.tabExists = true;
        return { data: {} };
      },
      values: {
        get: async ({ range }: { range: string }) => {
          const fail = failReads.shift();
          if (fail) throw fail;
          if (!state.tabExists) throw new Error(`Unable to parse range: ${range}`);
          state.reads.push(range);
          const values = range.endsWith('A:A') ? state.rows.map((r) => [r[0]]) : state.rows;
          return { data: { values } };
        },
        update: async ({ range, requestBody }: { range: string; requestBody: { values: string[][] } }) => {
          state.writes.push({ range, values: requestBody.values });
          const start = Number(range.match(/!A(\d+)$/)![1]) - 1;
          requestBody.values.forEach((r, i) => (state.rows[start + i] = r));
          return { data: {} };
        },
      },
    },
  };
  return { api: api as unknown as SheetsApi, state };
}

const target = { spreadsheetId: 'sheet', tab: 'Citas' };
const row = (id: string) => [id, ...Array(11).fill('x')];
const quota = Object.assign(new Error('Quota exceeded for quota metric'), { code: 429 });

describe('Google Sheets (SHE-01)', () => {
  it('trata como vacía solo una pestaña que no existe', async () => {
    const { api, state } = fakeApi({ tabExists: false });
    const sheets = googleSheets(api);
    expect(await sheets.readAll(target)).toEqual([]);
    expect(await sheets.readIds(target)).toBeNull();
    await sheets.upsertRow(target, 'C-1', row('C-1'));
    expect(state.rows).toEqual([SHEET_HEADER, row('C-1')]);
  });

  it('relanza un 429 en vez de escribir la cabecera encima de los datos', async () => {
    const { api, state } = fakeApi({ rows: [SHEET_HEADER, row('C-1')], failReads: [quota] });
    const sheets = googleSheets(api);
    await expect(sheets.upsertRow(target, 'C-2', row('C-2'))).rejects.toThrow(/Quota/);
    expect(state.writes).toEqual([]);
    expect(state.rows).toEqual([SHEET_HEADER, row('C-1')]);
  });

  it('upsertRow no escribe en la primera fila libre ante un error transitorio', async () => {
    const network = new Error('socket hang up');
    const { api, state } = fakeApi({ rows: [SHEET_HEADER, row('C-1')], failReads: [network] });
    const sheets = googleSheets(api);
    await expect(sheets.upsertRow(target, 'C-1', row('C-1'))).rejects.toThrow(/socket/);
    expect(state.writes).toEqual([]);
  });

  it('upsertRow sobrescribe la fila de esa cita leyendo solo la columna A (REN-02)', async () => {
    const { api, state } = fakeApi({ rows: [SHEET_HEADER, row('C-1'), row('C-2')] });
    await googleSheets(api).upsertRow(target, 'C-2', ['C-2', ...Array(11).fill('y')]);
    expect(state.reads).toEqual(["'Citas'!A:A"]);
    expect(state.writes).toEqual([{ range: "'Citas'!A3", values: [['C-2', ...Array(11).fill('y')]] }]);
  });

  it('upsertRow añade una cita nueva en la primera fila libre', async () => {
    const { api, state } = fakeApi({ rows: [SHEET_HEADER, row('C-1')] });
    await googleSheets(api).upsertRow(target, 'C-9', row('C-9'));
    expect(state.writes).toEqual([{ range: "'Citas'!A3", values: [row('C-9')] }]);
  });
});
