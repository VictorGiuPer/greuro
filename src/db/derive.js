import { db } from './db'
import { monthRange } from '../lib/dates'
import { effectiveAmount } from '../lib/txAmount'
import { balancesFor, accountFlow } from '../lib/savings'

/**
 * Derivation layer — every dashboard/report number is computed from
 * transactions + startingBalance. Nothing here is ever stored.
 *
 * BALANCE MODEL
 * -------------
 * An account's "balance" is its SIGNED net-worth value:
 *   - asset:     starts at +startingBalance
 *   - liability: starts at −startingBalance (startingBalance is entered as a
 *                positive "amount owed")
 * Flows apply uniformly per the documented convention (expense −accountId,
 * income +accountId, transfer −from +to). This keeps transfers net-worth
 * neutral even across asset/liability boundaries: paying 500 € of debt moves
 * value −500 on the asset and +500 on the (negative) liability.
 *
 * Net worth = Σ balances (assets positive, liabilities already negative).
 * UIs that want "amount owed" for a liability display −balance.
 */

/** Signed balances, including repayments received after the expense date. */
export async function accountBalances(atDateMs = null) {
  const [accounts, transactions] = await Promise.all([db.accounts.toArray(), db.transactions.toArray()])
  return balancesFor({ accounts, transactions }, atDateMs ?? Infinity)
}

/** Net worth (Σ signed balances) as of `atDateMs` (default: now). */
export async function netWorthAt(atDateMs = null) {
  const balances = await accountBalances(atDateMs)
  let total = 0
  for (const v of balances.values()) total += v
  return total
}

/** Transactions within a { from, to } range (inclusive), unordered. */
function txInRange(from, to) {
  return db.transactions.where('date').between(from, to, true, true).toArray()
}

/**
 * Category ids flagged `excludeFromStats` ("balance only"). Their transactions
 * still move account balances / net worth, but are ignored by cash flow, net
 * earnings and spending — so quarterly balance corrections don't distort a
 * month's stats.
 */
async function excludedCategoryIds() {
  const cats = await db.categories.filter((c) => Boolean(c.excludeFromStats)).toArray()
  return new Set(cats.map((c) => c.id))
}

/**
 * True when a transaction must not appear in any income / expense / cash-flow
 * statistic: an explicit balance adjustment, or a "balance only" category.
 * Balances and net worth deliberately still count these.
 */
function isStatExcluded(t, excludedCats) {
  if (t.isAdjustment) return true
  return (t.type === 'income' || t.type === 'expense') && excludedCats.has(t.categoryId)
}

/**
 * Cash flow for ONE account over a period — transfers COUNT (this card shows
 * the account's health, so money moving in/out matters regardless of type).
 * @returns {{ inflow: number, outflow: number, net: number }}
 */
export async function cashFlow({ accountId, from, to }) {
  const [transactions, categories] = await Promise.all([db.transactions.toArray(), db.categories.toArray()])
  return accountFlow({ transactions, categories }, accountId, { from, to })
}

/**
 * Expenses grouped by category over a period — transfers EXCLUDED (they are
 * not spending). Sorted largest first.
 * @returns {Promise<Array<{ categoryId: number|null, total: number }>>}
 */
export async function spendingByCategory({ from, to }) {
  const [txs, excluded] = await Promise.all([txInRange(from, to), excludedCategoryIds()])
  const totals = new Map()
  for (const t of txs) {
    if (t.type !== 'expense') continue
    if (isStatExcluded(t, excluded)) continue
    const key = t.categoryId ?? null
    totals.set(key, (totals.get(key) || 0) + effectiveAmount(t))
  }
  return [...totals.entries()]
    .map(([categoryId, total]) => ({ categoryId, total }))
    .sort((a, b) => b.total - a.total)
}

/**
 * Income / expense totals over a period — transfers EXCLUDED.
 * @returns {{ income: number, expense: number, net: number }}
 */
export async function incomeExpenseTotals({ from, to }) {
  const [txs, excluded] = await Promise.all([txInRange(from, to), excludedCategoryIds()])
  let income = 0
  let expense = 0
  for (const t of txs) {
    if (isStatExcluded(t, excluded)) continue
    const amt = effectiveAmount(t)
    if (t.type === 'income') income += amt
    else if (t.type === 'expense') expense += amt
  }
  return { income, expense, net: income - expense }
}

/**
 * Everything the monthly report needs for calendar month `mIdx` of `year`,
 * including the delta vs the previous month and the net-worth change.
 * Category totals carry ids only — the UI resolves names/colors.
 */
export async function monthlyReport(year, mIdx) {
  const range = monthRange(year, mIdx)
  const prevRange = monthRange(mIdx === 0 ? year - 1 : year, (mIdx + 11) % 12)

  const [totals, prevTotals, categories, worthStart, worthEnd] = await Promise.all([
    incomeExpenseTotals(range),
    incomeExpenseTotals(prevRange),
    spendingByCategory(range),
    netWorthAt(range.from - 1),
    netWorthAt(range.to),
  ])

  return {
    range,
    totals,
    prevTotals,
    delta: {
      income: totals.income - prevTotals.income,
      expense: totals.expense - prevTotals.expense,
      net: totals.net - prevTotals.net,
    },
    topCategories: categories,
    netWorthStart: worthStart,
    netWorthEnd: worthEnd,
    netWorthChange: worthEnd - worthStart,
  }
}
