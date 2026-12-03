import type { sheets_v4 } from '@googleapis/sheets';

export const SHEET_HEADER = [
  'ID cita',
  'Fecha creación',
  'Cliente',
  'Teléfono',
  'Servicio',
  'Profesional',
  'Ubicación',
  'Dirección',
  'Inicio',
  'Fin',
  'Estado',
  'Notas',
];

export type SheetTarget = { spreadsheetId: string; tab: string };

export interface SheetsClient {
  // Overwrites the row whose column A is `id`, or writes it in the first free row.
  upsertRow(target: SheetTarget, id: string, row: string[]): Promise<void>;
  // Every value in column A (row 1 is the header); null if the tab does not exist yet.
  readIds(target: SheetTarget): Promise<string[] | null>;
  readAll(target: SheetTarget): Promise<string[][]>;
}

const range = (tab: string, a1: string) => `'${tab.replace(/'/g, "''")}'!${a1}`;

// Google answers 400 "Unable to parse range" only when the tab does not exist yet.
export const isMissingTab = (e: unknown) => /unable to parse range/i.test((e as Error)?.message ?? '');

export type SheetsApi = Pick<sheets_v4.Sheets, 'spreadsheets'>;

export function googleSheets(api: SheetsApi): SheetsClient {
  async function ensureTab(t: SheetTarget, rowsNeeded: number) {
    const meta = await api.spreadsheets.get({
      spreadsheetId: t.spreadsheetId,
      fields: 'sheets.properties.title,sheets.properties.sheetId,sheets.properties.gridProperties.rowCount',
    });
    const tab = meta.data.sheets?.find((s) => s.properties?.title === t.tab)?.properties;
    if (!tab) {
      await api.spreadsheets.batchUpdate({
        spreadsheetId: t.spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: t.tab } } }] },
      });
      return;
    }
    const rowCount = tab.gridProperties?.rowCount ?? 0;
    if (rowsNeeded > rowCount) {
      await api.spreadsheets.batchUpdate({
        spreadsheetId: t.spreadsheetId,
        requestBody: {
          requests: [
            {
              appendDimension: {
                sheetId: tab.sheetId,
                dimension: 'ROWS',
                length: rowsNeeded - rowCount + 500,
              },
            },
          ],
        },
      });
    }
  }

  async function readAll(t: SheetTarget): Promise<string[][]> {
    try {
      const res = await api.spreadsheets.values.get({
        spreadsheetId: t.spreadsheetId,
        range: range(t.tab, 'A:L'),
      });
      return (res.data.values ?? []) as string[][];
    } catch (e) {
      if (isMissingTab(e)) return [];
      throw e;
    }
  }

  async function readIds(t: SheetTarget): Promise<string[] | null> {
    try {
      const res = await api.spreadsheets.values.get({
        spreadsheetId: t.spreadsheetId,
        range: range(t.tab, 'A:A'),
      });
      return ((res.data.values ?? []) as string[][]).map((r) => r[0] ?? '');
    } catch (e) {
      if (isMissingTab(e)) return null;
      throw e;
    }
  }

  async function write(t: SheetTarget, rowNumber: number, values: string[][]) {
    await api.spreadsheets.values.update({
      spreadsheetId: t.spreadsheetId,
      range: range(t.tab, `A${rowNumber}`),
      valueInputOption: 'RAW',
      requestBody: { values },
    });
  }

  return {
    readAll,
    readIds,

    // Looks the id up in column A only (REN-02) and writes into the first free row instead of
    // inserting one: inserted rows shift formulas that point at the tab.
    async upsertRow(t, id, row) {
      const ids = await readIds(t);
      if (!ids?.length) {
        await ensureTab(t, 2);
        await write(t, 1, [SHEET_HEADER, row]);
        return;
      }
      const index = ids.indexOf(id);
      if (index > 0) return write(t, index + 1, [row]);
      await ensureTab(t, ids.length + 1);
      await write(t, ids.length + 1, [row]);
    },
  };
}
