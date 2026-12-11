import type { FinancialProfileCache } from "@/lib/financialProfile";
import type { ExpenseTxnRecord } from "@/lib/extractTransactions";
import type { UserReviewContext } from "@/lib/userReviewContext";

function expense(
  date: string,
  merchant: string,
  category: string,
  amount: number,
): ExpenseTxnRecord {
  return {
    date,
    txMonth: date.slice(0, 7),
    merchant,
    category,
    amount,
    accountSlug: "visa_1111",
    accountLabel: "Visa 1111",
  } as ExpenseTxnRecord;
}

/** Newest first, like the real profile. Hand-built, nothing derived from app helpers. */
export const AI_EXPENSES: ExpenseTxnRecord[] = [
  expense("2026-09-05", "METRO GROCERY", "Groceries", 90),
  expense("2026-08-29", "SHELL GAS", "Transportation", 60),
  expense("2026-08-21", "METRO GROCERY", "Groceries", 140),
  expense("2026-08-12", "THE RITZ-CARLTON TORONTO", "Travel & Vacation", 1200),
  expense("2026-08-03", "BOSTON PIZZA", "Dining", 80),
  expense("2026-07-30", "METRO GROCERY", "Groceries", 100),
];

export function makeAiProfile(): FinancialProfileCache {
  return {
    updatedAt: "2026-10-01T00:00:00.000Z",
    sourceVersion: "ai-test",
    schemaVersion: "56",
    expenseTxns: AI_EXPENSES,
    incomeTxns: [],
    accountSnapshots: [
      { slug: "visa_1111", bankName: "Bank", accountName: "Visa", accountType: "credit",
        balance: -500, currency: "CAD", accountId: "1111", statementMonth: "2026-09" },
    ],
    allTxMonths: ["2026-07", "2026-08", "2026-09"],
    latestTxMonth: "2026-09",
    monthlyHistory: [],
    netWorth: 0,
    homeCurrency: "CAD",
    fxRates: {},
    accountBalanceHistory: [],
    debtPaymentHistory: [],
    cashIncomeEntries: [],
    cashCommitmentEntries: [],
    statementHistory: [],
    accountStatusRecords: [],
    accountRates: [],
    typicalMonthly: { median: 0, avg: 0, monthsTracked: 0 },
    coverage: { monthsCovered: 3, monthsSpan: 3, coveragePct: 100, missingMonths: [] },
    manualAssets: [],
    balanceSnapshots: [],
    portfolioHoldings: [],
    manualLiabilities: [],
    goals: [],
    confirmedSubscriptions: [],
    externalAccountLabels: [],
  } as unknown as FinancialProfileCache;
}

export const NO_REVIEWS: UserReviewContext = {
  incomeDepositReviews: new Map(),
  debtPaymentReviews: [],
  savingsConfirmedItems: new Map(),
};
