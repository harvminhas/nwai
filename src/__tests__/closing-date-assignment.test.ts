/**
 * Completeness follows the Statements coverage grid.
 *
 * A statement covers the calendar month of its statement date — the same
 * month the Statements page paints green (coverageMonthForStatement in
 * statementCoverage.ts). The older closing-day rule (day ≤15 = previous
 * month) filed CSV imports dated the 1st, and cards closing early in the
 * next month, under a different month than the Statements page, so the Month
 * dropdown said "Missing" for months that were green there.
 */

import { describe, it, expect } from 'vitest';
import { getSelectableMonths, getLatestCompleteMonth, resolveWindowMonths } from '../lib/rangeUtils';

describe('Closing date assignment rule', () => {
  it('statement dated on the 15th covers its own month (Statements page rule)', () => {
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-15', // 15th = previous month (Sep)
        accountName: 'Amex',
        slug: 'amex-credit-1234',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October is complete: the Statements page files an Oct 15 statement under October
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    expect(octMonth?.missingAccounts).toEqual([]);
    
    // September is incomplete (no September statement)
    const sepMonth = months.find(m => m.yearMonth === '2026-09');
    expect(sepMonth?.isComplete).toBe(false);
  });
  
  it('statement closing on 16th counts for current month', () => {
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-16', // 16th = current month (Oct)
        accountName: 'Amex',
        slug: 'amex-credit-1234',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October should be complete (statement on 16th counts for Oct)
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    expect(octMonth?.missingAccounts).toEqual([]);
    
    // September should be incomplete (no statement counts for Sep)
    const sepMonth = months.find(m => m.yearMonth === '2026-09');
    expect(sepMonth?.isComplete).toBe(false);
  });
  
  it('statement dated on the 3rd covers its own month (Statements page rule)', () => {
    // Nov 3 → October (3 ≤ 15)
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'credit',
        statementMonth: '2026-11',
        statementDate: '2026-11-03', // 3rd = previous month (Oct)
        accountName: 'Chase',
        slug: 'chase-credit-5678',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // November is complete: a Nov 3 statement is green under November on the Statements page
    const novMonth = months.find(m => m.yearMonth === '2026-11');
    expect(novMonth?.isComplete).toBe(true);
    
    // October is incomplete (no October statement)
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(false);
  });
  
  it('statement closing on 21st counts for current month', () => {
    // Oct 21 → October (21 ≥ 16)
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-21', // 21st = current month (Oct)
        accountName: 'Amex',
        slug: 'amex-credit-1234',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October should be complete (statement on 21st counts for Oct)
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    expect(octMonth?.missingAccounts).toEqual([]);
  });
  
  it('statement closing on 31st counts for current month', () => {
    // Oct 31 → October (31 ≥ 16)
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'checking',
        statementMonth: '2026-10',
        statementDate: '2026-10-31', // 31st = current month (Oct)
        accountName: 'TD Checking',
        slug: 'td-checking-9999',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October should be complete (statement on 31st counts for Oct)
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    expect(octMonth?.missingAccounts).toEqual([]);
  });
  
  it('multiple accounts with different closing days', () => {
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'checking',
        statementMonth: '2026-10',
        statementDate: '2026-10-31', // 31st → Oct
        accountName: 'TD Checking',
        slug: 'td-checking-1234',
      },
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-21', // 21st → Oct
        accountName: 'Amex',
        slug: 'amex-credit-5678',
      },
      {
        accountType: 'credit',
        statementMonth: '2026-11',
        statementDate: '2026-11-03', // 3rd → Oct
        accountName: 'Chase',
        slug: 'chase-credit-9999',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October is incomplete: Chase's only statement is dated Nov 3
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(false);
    expect(octMonth?.missingAccounts.length).toBe(1);
    expect(octMonth?.missingAccounts[0]).toContain('Chase');
    
    // November is incomplete: only Chase has a November statement
    const novMonth = months.find(m => m.yearMonth === '2026-11');
    expect(novMonth?.isComplete).toBe(false);
    expect(novMonth?.missingAccounts.length).toBe(2);
  });
  
  it('getLatestCompleteMonth uses the Statements coverage month', () => {
    // Use September data so November is definitely in the past
    const accountSnapshots = [
      {
        accountType: 'checking',
        statementMonth: '2026-08',
        statementDate: '2026-08-31', // 31st → Aug
        accountName: 'TD Checking',
        slug: 'td-checking-1234',
      },
      {
        accountType: 'credit',
        statementMonth: '2026-09',
        statementDate: '2026-09-03', // 3rd → Aug
        accountName: 'Chase',
        slug: 'chase-credit-5678',
      },
    ];
    
    const result = getLatestCompleteMonth(accountSnapshots);
    
    // Checking covers August, Chase covers September: no month has both
    expect(result.latestCompleteMonth).toBeUndefined();
  });
  
  it('edge case: statement (or CSV import) dated the 1st covers its own month', () => {
    // Nov 1 → October (1 ≤ 15)
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'credit',
        statementMonth: '2026-11',
        statementDate: '2026-11-01', // 1st = previous month (Oct)
        accountName: 'Visa',
        slug: 'visa-credit-1111',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // November is complete: a Nov 1 statement is green under November on the Statements page
    const novMonth = months.find(m => m.yearMonth === '2026-11');
    expect(novMonth?.isComplete).toBe(true);
    
    // October is incomplete (no October statement)
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(false);
  });
  
  it('all accounts must have statements assigned to month for completeness', () => {
    const now = new Date('2026-12-01T00:00:00');
    
    const accountSnapshots = [
      {
        accountType: 'checking',
        statementMonth: '2026-10',
        statementDate: '2026-10-31', // 31st → Oct
        accountName: 'TD Checking',
        slug: 'td-checking-1234',
      },
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-15', // 15th → Sep (not Oct!)
        accountName: 'Visa',
        slug: 'visa-credit-5678',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // October is complete: both statements are dated in October
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    expect(octMonth?.missingAccounts).toEqual([]);
    
    // September is incomplete: neither account has a September statement
    const sepMonth = months.find(m => m.yearMonth === '2026-09');
    expect(sepMonth?.isComplete).toBe(false);
    expect(sepMonth?.missingAccounts.length).toBe(2);
  });

  it('REGRESSION: current month must never be complete, even with statements (Nov 2, 2026)', () => {
    // Bug: dashboard showed "Based on Sep, Oct and Nov 2026" on Nov 2
    // Root cause: no current month guard in resolveWindowMonths/isMonthComplete
    const now = new Date('2026-11-02T00:00:00');
    (globalThis as any).__TEST_NOW__ = now;
    
    const accountSnapshots = [
      // October statements (complete)
      {
        accountType: 'checking',
        statementMonth: '2026-10',
        statementDate: '2026-10-31',
        accountName: 'TD Checking',
        slug: 'td-checking-1234',
      },
      {
        accountType: 'credit',
        statementMonth: '2026-10',
        statementDate: '2026-10-21',
        accountName: 'Amex',
        slug: 'amex-credit-5678',
      },
      // November statements (exist but current month!)
      {
        accountType: 'checking',
        statementMonth: '2026-11',
        statementDate: '2026-11-01', // 1st → Oct (but this is edge case)
        accountName: 'TD Checking',
        slug: 'td-checking-1234',
      },
    ];
    
    const months = getSelectableMonths(accountSnapshots, now);
    
    // November must NEVER appear as selectable (it's the current month)
    const novMonth = months.find(m => m.yearMonth === '2026-11');
    expect(novMonth).toBeUndefined();
    
    // October should be complete
    const octMonth = months.find(m => m.yearMonth === '2026-10');
    expect(octMonth?.isComplete).toBe(true);
    
    // Test resolveWindowMonths directly
    const monthlyHistory = [
      { yearMonth: '2026-09' },
      { yearMonth: '2026-10' },
      { yearMonth: '2026-11' }, // This exists in data
    ];
    
    const resolved = resolveWindowMonths('3mo', monthlyHistory, accountSnapshots);
    
    // Should NOT include November (current month)
    expect(resolved.months).not.toContain('2026-11');
    // Should include September and October (both past)
    expect(resolved.months.length).toBeLessThanOrEqual(2);
    
    delete (globalThis as any).__TEST_NOW__;
  });
});
