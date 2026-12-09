/**
 * COVERAGE CONSISTENCY CONTRACT
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ An account-month shown as uploaded (green) on the Statements coverage     │
 * │ page must never be reported as missing by the Month dropdown or by the   │
 * │ window completeness checks (which decide the months behind the           │
 * │ dashboard averages, including Net savings).                              │
 * │ Changing these expectations needs Harvinder's explicit sign-off.         │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Expected coverage is read from the Statements page's own grid
 * (computeStatementCoverage), so the test does not re-implement a rule.
 */

import { describe, expect, it } from "vitest";
import type { UserStatementSummary } from "../types";
import { computeStatementCoverage } from "../statementCoverage";
import { getSelectableMonths, isMonthComplete } from "../rangeUtils";

const NOW = new Date(2026, 11, 8); // Dec 8, 2026 → current month 2026-12

type Stmt = {
  slug: string;
  accountType: string;
  statementDate: string;
  source?: "pdf" | "csv";
};

/** Harvinder's November 2026 uploads (statement dates as stored). */
const STATEMENTS: Stmt[] = [
  { slug: "3156", accountType: "checking", statementDate: "2026-08-31" },
  { slug: "3156", accountType: "checking", statementDate: "2026-09-29" },
  { slug: "3156", accountType: "checking", statementDate: "2026-10-01", source: "csv" },
  { slug: "3156", accountType: "checking", statementDate: "2026-11-01", source: "csv" },
  { slug: "3156", accountType: "checking", statementDate: "2026-11-30" }, // uploaded Dec 8
  { slug: "7035", accountType: "credit", statementDate: "2026-09-04" },
  { slug: "7035", accountType: "credit", statementDate: "2026-10-06" },
  { slug: "7035", accountType: "credit", statementDate: "2026-11-04" },
  { slug: "7035", accountType: "credit", statementDate: "2026-12-04" }, // uploaded Dec 8
  { slug: "0773", accountType: "credit", statementDate: "2026-09-25" },
  { slug: "0773", accountType: "credit", statementDate: "2026-10-25" },
  { slug: "0773", accountType: "credit", statementDate: "2026-11-25" }, // uploaded Dec 8
  { slug: "1009", accountType: "credit", statementDate: "2026-09-21" },
  { slug: "1009", accountType: "credit", statementDate: "2026-10-21" },
  { slug: "1009", accountType: "credit", statementDate: "2026-11-21" },
  { slug: "0085", accountType: "loan", statementDate: "2026-11-30" },
];

function asStatementsPageInput(list: Stmt[]): UserStatementSummary[] {
  return list.map((s, i) => ({
    id: `s${i}`,
    uploadedAt: "2026-12-01T00:00:00.000Z",
    fileName: `${s.slug}.pdf`,
    statementDate: s.statementDate,
    bankName: "Bank",
    accountId: s.slug,
    accountName: s.slug,
    accountType: s.accountType,
    status: "completed",
    source: s.source ?? "pdf",
  }));
}

function asStatementHistory(list: Stmt[]) {
  return list.map((s) => ({
    slug: s.slug,
    accountType: s.accountType,
    statementDate: s.statementDate,
    statementMonth: s.statementDate.slice(0, 7),
  }));
}

/** Months the Statements page paints green, per account slug. */
function uploadedOnStatementsPage(list: Stmt[]): Map<string, Set<string>> {
  const grid = computeStatementCoverage(asStatementsPageInput(list), 13);
  const out = new Map<string, Set<string>>();
  for (const g of grid.groups) {
    for (const a of g.accounts) {
      const set = out.get(a.accountSlug) ?? new Set<string>();
      for (const c of a.cells) if (c.state === "uploaded") set.add(c.yearMonth);
      out.set(a.accountSlug, set);
    }
  }
  return out;
}

function slugFromMissingLabel(label: string): string {
  const m = label.match(/•••(\w+)/);
  return m ? m[1] : label;
}

describe("contract: Statements coverage vs Month dropdown / window completeness", () => {
  for (const [label, list] of [
    ["after the Dec 8 uploads", STATEMENTS],
    ["before the Dec 8 uploads", STATEMENTS.filter((s) => !(s.statementDate === "2026-11-30" && s.slug === "3156") && s.statementDate !== "2026-12-04" && !(s.slug === "0773" && s.statementDate === "2026-11-25"))],
  ] as const) {
    it(`never reports an account missing for a month the Statements page shows uploaded (${label})`, () => {
      const uploaded = uploadedOnStatementsPage([...list]);
      const dropdown = getSelectableMonths(asStatementHistory([...list]), NOW);
      const violations: string[] = [];
      for (const month of dropdown) {
        for (const missing of month.missingAccounts) {
          const slug = slugFromMissingLabel(missing);
          if (uploaded.get(slug)?.has(month.yearMonth)) {
            violations.push(`${month.yearMonth}: ${missing}`);
          }
        }
      }
      expect(violations).toEqual([]);
    });
  }

  it("November 2026 is selectable once the November statements are uploaded", () => {
    const nov = getSelectableMonths(asStatementHistory(STATEMENTS), NOW).find((m) => m.yearMonth === "2026-11");
    expect(nov?.missingAccounts).toEqual([]);
    expect(nov?.isComplete).toBe(true);
    expect(isMonthComplete("2026-11", asStatementHistory(STATEMENTS))).toBe(true);
  });

  it("a CSV import dated the 1st of its month covers that month, as on the Statements page", () => {
    const csvOnly: Stmt[] = [
      { slug: "3156", accountType: "checking", statementDate: "2026-10-01", source: "csv" },
      { slug: "3156", accountType: "checking", statementDate: "2026-11-01", source: "csv" },
    ];
    expect(uploadedOnStatementsPage(csvOnly).get("3156")?.has("2026-11")).toBe(true);
    const nov = getSelectableMonths(asStatementHistory(csvOnly), NOW).find((m) => m.yearMonth === "2026-11");
    expect(nov?.isComplete).toBe(true);
  });
});
