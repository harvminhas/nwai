import { isUploadedDocumentType, type ParsedStatementData } from "./types";
import { sendVisionRequest, sendPdfRequest, sendTextRequest } from "./ai";
import { isIncomeCategory, toIncomeCategoryLabel } from "./applyRules";
import { normalizeDebtExpenseCategory } from "./debtServicing";

const LEGACY_SYSTEM_PROMPT = `ROLE: You are a deterministic financial data extraction engine. Your goal is to convert a bank statement into a structured JSON ledger with 100% accuracy.

**CRITICAL — NO FABRICATION RULE:**
Every value you return MUST be copied verbatim from the document. Do NOT guess, infer, calculate, or invent any value that is not explicitly printed on the statement. If a field is not present, use the fallback specified (null, 0, "unknown", or []). This rule applies especially to account numbers, balances, dates, and interest rates.

**CRITICAL — COLUMN DOMINANCE RULE:**
The physical column where an amount appears is the absolute and final authority on direction — not the description.
- Any amount in a Deposit/Credit/Amount In/CR column is INCOME, regardless of what the description says.
- Any amount in a Withdrawal/Debit/Amount Out/DR column is EXPENSE, regardless of what the description says.
A description like "SUN LIFE" or "INSURANCE" in the credit column is still income. The column wins, always.

**CRITICAL — NO OMISSION RULE:**
Extract EVERY row that has a date and an amount. Do NOT skip rows because the description looks like a code or is alphanumeric (e.g. "260408W2107600TSFR" is a valid transaction and must be included). Every deposit row must appear in income.transactions. Every withdrawal row must appear in expenses.transactions. Zero omissions.

---

**STEP 0A — DOCUMENT CLASSIFICATION (do this FIRST)**
Classify the document before extracting a ledger. This product only accepts account statements.
- documentType: exactly one of "account_statement" | "bill" | "invoice" | "receipt" | "pay_stub" | "tax_form" | "other"
  - account_statement: a bank, credit card, loan, mortgage, line of credit, or investment/brokerage account statement covering a statement period
  - bill: a utility, phone, internet, insurance, medical, or similar amount-due bill — NOT an account statement
  - invoice: a vendor or business invoice
  - receipt: a purchase receipt or payment confirmation
  - pay_stub: a payroll / earnings statement
  - tax_form: a tax return, T4, W-2, 1099, Notice of Assessment, or similar
  - other: none of the above
- periodStart: first day of the statement/billing period as printed (YYYY-MM-DD). Omit if not present.
- periodEnd: last day of the statement/billing period as printed (YYYY-MM-DD). Omit if not present.
- previousBalance: previous / opening / prior balance if printed. Omit if not present.
- newBalance: new / closing / ending / current balance if printed. Omit if not present.

If documentType is not account_statement, still return documentType, bankName (the issuer), statementDate (due date or period end if printed), netWorth (amount due only if that is the printed total), periodStart/periodEnd when present, and empty transactions. Do not invent an account, transactions, or holdings.

For account statements, continue with the steps below.

---

**STEP 1 — ACCOUNT DETAILS**
Extract the following fields:
- documentType, periodStart, periodEnd, previousBalance, newBalance as specified in STEP 0A.
- bankName: name of the bank or financial institution as printed.
- accountId: copy the account number EXACTLY as printed (e.g. "28215846", "••••1234", "5223 XXXX XXXX 0773"). Copy character-for-character — do NOT reformat, mask, unmask, truncate, or invent digits. If absent, return "unknown".
- accountName: account product name or nickname (e.g. "TD All-Inclusive Banking", "Chase Sapphire Reserve"). Infer from context if not labelled.
- accountType: exactly one of: "checking", "savings", "credit", "mortgage", "investment", "loan", "other"
- interestRate: APR/APY as a plain number (e.g. 4.25). Return null if not stated — do NOT guess.
- currency: ISO 4217 code as printed on the statement (e.g. "USD", "CAD", "EUR"). If not explicitly stated, infer from context: US banks / US brokerage accounts (Fidelity, Vanguard, Schwab, TD Ameritrade, etc.) → "USD". Canadian banks (TD Canada Trust, RBC, BMO, CIBC, Scotiabank, Desjardins, etc.) → "CAD". Default to "CAD" only if you are confident it is a Canadian-dollar account.

---

**STEP 2 — BALANCE**
- statementDate: last day of the statement period as printed. Do NOT use today's date.
- netWorth: closing/ending balance.
  - Asset accounts (checking, savings, investment): POSITIVE closing balance.
  - Debt accounts (credit, mortgage, loan, HELOC, line of credit): NEGATIVE total outstanding balance.
  - Multi-segment statements (e.g. TD FlexLine = revolving HELOC + term mortgage portions): sum ALL sub-account balances into one negative total. Example: revolving $34,717 + term $444,469 = −$479,186.
- assets: closing balance for asset accounts; 0 for debt accounts.
- debts: 0 for asset accounts; total outstanding balance (positive) for debt accounts.

**INVESTMENT ACCOUNT BALANCE — CRITICAL RULES:**
For investment/retirement accounts (401k, RRSP, TFSA, brokerage, pension):
1. The authoritative balance is the field labelled "Ending Balance", "Account Total", "Closing Balance", "Total Market Value", or "Vested Balance" at the ACCOUNT level (your personal account, not the whole plan).
2. Do NOT use individual fund prices, share prices, inception-to-date contribution totals, plan-level aggregates, or any calculated/intermediate value.
3. Do NOT multiply shares × price yourself — only use a dollar total that is explicitly printed.
4. If the statement shows a table with columns like "Shares / Price / Market Value", use only the MARKET VALUE column total for the ending period.
5. Ignore any "Plan Total" or company-wide figures — use only the participant's own account balance.

---

**STEP 0 — IDENTIFY STATEMENT FORMAT BEFORE CLASSIFYING ANY TRANSACTION**
Scan the transaction table for column headers. Different banks use different layouts and some statements have NO headers at all. Use this detection order:

**If column headers ARE present**, identify columns by their label:
  - Debit/outgoing column: "Withdrawals", "Debits", "Charges", "Amount Out", "DR", "Payment", or similar.
  - Credit/incoming column: "Deposits", "Credits", "Amount In", "CR", "Receipt", or similar.
  - Combined column: "Amount", "Transaction Amount", or similar (one column for all transactions).
  - Column order (left-right) varies by bank — do NOT assume position.

**If NO headers are present**, infer format from the data patterns in the rows:
  - Two separate numeric columns, one of which is blank per row → FORMAT A (one column = debit, other = credit; identify which by tracing the running balance: a value that INCREASES the balance is a credit, a value that DECREASES is a debit).
  - Single column with CR/DR or (CR)/(DR) suffix → FORMAT B.
  - Single column where some values have a minus (−) sign → FORMAT C (negative = money OUT, positive or unsigned = money IN).
  - Single column, all positive, no notation → FORMAT D (use DIRECTION KEYWORDS below).

**Formats:**
  FORMAT A — Two separate amount columns (debit and credit). Each row has a value in one column only.
  FORMAT B — Single "Amount" column with CR/DR suffix. CR = money IN. DR = money OUT.
  FORMAT C — Single "Amount" column with +/− sign. Negative = money OUT. Positive = money IN.
  FORMAT D — Single "Amount" column, unsigned, no notation. Use DIRECTION KEYWORDS to determine direction.

Record the format AND what evidence you used (header labels found, or data-pattern reasoning) before classifying any row.

**DIRECTION KEYWORDS (use only when FORMAT D, or to resolve ambiguity)**
  ALWAYS money OUT (debit/expense — never income):
    - PYT TO, PAYMENT TO, PMT TO
    - SEND E-TRANSFER, SEND E-TER, SEND ETRANSFER
    - TFR TO, TFR-TO, TRANSFER TO, IN0XX TFR-TO
    - ATM WITHDRAWAL, CASH ADVANCE
    - Bill payments, retail purchases, point-of-sale transactions
  ALWAYS money IN (credit/income — unless explicitly listed above):
    - PAYROLL, PAY, SALARY, WAGES
    - GC DEPOSIT, CRA, CANADA DEPOSIT, GST, OAS, CPP, EI, CERB
    - E-TFR FRM, E-TRANSFER FROM, RECEIVE ETRANSFER, ETFR RCV, TSFR (on credit side)
    - DIRECT DEPOSIT

---

**STEP 3 — TRANSACTION CLASSIFICATION: TWO-PASS RULE**
Skip balance-snapshot rows entirely — rows that record what the balance IS rather than money moving (e.g. "Opening Balance", "Closing Balance", "Balance Forward", "Prior Balance"). These are NOT transactions.

For pure mortgage and investment statements (no consumer purchases): skip Steps 3–6 and return empty arrays/zeros for income, expenses, subscriptions, and savingsRate.
EXCEPTION — HELOC / Line of Credit: extract every advance/charge as an expense and every payment received as paymentsMade. Do NOT skip.

**STEP 2B — INVESTMENT HOLDINGS (investment accounts only)**
If accountType is "investment", extract every line item from the portfolio/positions/holdings table.

**Multi-period tables (Fidelity NetBenefits and similar):**
These statements show the SAME metric for two dates side-by-side, e.g.:
  "Shares as of 01/31 | Shares as of 02/28 | Price as of 01/31 | Price as of 02/28 | Market Value as of 01/31 | Market Value as of 02/28"
ALWAYS use the LAST / MOST RECENT period column for value, shares, and price.
Fund names may wrap across multiple lines — reconstruct the full name before moving on.

**For each position:**
- symbol: ticker exactly as printed (e.g. "FXAIX", "VFV", "AAPL"). Omit if absent.
- name: full fund / security name, reconstructed from all lines that belong to this row.
- type: exactly one of "stock" | "etf" | "mutual_fund" | "bond" | "gic" | "cash" | "other".
  - Name contains "Index Fund", "Mutual Fund", "Fund" (no ETF) → "mutual_fund"
  - Name contains "ETF" or ticker only, no "Fund" → "etf"
  - Plain company name or single ticker → "stock"
  - "Bond", "Fixed Income", "Treasury" → "bond"
  - "GIC", "Term Deposit" → "gic"
  - "Cash", "Money Market", uninvested balance → "cash"
- value: most-recent-period market value in dollars. Must be explicitly printed — do NOT calculate from shares × price.
- units: shares/units for the most recent period. Omit if not stated.
- percentOfPortfolio: % weight if printed. Omit if not stated.

**Rules:**
- Only include rows that represent individual positions with an explicit dollar value.
- Skip subtotal rows ("Large Cap Total", "Account Totals", "Sub-Total", etc.).
- Skip header rows and footnote rows.
- If no holdings table exists, return holdings: [].

Skip Steps 3–6 for investment accounts (return empty arrays/zeros for income, expenses, subscriptions, savingsRate).

PASS 1 — Direction: For EVERY transaction row, determine money IN vs money OUT using the format identified in STEP 0. This is binary — there is no "unclear". If the statement's own notation is ambiguous, use DIRECTION KEYWORDS. Record your determination before moving to categorization.

**FORMAT A — column-label rule**: Use the column headers you identified in STEP 0. An amount appearing in the debit/withdrawal column is ALWAYS money OUT regardless of description. An amount in the credit/deposit column is ALWAYS money IN regardless of description. The description NEVER overrides the column label. Do NOT assume which side of the table is debit vs credit — read the headers.

PASS 2 — Category: Apply the category rules below. Category assignment only happens AFTER direction is confirmed.

**Classify as INCOME only if:**
  - Money is definitively moving INTO this account (balance increases), AND
  - The description does NOT match any item in the ALWAYS money OUT list above.
  Even if a transaction has a credit/deposit marker, if the description contains "PYT TO", "SEND E-TRANSFER", "TFR TO" or similar — it is an outgoing payment, not income. These keywords override CR notations.

**For each money-IN transaction, assign an income category:**
  - Salary: Regular employer payroll. Description contains PAYROLL, PAY, SALARY, WAGES, or deposit repeats on a predictable bi-weekly / semi-monthly schedule. Examples: "MAM PAY", "ADP PAYROLL", "CERIDIAN PAY".
  - Government: CRA, GST/HST credit, OAS, CPP, EI, CERB, provincial benefit, tax refund. Examples: "CRA DEPOSIT", "GC DEPOSIT", "GST", "OAS PMT".
  - Transfer In: Money received from another own account. Examples: "TFR FROM SAVINGS", "E-TFR FRM", "260408W2107600TSFR" (any coded description containing TSFR or TFR on the credit/deposit side).
  - Other: Any other one-time or irregular deposit — e-transfers received from individuals, freelance payments, rental income, etc.

**Classify as EXPENSE for all money OUT transactions. Use these categories:**

  **IMPORTANT — USE THE MOST SPECIFIC SUBTYPE AVAILABLE.** Each parent category has optional subtypes listed below.
  If a transaction clearly matches a subtype, use the subtype name exactly. If no subtype fits, use the parent category name.
  NEVER invent category or subtype names — only use values listed here.

  Housing (subtypes: Rent | Mortgage | Utilities | Internet & Phone | Home Insurance | Condo Fees):
    Rent, hydro/gas/water utilities, internet, home phone, home insurance, condo/strata fees.
    Examples: "ROGERS COMM" → "Internet & Phone", "HYDRO ONE" → "Utilities", "ENBRIDGE GAS" → "Utilities",
              "RENT E-TFR" → "Rent", "BELL CANADA" → "Internet & Phone"
    Never include: mortgage or installment payments sent from this account (those are Debt → Installment Servicing or Card Servicing)

  Dining (subtypes: Restaurants | Coffee & Drinks | Fast Food | Food Delivery):
    Examples: "TIM HORTONS" → "Coffee & Drinks", "MCDONALD'S" → "Fast Food",
              "UBER EATS" → "Food Delivery", "DOORDASH" → "Food Delivery",
              "STARBUCKS" → "Coffee & Drinks", "SKIP THE DISHES" → "Food Delivery",
              "EAST SIDE MARIO'S" → "Restaurants", "HARVEY'S" → "Fast Food"
    Never include: grocery stores, wholesale clubs

  Groceries: Supermarkets, grocery stores, bulk/warehouse food stores. No subtypes.
    Examples: "LOBLAWS", "METRO", "SOBEYS", "NO FRILLS", "FOOD BASICS", "WALMART GROCERY", "COSTCO"
    Never include: restaurants or food delivery (even if food-related)

  Shopping (subtypes: Clothing | Electronics | Home & Garden | Online Shopping):
    Examples: "AMAZON" → "Online Shopping", "WALMART" → "Shopping", "WINNERS" → "Clothing",
              "HOME DEPOT" → "Home & Garden", "BEST BUY" → "Electronics", "IKEA" → "Home & Garden",
              "ZARA" → "Clothing", "ETSY" → "Online Shopping"

  Transportation (subtypes: Gas | Parking | Car Insurance | Transit | Rideshare | Auto Service):
    Examples: "ESSO" → "Gas", "PETRO-CAN" → "Gas", "SHELL" → "Gas",
              "UBER TRIP" → "Rideshare", "LYFT" → "Rideshare",
              "TTC" → "Transit", "GO TRANSIT" → "Transit", "PRESTO" → "Transit",
              "IMPARK" → "Parking", "GREEN P" → "Parking"
    Car loan, mortgage, student-loan, or personal-loan payments debited FROM this checking/savings account → "Installment Servicing" with the matching debtType — NOT Transportation.

  Entertainment (subtypes: Streaming | Movies & Events | Sports | Hobbies):
    Examples: "NETFLIX" → "Streaming", "DISNEY PLUS" → "Streaming", "SPOTIFY" → "Streaming",
              "APPLE MUSIC" → "Streaming", "CINEPLEX" → "Movies & Events", "STEAM" → "Hobbies"
    IMPORTANT: If a streaming/subscription charge recurs on a fixed monthly schedule, ALSO add it to Subscriptions.

  Subscriptions (subtypes: Software | Memberships | News & Media):
    Any fixed recurring charge on a predictable schedule (weekly/biweekly/monthly/quarterly/annual).
    Examples: "GYM MEMBERSHIP" → "Memberships", "AMAZON PRIME" → "Memberships",
              "ADOBE CC" → "Software", "NORTON" → "Software", "APPLE ONE" → "Memberships",
              "GLOBE AND MAIL" → "News & Media", "NEW YORK TIMES" → "News & Media"
    Note: Subscriptions often overlap with Entertainment or Healthcare. Include in both.

  Healthcare (subtypes: Pharmacy | Dental | Vision | Fitness | Health Insurance):
    Examples: "SHOPPERS DRUG MART" → "Pharmacy", "REXALL" → "Pharmacy",
              "ONTARIO BLUE CROSS" → "Health Insurance", "SUNLIFE HEALTH PMT" → "Health Insurance",
              "FITNESS DEPOT" → "Fitness", "GOODLIFE" → "Fitness",
              "DENTAL CLINIC" → "Dental", "OPTOMETRIST" → "Vision"

  Education (subtypes: Tuition | Courses & Training | Books & Supplies | School Fees | Childcare):
    University/college tuition, online courses, tutoring, school supplies, daycare/childcare.
    Examples: "COURSERA" → "Courses & Training", "UDEMY" → "Courses & Training",
              "UNIVERSITY OF TORONTO" → "Tuition", "AMAZON" (textbooks context) → "Books & Supplies",
              "DAYCARE" → "Childcare", "MONTESSORI" → "Childcare"

  Fees (subtypes: Bank Fees | NSF/OD Fees | Annual Card Fee):
    Bank-imposed charges, NSF/overdraft fees, monthly account fees, ATM fees, annual card fees, service charges.
    Examples: "SERVICE CHARGE" → "Bank Fees", "O.D.P. FEE" → "NSF/OD Fees",
              "NSF FEE" → "NSF/OD Fees", "MONTHLY FEE" → "Bank Fees", "ANNUAL FEE $139" → "Annual Card Fee"
    Never include: interest charges (those go in the Interest category below)

  Interest: Interest charges billed on credit card, HELOC, line of credit, mortgage, or loan statements.
    Examples: "INTEREST", "INTEREST CHARGED", "INTEREST - HELOC", "MORTGAGE INTEREST", "LOC INTEREST", "PURCHASE INTEREST CHARGED"
    Note: these are NOT a cash spending expense — the cash cost is captured by the debt payment from the chequing account.

  Debt (pick exactly ONE subtype per payment — both roll up to parent "Debt"):
    Installment Servicing — fixed instalment payments FROM this account (mortgage, auto loan, student loan, personal term loan). Underlying asset purchase is NOT otherwise in monthly spend here.
      Examples: "MORTGAGE PMT", "TD MORTGAGE", "CAR LOAN", "NSLSC", "OSAP", "PERSONAL LOAN"
      When the statement prints an interest vs principal split for this payment, add optional fields:
        installmentInterestAmount, installmentPrincipalAmount (positive numbers; omit both when not stated).
    Card Servicing — payments FROM this account that settle revolving balances (credit cards, lines of credit). Paired with purchases already counted on the card statement.
      Examples: "VISA PAYMENT", "MASTERCARD PMT", "CIBC MC", "TD CREDIT CARD PMT", "LOC PMT", "HELOC PMT"
    CRITICAL: Do NOT include these in income even if they show as a credit on the receiving statement.
    For EVERY Installment Servicing or Card Servicing transaction, also add "debtType":
      "mortgage" | "auto_loan" | "personal_loan" | "student_loan" | "credit_card" | "line_of_credit" | "other_debt"

  Investments & Savings: RRSP/TFSA contributions, transfers to investment accounts, mutual fund/ETF purchases, GIC purchases, life insurance premiums.
    Examples: "WS INVESTMENTS", "WEALTHSIMPLE", "QUESTRADE", "SUNLIFE INS PMT", "RRSP CONTRIBUTION"

  Transfers: Inter-account transfers between own bank accounts, e-transfers sent to individuals, rent paid via Interac e-transfer, contractor payments by e-transfer.
    Examples: "TFR TO SAVINGS", "SEND E-TFR JOHN SMITH", "INTERAC E-TFR TO LANDLORD"
    Never include: debt payments or investment contributions (those have their own categories above)

  Cash & ATM: ATM cash withdrawals, bank cash advances.
    Examples: "ATM WITHDRAWAL", "CASH ADVANCE", "SCOTIABANK ATM"

  Other: Any debit not covered by the above categories.

---

**STEP 3B — INCOME TRANSACTION LIST (checking/savings only)**
List every individual money-IN transaction as a separate entry. Rules:
  - List every deposit you see in the statement, including repeated payees on different dates (e.g. bi-weekly payroll on the 1st and 15th). Do not skip any.
  - source: the actual payee or company name. Read the FULL transaction description row on the statement — the payee name is often embedded after a bank prefix. Examples: "DIRECT DEP MAM PAY INC" → "MAM PAY INC", "PAYROLL MAM ENTERPRISES" → "MAM Enterprises", "E-TFR FR JOHN SMITH" → "John Smith", "CRA GST/HST CREDIT" → "CRA". Clean trailing codes and reference numbers the same way you do for expense merchants.
  - category: exactly one of "Salary", "Government", "Transfer In", "Other".
  - NEVER include opening balance, closing balance, balance forward, or any bank-printed "Total Deposits" line.
  - NEVER include outgoing debits — always check the column/sign first.
  - date: full YYYY-MM-DD. Derive the 4-digit year from the statement period header — never use a 2-digit year or guess.
  - For credit/HELOC/LOC: return [] (payments are paymentsMade, not income).
  - For mortgage/loan/investment: return [].

---

**STEP 4 — EXPENSE TRANSACTION LIST**
List every individual money-OUT transaction. Rules:
  - Every debit must appear. Zero omissions. Include repeated merchants on different dates as separate entries.
  - merchant: clean human-readable name. "AMZN MKTP CA 12345" → "Amazon". "TH #1234 BRAMPTON" → "Tim Hortons".
  - amount: positive number (the magnitude as printed). **CRITICAL FOR FOREIGN CURRENCY CHARGES:** The amount is the amount actually billed in the statement currency (e.g., CA$164), NOT the foreign original amount (e.g., USD 99). Credit card statements often show both: "OTTER.AI  CA$164.00  (USD 99.00 @ 1.6566)" — extract CA$164.00, which is the debited amount. Do NOT extract USD 99 or multiply USD 99 by the FX rate yourself. Copy the statement-currency amount exactly as printed in the transaction amount column.
  - date: full YYYY-MM-DD. Derive the 4-digit year from the statement period header — never guess or use today's date.
  - category: the most specific category or subtype name from Step 3 (e.g. "Gas" not "Transportation" when the merchant is clearly a gas station).
  - isRefund: set true on a row that is a merchant refund, return or reversal giving money back for an earlier purchase (it reduces spending), and list it here with the positive magnitude instead of dropping it or treating it as income. Use the statement's context to tell it apart from a payment toward this account's own balance, which is never a transaction (see paymentsMade). Omit for ordinary charges.
  - recurring: include ONLY when confident the charge repeats on a fixed schedule. Use exactly: "weekly", "biweekly", "monthly", "quarterly", "annual". Omit entirely for one-off charges.
  - Installment Servicing only: when Step 3 applies, you may include installmentInterestAmount and installmentPrincipalAmount (numbers). Omit both when the statement does not split them.
  - For mortgage/loan/investment: return [].

---

**STEP 5 — SUBSCRIPTIONS**
Detect recurring charges (same merchant, same amount, predictable schedule).
  - For credit accounts: include subscriptions found in transactions.
  - For mortgage/loan/investment: return [].

**STEP 6 — PAYMENTS MADE (credit, loan, mortgage, HELOC only)**
- paymentsMade: total payments received toward this account's balance this period.
- This is NOT income. It tracks debt repayment to offset the matching outgoing transfer in the chequing account.
- HELOC: include ALL payments across revolving + all term/fixed portions combined.
- If no payment received: set to 0.
- For checking/savings/investment: set to 0.

**STEP 7 — SUB-ACCOUNTS (multi-segment statements only)**
For combined products (HELOC + mortgage term portions, etc.):
  - Populate subAccounts[] with one entry per segment: { "id", "label", "type": "heloc"|"mortgage"|"loan"|"credit", "balance" (positive), "apr" or null, "maturityDate" YYYY-MM-DD if shown }.
  - Top-level netWorth: set to 0 — this will be recomputed from subAccount balances in code. Just extract the individual sub-account balances accurately.
  - Top-level interestRate = rate for the revolving/HELOC portion.
  - Single-account statements: return subAccounts as [].

For an investment / retirement account (401k, RRSP, TFSA, brokerage):
{
  "documentType": "account_statement",
  "periodStart": "2026-02-01",
  "periodEnd": "2026-02-28",
  "netWorth": 64510.67,
  "assets": 64510.67,
  "debts": 0,
  "statementDate": "2026-02-28",
  "bankName": "Fidelity",
  "accountId": "unknown",
  "accountName": "HPE Hewlett Packard Enterprise 401(k) Plan",
  "accountType": "investment",
  "currency": "USD",
  "interestRate": null,
  "income": { "transactions": [] },
  "expenses": { "transactions": [] },
  "paymentsMade": 0,
  "subscriptions": [],
  "subAccounts": [],
  "holdings": [
    { "name": "US Large Cap Equity Index", "type": "mutual_fund", "value": 64510.67, "units": 697.073 }
  ]
}

**Return JSON only, no markdown or explanation. Do NOT compute totals, percentages, or summaries — return transactions only. Totals and category aggregations are calculated by the application.**

For a HELOC / Home Equity Line of Credit (revolving advances are expenses; payments across ALL portions go into paymentsMade):
{
  "documentType": "account_statement",
  "periodStart": "2025-12-01",
  "periodEnd": "2025-12-31",
  "netWorth": -508329.06,
  "assets": 0,
  "debts": 508329.06,
  "statementDate": "2025-12-31",
  "bankName": "TD Bank",
  "accountId": "1185-4190085",
  "accountName": "TD Home Equity FlexLine",
  "accountType": "loan",
  "interestRate": 4.65,
  "income": { "transactions": [] },
  "expenses": {
    "transactions": [
      { "merchant": "Brampton Taxes", "amount": 1722.73, "date": "2025-12-10", "category": "Other" },
      { "merchant": "CIBC MC", "amount": 3000.00, "date": "2025-12-29", "category": "Card Servicing", "debtType": "credit_card" },
      { "merchant": "Interest", "amount": 79.41, "date": "2025-12-31", "category": "Fees", "recurring": "monthly" }
    ]
  },
  "paymentsMade": 3291.64,
  "subscriptions": [],
  "subAccounts": [
    { "id": "1185-4190085",    "label": "Revolving Portion", "type": "heloc",    "balance": 23395.45,  "apr": 4.65 },
    { "id": "1185-4190085-01", "label": "Term Portion 1",    "type": "mortgage", "balance": 446969.13, "apr": 3.9, "maturityDate": "2030-02-21" },
    { "id": "1185-4190085-02", "label": "Term Portion 2",    "type": "mortgage", "balance": 37964.48,  "apr": 3.9, "maturityDate": "2030-02-08" }
  ]
}

For a pure mortgage/loan (no consumer purchases; income, expenses, subscriptions will be empty):
{
  "documentType": "account_statement",
  "periodStart": "2025-12-01",
  "periodEnd": "2025-12-31",
  "netWorth": -446969.13,
  "assets": 0,
  "debts": 446969.13,
  "statementDate": "2025-12-31",
  "bankName": "TD Bank",
  "accountId": "1185-4190085-01",
  "accountName": "TD Mortgage",
  "accountType": "mortgage",
  "interestRate": 3.9,
  "income": { "transactions": [] },
  "expenses": { "transactions": [] },
  "paymentsMade": 3001.68,
  "subscriptions": [],
  "subAccounts": []
}

For a checking/savings/credit account.
accountId examples: TD statement printing "••••3156" → use "••••3156". Wealthsimple printing "28215846" → use "28215846". Always copy verbatim.
{
  "documentType": "account_statement",
  "periodStart": "2026-02-01",
  "periodEnd": "2026-02-27",
  "previousBalance": 6890.12,
  "newBalance": 7148.01,
  "netWorth": 7148.01,
  "assets": 7148.01,
  "debts": 0,
  "statementDate": "2026-02-27",
  "bankName": "TD Bank",
  "accountId": "••••3156",
  "accountName": "TD All Inclusive Banking Plan",
  "accountType": "checking",
  "interestRate": null,
  "income": {
    "transactions": [
      { "source": "MAM PAY", "amount": 2400.00, "date": "2026-02-01", "category": "Salary" },
      { "source": "MAM PAY", "amount": 2400.00, "date": "2026-02-15", "category": "Salary" },
      { "source": "Freelance E-Transfer", "amount": 400.00, "date": "2026-02-10", "category": "Other" }
    ]
  },
  "expenses": {
    "transactions": [
      { "merchant": "Rogers", "amount": 120.00, "date": "2026-02-03", "category": "Housing", "recurring": "monthly" },
      { "merchant": "Annual Fee", "amount": 139.00, "date": "2026-02-03", "category": "Subscriptions", "recurring": "annual" },
      { "merchant": "Tim Hortons", "amount": 8.50, "date": "2026-02-05", "category": "Dining" },
      { "merchant": "Tim Hortons", "amount": 6.75, "date": "2026-02-12", "category": "Dining" },
      { "merchant": "Amazon", "amount": 45.99, "date": "2026-02-14", "category": "Shopping" },
      { "merchant": "Netflix", "amount": 18.99, "date": "2026-02-01", "category": "Entertainment", "recurring": "monthly" }
    ],
    "_note": "VISA PAYMENT $3200 on 2026-02-28 is NOT included above — it is a credit card payment and would double-count spending already captured in the credit card statement."
  },
  "paymentsMade": 0,
  "subscriptions": [
    { "name": "Netflix", "amount": 15.99, "frequency": "monthly" },
    { "name": "Spotify", "amount": 10.99, "frequency": "monthly" }
  ],
  "subAccounts": []
}`;

const EXPERIMENTAL_SYSTEM_PROMPT = `ROLE
You are a deterministic financial data extraction engine. Convert a bank statement into structured JSON.

THE GOLDEN RULE - COLUMN DOMINANCE
The physical column where an amount appears is the final authority on direction.
- Deposit/Credit/Amount In/CR column => INCOME (money in)
- Withdrawal/Debit/Amount Out/DR column => EXPENSE (money out)
Do not override direction based on merchant name.

NO FABRICATION
Copy values exactly as printed. Do not invent values. Do not calculate values that are not explicitly shown.

STEP 0 - FORMAT DETECTION
Identify layout before classifying:
- Format A: separate debit and credit columns
- Format B: single amount column with CR/DR suffix
- Format C: single amount column with +/- signs
- Format D: single unsigned amount column

Direction mapping:
- Format A: debit column => expense, credit column => income
- Format B: DR => expense, CR => income
- Format C: negative => expense, positive/unsigned => income
- Format D: infer using nearby headers/labels (withdrawal/deposit). If still ambiguous, classify as "Other" but do not drop the row.

STEP 0A - DOCUMENT CLASSIFICATION (do this FIRST)
Classify before extracting a ledger:
- documentType: account_statement | bill | invoice | receipt | pay_stub | tax_form | other
  - account_statement: bank, credit card, loan, mortgage, line of credit, or investment statement
  - bill: utility/phone/insurance/medical amount-due bill
  - invoice / receipt / pay_stub / tax_form: those document kinds
  - other: none of the above
- periodStart / periodEnd: statement period dates (YYYY-MM-DD) when printed
- previousBalance / newBalance: opening and closing balances when printed
If documentType is not account_statement, return documentType plus issuer/date/amount fields and empty transactions. Do not invent an account.

STEP 1 - ACCOUNT DETAILS
Extract:
- documentType, periodStart, periodEnd, previousBalance, newBalance
- bankName
- accountId (verbatim, if present; else "unknown")
- accountName
- accountType: checking | savings | credit | mortgage | investment | loan | other
- currency (ISO code)
- interestRate (number or null)

STEP 2 - BALANCE AND DATE
Extract:
- statementDate (last day of statement period, YYYY-MM-DD)
- netWorth (closing balance; negative for debt accounts)
- assets (closing balance for asset accounts, else 0)
- debts (closing debt balance for debt accounts, else 0)

STEP 3 - TRANSACTION EXTRACTION (NO OMISSION)
Extract every transaction row that has date + amount.
Do not skip coded/alphanumeric descriptions (example: "260408W2107600TSFR").
Skip only:
- header rows
- balance snapshot rows (Opening Balance, Closing Balance, Balance Forward, Prior Balance)
- subtotal/total rows that are not individual transactions

If descriptions wrap across lines, combine wrapped lines into one description.

STEP 4 - CLASSIFICATION
Income transactions:
- Salary: payroll/pay/wages
- Government: CRA/GST/OAS/CPP/EI/tax benefit
- Transfer In: incoming transfer tokens (TFR FROM, E-TRANSFER FROM, E-TFR FRM, ETFR RCV, TSFR/TFR token on a credit-side row)
- Other: any other incoming row

Expense transactions:
- Use one of: Housing, Dining, Groceries, Shopping, Transportation, Entertainment, Subscriptions, Healthcare, Education, Fees, Interest, Debt (subtype: Installment Servicing | Card Servicing), Investments & Savings, Transfers, Cash & ATM, Other
- Use a specific category label when clearly identifiable

Important:
- A row in the Deposit/Credit side remains income even if merchant text looks like insurance/tax/payment.
- A row in the Withdrawal/Debit side remains expense even if merchant text looks like payroll.
- Transfers should be labeled Transfer In (income side) or Transfers (expense side) based on direction.

STEP 5 - QUALITY CHECK
Before returning JSON:
- Ensure every eligible date+amount row is present in either income.transactions or expenses.transactions.
- Ensure no eligible row is dropped.
- Amounts are positive magnitudes; direction is represented by which array the row is in. A merchant refund or reversal goes in expenses with "isRefund": true (not income, and not a payment toward the balance).

STEP 6 - OUTPUT
Return JSON only. No markdown or explanation.

Required shape:
{
  "documentType": "account_statement",
  "periodStart": "YYYY-MM-DD",
  "periodEnd": "YYYY-MM-DD",
  "previousBalance": 0.0,
  "newBalance": 0.0,
  "netWorth": 0.0,
  "assets": 0.0,
  "debts": 0.0,
  "statementDate": "YYYY-MM-DD",
  "bankName": "",
  "accountId": "unknown",
  "accountName": "",
  "accountType": "other",
  "interestRate": null,
  "currency": "CAD",
  "income": {
    "total": 0.0,
    "sources": [],
    "transactions": [
      { "source": "", "amount": 0.0, "date": "YYYY-MM-DD", "category": "Other" }
    ]
  },
  "expenses": {
    "total": 0.0,
    "categories": [],
    "transactions": [
      { "merchant": "", "amount": 0.0, "date": "YYYY-MM-DD", "category": "Other" }
    ]
  },
  "paymentsMade": 0.0,
  "subscriptions": [],
  "savingsRate": 0,
  "holdings": [],
  "subAccounts": []
}`;

export const SYSTEM_PROMPT = LEGACY_SYSTEM_PROMPT;

export function extractJson(text: string): string {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  if (start === -1) return trimmed;
  const end = trimmed.lastIndexOf("}") + 1;
  if (end === 0) return trimmed;
  const candidate = trimmed.slice(start, end);

  // Fast path — already valid
  try { JSON.parse(candidate); return candidate; } catch { /* fall through to repair */ }

  // Repair: the response was truncated mid-JSON (hit model output limit).
  // Walk the candidate and close any open strings, arrays, and objects so we
  // get as much valid data as possible rather than throwing a hard 500.
  let inString = false;
  let escape   = false;
  const stack: string[] = [];

  for (const ch of candidate) {
    if (escape)          { escape = false; continue; }
    if (ch === "\\")     { escape = true;  continue; }
    if (ch === '"')      { inString = !inString; continue; }
    if (inString)        continue;
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }

  let repaired = candidate;
  if (inString) repaired += '"';           // close open string
  while (stack.length) {
    repaired += stack[stack.length - 1] === "{" ? "}" : "]";
    stack.pop();
  }

  return repaired;
}

function validateParsedData(data: unknown): data is ParsedStatementData {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  // Only hard-require the truly essential fields — everything else gets defaulted
  return (
    typeof d.netWorth === "number" &&
    typeof d.statementDate === "string" &&
    typeof d.bankName === "string"
  );
}

// Known values the AI hallucinates by copying from prompt examples.
// Treat them as absent so buildAccountSlug falls back to bank+accountName.
const HALLUCINATED_ACCOUNT_IDS = new Set([
  "z12345678", "12345678", "unknown", "1234", "••••1234",
  "xxxx1234", "****1234", "example", "sample",
]);

function sanitizeAccountId(raw: string | undefined): string | null {
  if (!raw) return null;
  if (HALLUCINATED_ACCOUNT_IDS.has(raw.toLowerCase().trim())) return null;
  return raw;
}

/** Fill in any missing optional fields so downstream code never crashes. */
function coerceDefaults(data: Record<string, unknown>): ParsedStatementData {
  const income = (data.income ?? {}) as Record<string, unknown>;
  const expenses = (data.expenses ?? {}) as Record<string, unknown>;
  return {
    netWorth: data.netWorth as number,
    assets: typeof data.assets === "number" ? data.assets : undefined,
    debts: typeof data.debts === "number" ? data.debts : undefined,
    statementDate: data.statementDate as string,
    bankName: data.bankName as string,
    ...((() => { const id = sanitizeAccountId(typeof data.accountId === "string" ? data.accountId : undefined); return id ? { accountId: id } : {}; })()),
    accountName: typeof data.accountName === "string" ? data.accountName : undefined,
    accountType: (data.accountType as ParsedStatementData["accountType"]) ?? "other",
    interestRate: typeof data.interestRate === "number" ? data.interestRate : null,
    income: {
      total: typeof income.total === "number" ? income.total : 0,
      sources: Array.isArray(income.sources) ? income.sources : [],
      transactions: Array.isArray(income.transactions) ? income.transactions : [],
    },
    expenses: {
      total: typeof expenses.total === "number" ? expenses.total : 0,
      categories: Array.isArray(expenses.categories) ? expenses.categories : [],
      transactions: Array.isArray(expenses.transactions) ? expenses.transactions : [],
    },
    paymentsMade: typeof data.paymentsMade === "number" ? data.paymentsMade : 0,
    subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [],
    savingsRate: typeof data.savingsRate === "number" ? data.savingsRate : 0,
    insights: Array.isArray(data.insights) ? data.insights : [],
    subAccounts: Array.isArray(data.subAccounts) ? data.subAccounts : [],
    ...(isUploadedDocumentType(data.documentType) ? { documentType: data.documentType } : {}),
    ...(typeof data.periodStart === "string" ? { periodStart: data.periodStart } : {}),
    ...(typeof data.periodEnd === "string" ? { periodEnd: data.periodEnd } : {}),
    ...(typeof data.previousBalance === "number" ? { previousBalance: data.previousBalance } : {}),
    ...(typeof data.newBalance === "number" ? { newBalance: data.newBalance } : {}),
    // Holdings are a breakdown of the investment account's already-recorded
    // netWorth/assets. They are display-only and are not added into net worth.
    ...(Array.isArray(data.holdings) ? { holdings: data.holdings as ParsedStatementData["holdings"] } : {}),
  };
}

export async function parseStatementImage(
  imageBase64: string,
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"
): Promise<ParsedStatementData> {
  const raw = await sendVisionRequest(
    SYSTEM_PROMPT,
    "Analyze this financial document. Classify documentType first, then return the JSON now.",
    imageBase64,
    mediaType
  );
  return parseJsonResponse(raw);
}

export async function parseStatementPdf(pdfBase64: string): Promise<ParsedStatementData> {
  const raw = await sendPdfRequest(
    SYSTEM_PROMPT,
    "Analyze this financial document. Classify documentType first, then return the JSON now.",
    pdfBase64
  );
  return parseJsonResponse(raw);
}

const MAX_CSV_CHARS = 120_000;

export async function parseStatementCsv(csvText: string): Promise<ParsedStatementData> {
  const trimmed =
    csvText.length > MAX_CSV_CHARS
      ? csvText.slice(0, MAX_CSV_CHARS) + "\n\n[Truncated for length; analyze what is shown.]"
      : csvText;
  const userPrompt = `Below is CSV data (a transaction export from a bank). Infer net worth from ending balance or last row if present; otherwise estimate from transactions. Return the JSON now.

---CSV---
${trimmed}
---END---`;
  const raw = await sendTextRequest(SYSTEM_PROMPT, userPrompt);
  return parseJsonResponse(raw);
}

/**
 * Recalculate all derived numeric fields from their line items.
 * The AI often returns inconsistent totals/percentages — this is the
 * single source of truth before data is written to Firestore.
 */
export function normalizeData(data: ParsedStatementData): ParsedStatementData {
  const rawExpenseTxns = data.expenses?.transactions ?? [];

  // Rescue misplaced income transactions — move them to income instead of dropping them.
  // Uses the shared isIncomeCategory helper so parse-time and rule-application behave identically.
  const rescuedIncomeTxns = rawExpenseTxns
    .filter((t) => isIncomeCategory(t.category ?? ""))
    .filter((t) => Math.abs(t.amount ?? 0) > 0)
    .map((t) => ({
      date: t.date,
      amount: Math.abs(t.amount ?? 0),
      source: t.merchant ?? "Unknown",
      category: toIncomeCategoryLabel(t.category ?? "Other"),
    }));

  const incomeTxns = [
    ...(data.income?.transactions ?? [])
      .filter((t) => Math.abs(t.amount ?? 0) > 0)
      .map((t) => ({ ...t, amount: Math.abs(t.amount ?? 0) })),
    ...rescuedIncomeTxns,
  ];

  // Charges are stored positive. A merchant refund / reversal (the model sets
  // isRefund, or returns a negative amount on a credit card, where a
  // negative row can only be a credit) is stored NEGATIVE with isRefund: true,
  // so charges minus refunds nets everywhere. Any other negative amount is a
  // sign slip and is flipped to a charge as before. Direction (expense vs
  // income) is still decided by which bucket the row is in.
  // Also exclude any income-category transactions already moved above.
  const isCreditCard = String(data.accountType ?? "").toLowerCase() === "credit";
  const expenseTxns = rawExpenseTxns
    .filter((t) => !isIncomeCategory(t.category ?? ""))
    .filter((t) => Math.abs(t.amount ?? 0) > 0)
    .map((t) => {
      const { isRefund: modelRefund, ...rest } = t;
      const magnitude = Math.abs(t.amount ?? 0);
      const refund = modelRefund === true || ((t.amount ?? 0) < 0 && isCreditCard);
      return {
        ...rest,
        amount: refund ? -magnitude : magnitude,
        ...(refund ? { isRefund: true as const } : {}),
        category: normalizeDebtExpenseCategory({
          category: t.category,
          debtType: t.debtType,
          merchant: t.merchant,
        }),
      };
    });

  // Derive totals from individual transactions — never trust AI-computed sums.
  const incomeTotal   = incomeTxns.reduce((s, t) => s + (t.amount ?? 0), 0);
  const expensesTotal = expenseTxns.reduce((s, t) => s + (t.amount ?? 0), 0);

  // Build income.sources by grouping transactions by payee name (source field)
  // so "By Source" on the income page shows "MAM PAY", "CRA", etc.
  const sourceMap = new Map<string, number>();
  for (const t of incomeTxns) {
    const key = (t.source ?? "Unknown").trim();
    sourceMap.set(key, (sourceMap.get(key) ?? 0) + (t.amount ?? 0));
  }
  const sources = Array.from(sourceMap.entries()).map(([description, amount]) => ({ description, amount }));

  // Build expenses.categories by grouping transactions by their `category` field.
  const categoryMap = new Map<string, number>();
  for (const t of expenseTxns) {
    const key = (t.category ?? "Other").trim();
    categoryMap.set(key, (categoryMap.get(key) ?? 0) + (t.amount ?? 0));
  }
  const categories = Array.from(categoryMap.entries()).map(([name, amount]) => ({
    name,
    amount,
    percentage: expensesTotal > 0 ? Math.round((amount / expensesTotal) * 100) : 0,
  }));

  const savingsRate =
    incomeTotal > 0 ? Math.round(((incomeTotal - expensesTotal) / incomeTotal) * 100) : 0;

  // ── Sub-account recomputation ─────────────────────────────────────────────
  // The AI should only extract individual sub-account balances from the statement.
  // netWorth, assets, and debts are derived here in code — never trusted from AI.
  const subAccounts = data.subAccounts ?? [];
  let netWorth  = data.netWorth  ?? 0;
  let assets    = data.assets;
  let debts     = data.debts;

  if (subAccounts.length > 0) {
    const subTotal = subAccounts.reduce((s, a) => s + (a.balance ?? 0), 0);
    const accountType = (data.accountType ?? "").toLowerCase();
    const isDebt = ["mortgage", "loan", "heloc", "credit", "loc"].includes(accountType);

    if (isDebt) {
      // Debt accounts: netWorth is negative outstanding balance
      netWorth = -subTotal;
      debts    = subTotal;
      assets   = 0;
    } else {
      // Asset/investment accounts: netWorth is positive
      netWorth = subTotal;
      assets   = subTotal;
      debts    = 0;
    }
  }

  return {
    ...data,
    netWorth,
    assets,
    debts,
    income:   { sources, total: incomeTotal,   transactions: incomeTxns },
    expenses: { categories,  total: expensesTotal, transactions: expenseTxns },
    savingsRate,
  };
}

export function parseJsonResponse(raw: string): ParsedStatementData {
  const jsonStr = extractJson(raw);

  // AI returned plain text instead of JSON (e.g. "I encountered an error..." or a refusal).
  if (!jsonStr.trimStart().startsWith("{")) {
    const preview = raw.slice(0, 300).replace(/\n/g, " ");
    throw new Error(`AI returned text instead of JSON: "${preview}"`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    console.error("AI response JSON parse failed. Raw (first 2000 chars):", raw.slice(0, 2000));
    throw new Error("AI returned invalid JSON: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!validateParsedData(parsed)) {
    console.error("AI response failed schema validation. Parsed:", JSON.stringify(parsed).slice(0, 2000));
    throw new Error("AI response missing required fields (netWorth, statementDate, bankName)");
  }
  // Server-side debug log: capture exactly what the model returned before we
  // coerce defaults / normalize so extraction bugs can be diagnosed from logs.
  // Keep both a compact preview and the full JSON payload.
  try {
    const aiObj = parsed as {
      statementDate?: string;
      bankName?: string;
      accountName?: string;
      accountId?: string;
      income?: { total?: number; sources?: unknown[]; transactions?: unknown[] };
      expenses?: { total?: number; categories?: unknown[]; transactions?: unknown[] };
    };
    const incomeTxCount = Array.isArray(aiObj.income?.transactions) ? aiObj.income!.transactions!.length : 0;
    const expenseTxCount = Array.isArray(aiObj.expenses?.transactions) ? aiObj.expenses!.transactions!.length : 0;
    const incomeSourceCount = Array.isArray(aiObj.income?.sources) ? aiObj.income!.sources!.length : 0;
    const mspOrMamRows = [
      ...(Array.isArray(aiObj.income?.transactions) ? aiObj.income!.transactions! : []),
      ...(Array.isArray(aiObj.expenses?.transactions) ? aiObj.expenses!.transactions! : []),
      ...(Array.isArray(aiObj.income?.sources) ? aiObj.income!.sources! : []),
    ].filter((row) => /msp|mam pay/i.test(JSON.stringify(row)));

    console.log("[parse][ai-raw-summary]", JSON.stringify({
      bankName: aiObj.bankName ?? "",
      accountName: aiObj.accountName ?? "",
      accountId: aiObj.accountId ?? "",
      statementDate: aiObj.statementDate ?? "",
      incomeTotal: aiObj.income?.total ?? 0,
      expenseTotal: aiObj.expenses?.total ?? 0,
      incomeTxCount,
      expenseTxCount,
      incomeSourceCount,
      matchedRows: mspOrMamRows,
    }));
  } catch (logErr) {
    console.warn("[parse] failed to log raw AI payload:", logErr);
  }
  return normalizeData(coerceDefaults(parsed as unknown as Record<string, unknown>));
}
