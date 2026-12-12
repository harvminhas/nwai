/**
 * Merchant refunds and reversals on expense rows.
 *
 * Representation (one rule, used everywhere):
 * - A charge is stored with a positive `amount`.
 * - A merchant refund / reversal is stored with a NEGATIVE `amount`
 *   AND `isRefund: true`. Only the flag marks a refund; an unflagged row is
 *   always a charge (its magnitude counts), exactly as before refunds existed. It reduces spending in the month it posts.
 * - Statements saved before refunds were supported only have positive amounts
 *   and no flag, so they read as charges and nothing about them changes.
 *
 * Whether a credit is a merchant refund (reduces spending) or a payment toward
 * the card balance (`paymentsMade`, not spending) is decided by the AI model
 * while reading the statement. Code only reads the result via these helpers.
 *
 * Every surface that totals spending must go through {@link signedSpendAmount}
 * (directly or via computeMonthSpending) — never `Math.abs(txn.amount)`.
 */

export type RefundAware = {
  amount: number;
  isRefund?: boolean | null;
};

/** True when the row is a merchant refund / reversal rather than a charge. */
export function isRefundTxn(txn: RefundAware): boolean {
  return txn.isRefund === true;
}

function magnitudeOf(value: number): number {
  const n = Math.abs(Number(value));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Signed spending amount for a row: positive for a charge, negative for a
 * refund. Works for legacy rows (positive, no flag) and new rows alike.
 */
export function signedSpendAmount(txn: RefundAware): number {
  const magnitude = magnitudeOf(txn.amount);
  if (magnitude === 0) return 0;
  return isRefundTxn(txn) ? -magnitude : magnitude;
}

/** Same as {@link signedSpendAmount} for a value already converted (e.g. to home currency). */
export function withRefundSign(value: number, txn: RefundAware): number {
  const magnitude = magnitudeOf(value);
  if (magnitude === 0) return 0;
  return isRefundTxn(txn) ? -magnitude : magnitude;
}

/** Sum of signed spend amounts: charges minus refunds. */
export function netSpendTotal(txns: readonly RefundAware[]): number {
  let total = 0;
  for (const t of txns) total += signedSpendAmount(t);
  return total;
}
