import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { parseFile } from '../../src/lib';

describe('parseFile (xlsx)', () => {
    it('fills empty cells so every row keeps all sheet columns', async () => {
        // First row has no time value (null → cell absent from the sheet),
        // exactly like Vested's "Vested Direct Deposit" transfers rows.
        const rows = [
            ['Date', 'Time (in UTC)', 'Activity', 'Cash Amount', 'Currency'],
            ['Oct 31, 2022', null, 'Vested Direct Deposit', '11371.43', 'USD'],
            ['2022-07-13', '03:44:17 PM', 'Deposit', '11839.64', 'USD'],
        ];

        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Transfers');
        const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' });
        const file = new File([buffer as ArrayBuffer], 'test.xlsx');

        const tables = await parseFile(file);

        expect(tables).toHaveLength(1);
        expect(tables[0].name).toBe('Transfers');

        // The time column must exist on every row, empty when the cell is absent
        expect(tables[0].rawRows[0]).toHaveProperty('Time (in UTC)', '');
        expect(tables[0].rawRows[0]).toHaveProperty('Cash Amount', '11371.43');
        expect(tables[0].rawRows[1]).toHaveProperty('Time (in UTC)', '03:44:17 PM');
    });

    it('rejects unsupported file types', async () => {
        const file = new File(['data'], 'test.txt');
        await expect(parseFile(file)).rejects.toThrow('Unsupported file type');
    });
});
