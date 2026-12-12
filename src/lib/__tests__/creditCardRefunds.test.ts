/**
 * Credit card refunds: a merchant refund is stored as a NEGATIVE expense
 * (isRefund: true) so charges minus refunds nets to the same number on every
 * surface. Older statements (positive amounts, no flag) must read exactly as
 * before.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeData, parseJsonResponse } from "../parseStatement";
import { extractAllTransactions, type ExpenseTxnRecord, type IncomeTxnRecord } from "../extractTransactions";
import { isRefundTxn, netSpendTotal, signedSpendAmount } from "../refunds";
import { txFingerprint } from "../txFingerprint";
import { txnKey } from "../applyRules";
import { computeMonthSpending } from "../spendingMetrics";
import { buildSpendingSummary } from "../spendingSummary";
import { buildDailySpend } from "../dailySpend";
import { getMonthlyCashFlow, cashFlowInputFromProfile } from "../monthlyCashFlow";
import { executeSearchTransactions, executeGetSpendingSummary } from "../chat/executor";
import type { FinancialProfileCache } from "../financialProfile";
import type { UserReviewContext } from "../userReviewContext";

// ── helpers ──────────────────────────────────────────────────────────────────

function statementJson(over: Record<string, unknown>): string {
  return JSON.stringify({
    statementDate: "2026-02-25",
    bankName: "CIBC",
    accountName: "CIBC Costco World Mastercard",
    accountId: "5223 XXXX XXXX 0773",
    accountType: "credit",
    currency: "CAD",
    netWorth: -11686.25,
    income: { transactions: [] },
    expenses: { transactions: [] },
    ...over,
  });
}

function txn(
  date: string,
  merchant: string,
  amount: number,
  category = "Travel",
  extra: Partial<ExpenseTxnRecord> = {},
): ExpenseTxnRecord {
  return {
    date,
    txMonth: date.slice(0, 7),
    merchant,
    amount,
    category,
    accountSlug: "0773",
    accountLabel: "CIBC Costco World Mastercard",
    currency: "CAD",
    ...(amount < 0 ? { isRefund: true } : {}),
    ...extra,
  } as ExpenseTxnRecord;
}

const NO_REVIEWS: UserReviewContext = {
  incomeDepositReviews: new Map(),
  debtPaymentReviews: [],
  savingsConfirmedItems: new Map(),
};

// ── normalizeData: refunds vs charges vs card payments ───────────────────────

describe("normalizeData keeps refunds as refunds", () => {
  it("stores a model-flagged refund as a negative amount with isRefund", () => {
    const out = parseJsonResponse(
      statementJson({
        expenses: {
          transactions: [
            { merchant: "EXPEDIA", amount: 1072.11, date: "2026-01-26", category: "Travel" },
            { merchant: "Expedia", amount: 1072.11, date: "2026-01-27", category: "Travel", isRefund: true },
          ],
        },
      }),
    );
    const [charge, refund] = out.expenses.transactions!;
    expect(charge.amount).toBe(1072.11);
    expect(charge.isRefund).toBeUndefined();
    expect(refund.amount).toBe(-1072.11);
    expect(refund.isRefund).toBe(true);
    expect(out.expenses.total).toBeCloseTo(0, 2);
    expect(out.expenses.categories).toEqual([expect.objectContaining({ name: "Travel", amount: expect.closeTo(0, 2) })]);
  });

  it("treats a negative amount on a credit card as a refund even without the flag", () => {
    const out = parseJsonResponse(
      statementJson({
        expenses: { transactions: [{ merchant: "Expedia", amount: -1072.11, date: "2026-01-27", category: "Travel" }] },
      }),
    );
    expect(out.expenses.transactions![0]).toMatchObject({ amount: -1072.11, isRefund: true });
  });

  it("still flips a stray negative amount on a bank account to a charge (old behaviour)", () => {
    const out = parseJsonResponse(
      statementJson({
        accountType: "checking",
        expenses: { transactions: [{ merchant: "Rogers", amount: -120, date: "2026-02-03", category: "Housing" }] },
      }),
    );
    expect(out.expenses.transactions![0].amount).toBe(120);
    expect(out.expenses.transactions![0].isRefund).toBeUndefined();
    expect(out.expenses.total).toBe(120);
  });

  it("leaves ordinary charges exactly as before (positive, no flag, false flag dropped)", () => {
    const out = normalizeData({
      statementDate: "2026-02-25",
      bankName: "TD",
      netWorth: 0,
      income: { total: 0, sources: [] },
      expenses: {
        total: 0,
        categories: [],
        transactions: [
          { merchant: "Tim Hortons", amount: 8.5, date: "2026-02-05", category: "Dining" },
          { merchant: "Amazon", amount: 45.99, date: "2026-02-14", category: "Shopping", isRefund: false },
        ],
      },
    } as never);
    expect(out.expenses.transactions!.map((t) => t.amount)).toEqual([8.5, 45.99]);
    expect(out.expenses.transactions!.every((t) => !("isRefund" in t))).toBe(true);
    expect(out.expenses.total).toBeCloseTo(54.49, 2);
  });

  it("does not turn a card payment into spending: payments stay in paymentsMade", () => {
    const out = parseJsonResponse(
      statementJson({
        paymentsMade: 1000,
        expenses: { transactions: [{ merchant: "Costco", amount: 50, date: "2026-02-03", category: "Groceries" }] },
      }),
    );
    expect(out.paymentsMade).toBe(1000);
    expect(out.expenses.total).toBe(50);
  });
});

// ── helpers contract ─────────────────────────────────────────────────────────

describe("refund helpers", () => {
  it("reads legacy rows as charges and new rows as refunds", () => {
    expect(isRefundTxn({ amount: 25 })).toBe(false);
    expect(isRefundTxn({ amount: -25 })).toBe(false); // unflagged = charge, as before
    expect(isRefundTxn({ amount: -25, isRefund: true })).toBe(true);
    expect(isRefundTxn({ amount: 25, isRefund: true })).toBe(true);
    expect(signedSpendAmount({ amount: 25 })).toBe(25);
    expect(signedSpendAmount({ amount: -25 })).toBe(25);
    expect(signedSpendAmount({ amount: -25, isRefund: true })).toBe(-25);
    expect(signedSpendAmount({ amount: 25, isRefund: true })).toBe(-25);
    expect(signedSpendAmount({ amount: Number.NaN })).toBe(0);
    expect(netSpendTotal([{ amount: 1072.11 }, { amount: -1072.11, isRefund: true }])).toBeCloseTo(0, 2);
  });

  it("gives a refund its own fingerprint and override key, leaving charge keys unchanged", () => {
    const charge = txFingerprint("0773", "2026-01-27", 1072.11, "Expedia");
    const refund = txFingerprint("0773", "2026-01-27", -1072.11, "Expedia");
    expect(refund).not.toBe(charge);
    expect(txFingerprint("0773", "2026-01-27", 1072.11, "Expedia")).toBe(charge);
    const k = { date: "2026-01-27", merchant: "Expedia" };
    expect(txnKey("0773", { ...k, amount: -1072.11 })).not.toBe(txnKey("0773", { ...k, amount: 1072.11 }));
    expect(txnKey("0773", { ...k, amount: 1072.11 })).toBe("0773::2026-01-27::107211::expedia");
  });
});

// ── extractAllTransactions ───────────────────────────────────────────────────

function fakeDb(docs: Array<{ id: string; data: Record<string, unknown> }>) {
  const snap = {
    empty: docs.length === 0,
    docs: docs.map((d) => ({ id: d.id, data: () => d.data })),
  };
  const query: Record<string, unknown> = {};
  query.where = () => query;
  query.orderBy = () => query;
  query.get = async () => snap;
  return { collection: () => query } as never;
}

function stmtDoc(id: string, statementDate: string, transactions: unknown[], uploaded: string) {
  return {
    id,
    data: {
      userId: "u1",
      status: "completed",
      uploadedAt: { toDate: () => new Date(uploaded) },
      parsedData: {
        statementDate,
        bankName: "CIBC",
        accountId: "5223 XXXX XXXX 0773",
        accountName: "CIBC Costco World Mastercard",
        accountType: "credit",
        netWorth: -100,
        currency: "CAD",
        income: { total: 0, transactions: [] },
        expenses: { total: 0, categories: [], transactions },
      },
    },
  };
}

describe("extractAllTransactions keeps refunds", () => {
  it("keeps the charge and the same-size refund as two rows with opposite signs", async () => {
    const db = fakeDb([
      stmtDoc("a", "2026-01-26", [{ merchant: "EXPEDIA", amount: 1072.11, date: "2026-01-26", category: "Travel" }], "2026-03-22"),
      stmtDoc(
        "b",
        "2026-02-25",
        [{ merchant: "Expedia", amount: -1072.11, isRefund: true, date: "2026-01-27", category: "Travel" }],
        "2026-03-22",
      ),
    ]);
    const data = await extractAllTransactions("u1", db);
    const rows = data.expenseTxns.filter((t) => /expedia/i.test(t.merchant));
    expect(rows.map((r) => r.amount).sort((x, y) => x - y)).toEqual([-1072.11, 1072.11]);
    expect(rows.find((r) => r.amount < 0)?.isRefund).toBe(true);
    expect(rows.find((r) => r.amount > 0)?.isRefund).toBeUndefined();
    expect(netSpendTotal(rows)).toBeCloseTo(0, 2);
  });

  it("collapses a refund and a charge on the SAME day only when they are the same sign", async () => {
    const db = fakeDb([
      stmtDoc(
        "a",
        "2026-01-26",
        [
          { merchant: "Expedia", amount: 100, date: "2026-01-26", category: "Travel" },
          { merchant: "Expedia", amount: 100, isRefund: true, date: "2026-01-26", category: "Travel" },
        ],
        "2026-03-22",
      ),
    ]);
    const data = await extractAllTransactions("u1", db);
    expect(data.expenseTxns.map((t) => t.amount).sort((x, y) => x - y)).toEqual([-100, 100]);
  });

  it("reads statements stored before refunds existed exactly as before (positive, no flag)", async () => {
    const db = fakeDb([
      stmtDoc(
        "old",
        "2026-02-25",
        [
          { merchant: "Costco", amount: 233.5, date: "2026-02-10", category: "Groceries" },
          { merchant: "Tim Hortons", amount: 4.2, date: "2026-02-11", category: "Dining" },
        ],
        "2026-03-22",
      ),
    ]);
    const data = await extractAllTransactions("u1", db);
    expect(data.expenseTxns.map((t) => t.amount).sort((x, y) => y - x)).toEqual([233.5, 4.2]);
    expect(data.expenseTxns.every((t) => t.isRefund === undefined)).toBe(true);
  });
});

// ── one number everywhere ────────────────────────────────────────────────────

const MONTH = "2026-01";
const BASE: ExpenseTxnRecord[] = [
  txn("2026-01-10", "Loblaws", 300, "Groceries"),
  txn("2026-01-12", "Pizza Place", 100, "Dining"),
  txn("2026-01-15", "Landlord", 1800, "Housing"),
];
const PAIR: ExpenseTxnRecord[] = [
  txn("2026-01-26", "EXPEDIA", 1072.11, "Travel"),
  txn("2026-01-27", "Expedia", -1072.11, "Travel"),
  // Food-theme pair too, so the Daily Spend view is exercised.
  txn("2026-01-20", "Mama Fatma", 120, "Dining"),
  txn("2026-01-21", "Mama Fatma", -120, "Dining"),
];
const WITH_PAIR = [...BASE, ...PAIR];
const INCOME: IncomeTxnRecord[] = [
  {
    date: "2026-01-02",
    txMonth: MONTH,
    amount: 6000,
    source: "ACME",
    description: "ACME",
    accountSlug: "chq",
    accountLabel: "Chequing",
    currency: "CAD",
    category: "Salary",
  } as IncomeTxnRecord,
];

function profileOf(expenseTxns: ExpenseTxnRecord[]): FinancialProfileCache {
  return {
    updatedAt: "2026-02-01T00:00:00.000Z",
    sourceVersion: "refund-test",
    schemaVersion: "56",
    expenseTxns,
    incomeTxns: INCOME,
    accountSnapshots: [],
    allTxMonths: [MONTH],
    latestTxMonth: MONTH,
    monthlyHistory: [],
    homeCurrency: "CAD",
    fxRates: {},
    accountBalanceHistory: [],
    debtPaymentHistory: [],
    cashIncomeEntries: [],
    cashCommitmentEntries: [],
    statementHistory: [],
    accountStatusRecords: [],
  } as unknown as FinancialProfileCache;
}

describe("charge + equal refund nets to zero everywhere", () => {
  beforeEach(() => {
    (globalThis as { __TEST_NOW__?: Date }).__TEST_NOW__ = new Date("2026-04-15T12:00:00");
  });
  afterEach(() => {
    delete (globalThis as { __TEST_NOW__?: Date }).__TEST_NOW__;
  });

  it("computeMonthSpending: total and category lines match the month without the pair", () => {
    const base = computeMonthSpending(MONTH, BASE);
    const withPair = computeMonthSpending(MONTH, WITH_PAIR);
    expect(base.total).toBe(2200);
    expect(withPair.total).toBeCloseTo(2200, 2);
    const travel = withPair.lines.find((l) => l.category === "Travel");
    expect(travel?.amount).toBeCloseTo(0, 2);
    expect(withPair.lines.reduce((s, l) => s + l.amount, 0)).toBeCloseTo(withPair.total, 6);
  });

  it("a refund in a later month than its charge lowers that month only", () => {
    const txns = [
      txn("2026-01-26", "EXPEDIA", 1072.11, "Travel"),
      txn("2026-02-03", "Expedia", -1072.11, "Travel"),
    ];
    expect(computeMonthSpending("2026-01", txns).total).toBeCloseTo(1072.11, 2);
    expect(computeMonthSpending("2026-02", txns).total).toBeCloseTo(-1072.11, 2);
  });

  it("buildSpendingSummary: the month total is the same with or without the pair", () => {
    const run = (t: ExpenseTxnRecord[]) =>
      buildSpendingSummary(t, [], [], [], {}, "CAD", [MONTH]).monthlyHistory.find((m) => m.yearMonth === MONTH)!;
    expect(run(WITH_PAIR).total).toBeCloseTo(run(BASE).total, 2);
    expect(run(WITH_PAIR).total).toBeCloseTo(2200, 2);
  });

  it("buildDailySpend: everyday spend is unchanged by a charge and its refund", () => {
    const run = (t: ExpenseTxnRecord[]) =>
      buildDailySpend({
        expenseTxns: t,
        accountSnapshots: [],
        debtPaymentHistory: [],
        userReviews: [],
        fxRates: {},
        currency: "CAD",
        range: "3m",
      });
    const a = run(BASE);
    const b = run(WITH_PAIR);
    expect(b.everydayDailyRate).toBeCloseTo(a.everydayDailyRate, 6);
    expect(a.everydayDailyRate).toBeGreaterThan(0);
  });

  it("monthlyCashFlow: money out and leftover match the month without the pair", () => {
    const flow = (t: ExpenseTxnRecord[]) => getMonthlyCashFlow(cashFlowInputFromProfile(profileOf(t)), MONTH);
    const a = flow(BASE);
    const b = flow(WITH_PAIR);
    expect(b.moneyOut).toBeCloseTo(a.moneyOut, 2);
    expect(b.leftover).toBeCloseTo(a.leftover, 2);
    expect(a.moneyOut).toBeCloseTo(2200, 2);
  });

  it("chat search_transactions: refund rows are labelled and the total is net", () => {
    const res = executeSearchTransactions(profileOf(WITH_PAIR), { merchant: "Expedia" }, NO_REVIEWS);
    expect(res.ok).toBe(true);
    const data = res.data as { rows: Array<{ type: string; amount: string }>; total_amount: string; note: string };
    expect(data.rows.map((r) => r.type).sort()).toEqual(["expense", "refund"]);
    expect(data.rows.find((r) => r.type === "refund")!.amount).toMatch(/^-/);
    expect(data.total_amount).toMatch(/0\.00$|\$0$/);
    expect(data.note).toMatch(/refund/i);
  });

  it("chat get_spending_summary: identical to the month without the pair", () => {
    const run = (t: ExpenseTxnRecord[]) =>
      executeGetSpendingSummary(profileOf(t), { range: MONTH }, NO_REVIEWS).data as Record<string, unknown>;
    const a = run(BASE);
    const b = run(WITH_PAIR);
    // Travel nets to 0 and Dining nets to the same 100, so every bucket total is identical.
    const bucketTotals = (d: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(d.buckets as Record<string, { total: string }>).map(([k, v]) => [k, v.total]),
      );
    expect(bucketTotals(b)).toEqual(bucketTotals(a));
  });
});
