import { getFileMeta, parseFile } from "../lib";
import { BrokerProcessor, Configs, ParsedData, Row } from "../types";
import { addHashes, normalizeColumns } from "./utils";

const VESTED_ACCOUNT = "vested";

const SHEET_SPECS = {
  Trades: {
    columns: [
      "date",
      "time_in_utc",
      "name",
      "ticker",
      "activity",
      "order_type",
      "quantity",
      "price_per_share",
      "cash_amount",
      "commission_charges",
      "currency",
    ],
    activityMap: {
      "Buy": "BUY",
      "Sell": "SELL",
    }
  }, 

  Transfers: {
    columns: [
      "date",
      "time_in_utc",
      "activity",
      "cash_amount",
      "currency",
    ],
    activityMap: {
      "Deposit": "Deposit",
      "Vested Direct Deposit": "Deposit",
      "Deposit Reversal": "Withdrawal",
    }
  },

  Income: {
    columns: [
      "date",
      "time_in_utc",
      "activity",
      "ticker",
      "gross_cash_amount",
      "currency",
    ],
    activityMap: {
      "Tax": "Tax",
      "Dividend": "Dividend",
      "Interest": "Interest"
    }
  }
} as const;

type Result = {
  rows?: Row[];
  activityErrors?: string[];
  dateErrors?: string[];
};

export const vestedProcessor: BrokerProcessor = {
  async process({file}): Promise<ParsedData> {
    if(!file.name.endsWith(".xlsx")) {
      throw new Error("Invalid file format for Vested. Only XLSX is supported");
    }

    const tables = await parseFile(file);
    if(tables.length < 1) {
      throw new Error("Invalid XLSX File");
    }

    const processedTables = tables.map((table) => {
      const rows = normalizeColumns(table.rawRows);
      const missing = validateSheetColumns(table.name, rows[0]);

      if (missing) {
        const missingColumns = missing.join(", ");
        throw new Error(`${table.name} sheet in Vested XLSX file is missing columns: ${missingColumns}`);
      }

      const result = processSheet(table.name, rows);
      if (result.activityErrors) {
        throw new Error(`Unsupported Vested ${table.name} activities: ${result.activityErrors.join(", ")}`);
      }
      if (result.dateErrors) {
        throw new Error(`Unrecognized date format in Vested ${table.name} sheet: ${result.dateErrors.join(", ")}`);
      }

      if (result.rows) {
        const sortedRows = [...result.rows].sort(({transaction: txnA}, {transaction: txnB}) => {
          if (!txnA || !txnB) return 0;
          return txnB.date.localeCompare(txnA.date);
        });

        const outputRows = addHashes(sortedRows, VESTED_ACCOUNT);
        table.rows = outputRows;
      }

      return table;
    })
    .filter(table => table.rows.length > 0);

    const { name, format } = getFileMeta(file);

    return {
      tables: processedTables,
      name,
      format,
      error: ""
    };
  }
}

function validateSheetColumns(sheetName: string, actualColumns: Record<string, any>): string[] | null {
  const sheetSpec = SHEET_SPECS[sheetName as keyof typeof SHEET_SPECS];

  // Sheet not in map → ignore
  if (!sheetSpec) return null;
  
  // Verify columns exist
  const requiredColumns = sheetSpec.columns;
  const missing = requiredColumns.filter(
    (col) => !Object.keys(actualColumns).includes(col),
  );

  return missing.length > 0 ? missing : null;
}

function processSheet(sheetName: string, rows: Record<string, any>[]): Result {
  const sheetSpec = SHEET_SPECS[sheetName as keyof typeof SHEET_SPECS];

  // Sheet not in map → ignore
  if (!sheetSpec) return {};

  // Verify activities are supported
  const invalidActivities = new Set(
    rows
      .map(row => String(row.activity || "").trim())
      .filter(activity => !(activity in sheetSpec.activityMap))
  );

  if (invalidActivities.size) return { activityErrors: Array.from(invalidActivities) };

  const invalidDates = new Set<string>();

  const outputRows = rows.map(r => {
    const date = normalizeDate(r.date);
    if (!date) invalidDates.add(String(r.date ?? "").trim());

    const activityType = sheetSpec.activityMap[r.activity as keyof typeof sheetSpec.activityMap];

    const txn = {
      date: date ?? "",
      activityType,
      // Interest is a cash activity, but Vested's new export backfills a
      // bogus ticker (e.g. SLAIY) on legacy interest rows. Ignore it so
      // symbols and dedupe fingerprints stay aligned with previously
      // imported rows, which were stored with an empty symbol.
      symbol: activityType === "Interest" ? "" : r.ticker ?? "",
      quantity: r.quantity ? Number(r.quantity) : null,
      unitPrice: Math.abs(Number(r.price_per_share || r.cash_amount || r.gross_cash_amount)),
      amount: Math.abs(Number(r.cash_amount || r.gross_cash_amount)),
      currency: normalizeCurrency(r.currency),
      fee: Number(r.commission_charges || 0),
    };

    return { transaction: txn, error: ""};
  });

  if (invalidDates.size) return { dateErrors: Array.from(invalidDates) };

  return { rows: outputRows };
}

const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_NAME_DATE = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/;

// Handles the known Vested date formats without timezone conversion:
//   "YYYY-MM-DD" (ISO) and "Mon DD, YYYY" (e.g. "Oct 31, 2022").
// Returns null for anything unrecognized so callers can fail loudly
// instead of silently landing rows on the wrong day.
function normalizeDate(value: unknown): string | null {
  const raw = String(value ?? "").trim();

  if (ISO_DATE.test(raw)) {
    return isValidCalendarDate(raw) ? raw : null;
  }

  const match = raw.match(MONTH_NAME_DATE);
  if (match) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month) {
      const iso = `${match[3]}-${month}-${match[2].padStart(2, "0")}`;
      return isValidCalendarDate(iso) ? iso : null;
    }
  }

  return null;
}

function isValidCalendarDate(iso: string): boolean {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function normalizeCurrency(value: unknown): string {
  const currency = String(value ?? "").trim().toUpperCase();
  return currency || "USD";
}
