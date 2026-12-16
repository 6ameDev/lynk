import { describe, it, expect, vi, beforeEach } from 'vitest';
import { vestedProcessor } from '../../src/processors/vested';
import { parseFile, getFileMeta } from '../../src/lib';

// Mock dependencies
vi.mock('../../src/lib', () => ({
    parseFile: vi.fn(),
    getFileMeta: vi.fn(),
}));

describe('vestedProcessor', () => {
    const mockFile = new File(['test data'], 'vested.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    beforeEach(() => {
        vi.clearAllMocks();
        (getFileMeta as any).mockReturnValue({ name: 'vested', format: 'xlsx' });
    });

    it('should process a valid Vested XLSX with multiple sheets successfully', async () => {
        const tradesRows = [
            {
                'Date': '2023-01-01',
                'Time (in UTC)': '12:00:00 PM',
                'Name': 'Apple Inc.',
                'Ticker': 'AAPL',
                'Activity': 'Buy',
                'Order Type': 'Market',
                'Quantity': '10',
                'Price Per Share': '150',
                'Cash Amount': '1500',
                'Commission Charges': '0',
                'Currency': 'USD',
            },
        ];

        const transfersRows = [
            {
                'Date': '2023-01-02',
                'Time (in UTC)': '12:00:00 PM',
                'Activity': 'Deposit',
                'Cash Amount': '5000',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Trades', rawRows: tradesRows, rows: [] },
            { name: 'Transfers', rawRows: transfersRows, rows: [] },
            { name: 'Unknown', rawRows: [], rows: [] }, // Should be ignored
        ]);

        const result = await vestedProcessor.process({ configs: {} as any, file: mockFile });

        expect(result.tables).toHaveLength(2);

        // Trades verification
        const tradesTable = result.tables.find(t => t.name === 'Trades');
        expect(tradesTable?.rows).toHaveLength(1);
        expect(tradesTable?.rows[0].transaction).toMatchObject({
            activityType: 'BUY',
            symbol: 'AAPL',
            amount: 1500,
            currency: 'USD',
        });

        // Transfers verification
        const transfersTable = result.tables.find(t => t.name === 'Transfers');
        expect(transfersTable?.rows).toHaveLength(1);
        expect(transfersTable?.rows[0].transaction).toMatchObject({
            activityType: 'Deposit',
            amount: 5000,
        });
    });

    it('should throw an error if a sheet is missing required columns', async () => {
        const badTradesRows = [{ 'Date': '2023-01-01' }]; // Missing most columns

        (parseFile as any).mockResolvedValue([
            { name: 'Trades', rawRows: badTradesRows, rows: [] },
        ]);

        await expect(vestedProcessor.process({ configs: {} as any, file: mockFile }))
            .rejects.toThrow(/Trades sheet in Vested XLSX file is missing columns/);
    });

    it('should throw an error if a sheet contains unsupported activities', async () => {
        const tradesRows = [
            {
                'Date': '2023-01-01',
                'Time (in UTC)': '12:00:00 PM',
                'Name': 'Apple Inc.',
                'Ticker': 'AAPL',
                'Activity': 'Bonus', // Unsupported
                'Order Type': 'Market',
                'Quantity': '10',
                'Price Per Share': '150',
                'Cash Amount': '1500',
                'Commission Charges': '0',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Trades', rawRows: tradesRows, rows: [] },
        ]);

        await expect(vestedProcessor.process({ configs: {} as any, file: mockFile }))
            .rejects.toThrow(/Unsupported Vested Trades activities: Bonus/);
    });

    it('should throw an error for non-xlsx files', async () => {
        const badFile = new File([], 'test.csv');
        await expect(vestedProcessor.process({ configs: {} as any, file: badFile }))
            .rejects.toThrow(/Only XLSX is supported/);
    });

    it('should handle dates correctly', async () => {
        const incomeRows = [
            {
                'Date': '2023-01-01',
                'Time (in UTC)': '12:00:00 PM',
                'Activity': 'Dividend',
                'Ticker': 'MSFT',
                'Gross Cash Amount': '10.5',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Income', rawRows: incomeRows, rows: [] },
        ]);

        const result = await vestedProcessor.process({ configs: {} as any, file: mockFile });
        expect(result.tables[0].rows[0].transaction?.date).toBe('2023-01-01');
    });

    it('should normalize month-name dates without timezone drift', async () => {
        const transfersRows = [
            {
                'Date': 'Oct 31, 2022',
                'Time (in UTC)': '',
                'Activity': 'Vested Direct Deposit',
                'Cash Amount': '11371.43',
                'Currency': 'USD',
            },
            {
                'Date': 'September 20, 2022',
                'Time (in UTC)': '',
                'Activity': 'Vested Direct Deposit',
                'Cash Amount': '11743.4',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Transfers', rawRows: transfersRows, rows: [] },
        ]);

        const result = await vestedProcessor.process({ configs: {} as any, file: mockFile });

        // Sorted newest first; "Oct 31, 2022" must land on Oct 31, not Oct 30
        const dates = result.tables[0].rows.map(row => row.transaction?.date);
        expect(dates).toEqual(['2022-10-31', '2022-09-20']);
    });

    it('should fall back to USD when currency is empty or lowercase', async () => {
        const incomeRows = [
            {
                'Date': '2026-11-02',
                'Time (in UTC)': '01:08:48 PM',
                'Activity': 'Interest',
                'Ticker': '',
                'Gross Cash Amount': '1.8',
                'Currency': '',
            },
            {
                'Date': '2026-10-01',
                'Time (in UTC)': '12:02:15 PM',
                'Activity': 'Interest',
                'Ticker': '',
                'Gross Cash Amount': '0.92',
                'Currency': 'usd',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Income', rawRows: incomeRows, rows: [] },
        ]);

        const result = await vestedProcessor.process({ configs: {} as any, file: mockFile });

        const currencies = result.tables[0].rows.map(row => row.transaction?.currency);
        expect(currencies).toEqual(['USD', 'USD']);
    });

    it('should ignore the ticker on interest rows (Vested backfills a bogus symbol)', async () => {
        const incomeRows = [
            {
                'Date': '2023-06-01',
                'Time (in UTC)': '10:00:00 AM',
                'Activity': 'Interest',
                'Ticker': 'SLAIY',
                'Gross Cash Amount': '0.17',
                'Currency': 'USD',
            },
            {
                'Date': '2023-06-01',
                'Time (in UTC)': '10:00:00 AM',
                'Activity': 'Dividend',
                'Ticker': 'MSFT',
                'Gross Cash Amount': '6.04',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Income', rawRows: incomeRows, rows: [] },
        ]);

        const result = await vestedProcessor.process({ configs: {} as any, file: mockFile });

        const symbolsByActivity = Object.fromEntries(
            result.tables[0].rows.map(row => [row.transaction?.activityType, row.transaction?.symbol])
        );
        expect(symbolsByActivity['Interest']).toBe('');
        expect(symbolsByActivity['Dividend']).toBe('MSFT');
    });

    it('should throw an error for unrecognized date formats', async () => {
        const transfersRows = [
            {
                'Date': '31/10/2022',
                'Time (in UTC)': '',
                'Activity': 'Deposit',
                'Cash Amount': '100',
                'Currency': 'USD',
            },
        ];

        (parseFile as any).mockResolvedValue([
            { name: 'Transfers', rawRows: transfersRows, rows: [] },
        ]);

        await expect(vestedProcessor.process({ configs: {} as any, file: mockFile }))
            .rejects.toThrow(/Unrecognized date format in Vested Transfers sheet/);
    });
});
