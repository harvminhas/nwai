import { describe, expect, it } from "vitest";
import type { ExpenseTxnRecord } from "../extractTransactions";
import { buildDailySpend, calendarDaysInMonth, parseDailySpendMonth } from "../dailySpend";
import { computeMonthSpending } from "../spendingMetrics";
import { themeAmountsFromSpending } from "../dailySpend";

function expense(txMonth: string, category: string, amount: number): ExpenseTxnRecord {
  return {
    date: `${txMonth}-15`,
    merchant: "Store",
    accountSlug: "checking_1234",
    accountLabel: "Checking",
    category,
    amount,
    txMonth,
  };
}

const snapshots = [{ slug: "checking_1234", accountName: "Chequing", bankName: "TD" }];
const today = new Date(2026, 11, 8); // Dec 8 2026

const txns = [
  expense("2026-08", "Groceries", 310),
  expense("2026-09", "Groceries", 300),
  expense("2026-09", "Restaurants", 150),
  expense("2026-10", "Groceries", 620),
  expense("2026-10", "Shopping", 999), // not an everyday theme
  expense("2026-11", "Restaurants", 300),
  expense("2026-11", "Utilities", 120),
];

function build(month?: string | null) {
  return buildDailySpend({
    expenseTxns: txns,
    accountSnapshots: snapshots as never,
    debtPaymentHistory: [],
    userReviews: [],
    fxRates: {},
    currency: "CAD",
    range: "3m",
    month,
    today,
  });
}

describe("daily spend single month (Month dropdown)", () => {
  it("parses only finished months", () => {
    expect(parseDailySpendMonth("2026-11", today)).toBe("2026-11");
    expect(parseDailySpendMonth("2026-12", today)).toBeNull();
    expect(parseDailySpendMonth("2027-01", today)).toBeNull();
    expect(parseDailySpendMonth("2026-13", today)).toBeNull();
    expect(parseDailySpendMonth("nov", today)).toBeNull();
    expect(parseDailySpendMonth(null, today)).toBeNull();
  });

  it("default (no month) is unchanged: 3M average of finished months", () => {
    const r = build();
    expect(r.selectedMonth).toBeNull();
    expect(r.months).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(r.rangeLabel).toBe("3-MONTH AVERAGE");
  });

  it("a picked month shows just that month, divided by its calendar days", () => {
    const r = build("2026-10");
    expect(r.selectedMonth).toBe("2026-10");
    expect(r.months).toEqual(["2026-10"]);
    expect(r.calendarDays).toBe(31);
    expect(r.everydayDailyRate).toBeCloseTo(620 / calendarDaysInMonth("2026-10"), 6);
    expect(r.rangeLabel).toBe("OCT 2026");
    expect(r.monthRangeLabel).toBe("Oct 2026");
  });

  it("compares a single month with the month before it", () => {
    const r = build("2026-10");
    expect(r.priorMonths).toEqual(["2026-09"]);
    expect(r.priorEverydayDailyRate).toBeCloseTo(450 / 30, 6);
  });

  it("falls back to the range when the month is the current month or invalid", () => {
    expect(build("2026-12").months).toEqual(build().months);
    expect(build("bogus").selectedMonth).toBeNull();
  });

  it("single-month daily spend × days equals the everyday share of that month's spending", () => {
    for (const ym of ["2026-09", "2026-10", "2026-11"]) {
      const r = build(ym);
      const spending = computeMonthSpending(ym, txns, { homeCurrency: "CAD", fxRates: {} });
      const everyday = themeAmountsFromSpending(spending, { homeCurrency: "CAD", fxRates: {} }).total;
      expect(r.everydayDailyRate * r.calendarDays).toBeCloseTo(everyday, 6);
    }
  });
});
