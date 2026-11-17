import { budgetAction, readBudget } from './budgetActions'
import { db } from './db'
import { outstandingAmount } from '../lib/txAmount'
import { repaymentFields, validateRepayment } from '../lib/repayment'

/**
 * Transaction CRUD + paged queries.
 *
 * All writes maintain `updatedAt`. `amount` is expected to already be a
 * positive number (the form enforces amount > 0); sign is derived from `type`.
 */

/**
 * Normalize a transaction payload so only the fields relevant to its `type`
 * are populated; the others are forced to null. Keeps the store consistent.
 */
function normalize(data, previous = null) {
  const type = data.type
  const base = {
    type,
    amount: Number(data.amount),
    date: Number(data.date),
    description: (data.description ?? '').trim(),
    categoryId: null,
    accountId: null,
    fromAccountId: null,
    toAccountId: null,
    // Optional travel tag (any type may carry it; only expenses count as spend).
    tripId: data.tripId != null && data.tripId !== '' ? Number(data.tripId) : null,
    // "Needs to be paid back": you fronted the money; `owedAmount` is the
    // total you expect back, `resolved` is the explicit one-way flag that
    // nets it off once received (see lib/txAmount.js). Expense-only.
    reimbursable: 0,
    owedAmount: 0,
    paidBackNote: null,
    resolved: 0,
    // Balance corrections: still move the account balance, but are excluded
    // from every income / expense / cash-flow statistic.
    isAdjustment: data.isAdjustment ? 1 : 0,
    goalId: data.goalId ? Number(data.goalId) : null,
    refundOfTransactionId: data.refundOfTransactionId ? Number(data.refundOfTransactionId) : null,
  }
  if (type === 'transfer') {
    base.fromAccountId = data.fromAccountId ?? null
    base.toAccountId = data.toAccountId ?? null
  } else {
    // expense | income
    base.categoryId = data.categoryId ?? null
    base.accountId = data.accountId ?? null
  }
  if (type === 'expense' && data.reimbursable) {
    base.reimbursable = 1
    base.owedAmount = Math.max(0, Number(data.owedAmount) || 0)
    const note = (data.paidBackNote ?? '').trim()
    base.paidBackNote = note || null
    base.resolved = data.resolved ? 1 : 0
  }
  Object.assign(base, repaymentFields({ ...base, repaymentAccountId: data.repaymentAccountId, repaidAt: data.repaidAt }, previous))
  return base
}

export async function addTransaction(data, options = {}) {
  const budget = await readBudget()
  if (data.goalId || data.refundOfTransactionId || budget.goals.some((g) => g.modelVersion === 2)) return (await budgetAction('transaction.add', { ...normalize(data), releases: options.releases }, options)).id
  const now = Date.now()
  const row = { ...normalize(data), createdAt: now, updatedAt: now }
  validateRepayment(row, budget.accounts)
  return db.transactions.add(row)
}

export async function updateTransaction(id, patch, options = {}) {
  const budget = await readBudget()
  if (budget.goals.some((g) => g.modelVersion === 2)) return budgetAction('transaction.update', { id, fields: patch, releases: options.releases }, options)
  const existing = await db.transactions.get(id)
  if (!existing) return
  // Re-normalize the merged record so a type change clears stale fields.
  const merged = normalize({ ...existing, ...patch }, existing)
  validateRepayment(merged, budget.accounts)
  return db.transactions.update(id, { ...merged, updatedAt: Date.now() })
}

export async function deleteTransaction(id, options = {}) {
  const budget = await readBudget()
  if (budget.goals.some((g) => g.modelVersion === 2)) return budgetAction('transaction.delete', { id, releases: options.releases }, options)
  return db.transactions.delete(id)
}

/**
 * Build the descending-by-(date, id) collection bounded by an optional
 * date range and cursor. The compound `[date+id]` index makes this tie-safe
 * even when many rows share the same day timestamp, and lets the date-range
 * filter and the paging cursor share ONE indexed bound (no dupes/skips).
 *
 * @param {{date:number,id:number}|null} before cursor = the last row of the
 *        previous page. Pass null for the first page.
 * @param {number|null} dateFrom inclusive lower bound (ms)
 * @param {number|null} dateTo   inclusive upper bound (ms)
 */
function pagedCollection(before, dateFrom = null, dateTo = null) {
  // Upper bound: the cursor (exclusive) if paging, else the dateTo day
  // (inclusive via +[Infinity] on the id component).
  const upper = before ? [before.date, before.id] : [dateTo ?? Infinity, Infinity]
  const lower = [dateFrom ?? -Infinity, -Infinity]
  // Cursor bound is exclusive (strictly older); a plain dateTo bound is inclusive.
  return db.transactions.where('[date+id]').between(lower, upper, true, !before).reverse()
}

/** True when a transaction passes the given (already-normalized) filters. */
function matchesFilters(t, { types, categoryIds, accountIds, tripIds, owedOnly, query }) {
  if (types && !types.has(t.type)) return false
  if (categoryIds && !categoryIds.has(t.categoryId)) return false
  if (tripIds && !tripIds.has(t.tripId)) return false
  if (owedOnly && outstandingAmount(t) <= 0) return false
  if (accountIds) {
    // Transfers match on either side.
    const hit =
      accountIds.has(t.accountId) || accountIds.has(t.fromAccountId) || accountIds.has(t.toAccountId)
    if (!hit) return false
  }
  if (query && !(t.description || '').toLowerCase().includes(query)) return false
  return true
}

/**
 * Paged query for infinite scroll, with combinable filters. Returns up to
 * `limit` transactions newest first. Pass the previous page's last row as
 * `before` for the next (older) page — the same cursor works with any filter
 * combination because ordering always follows the `[date+id]` index.
 *
 * @param {object} [filters]
 * @param {string[]} [filters.types]        e.g. ['expense','income']
 * @param {number[]} [filters.categoryIds]
 * @param {number[]} [filters.accountIds]   transfers match either side
 * @param {number[]} [filters.tripIds]
 * @param {boolean} [filters.owedOnly]      only rows still owed back to you
 * @param {number|null} [filters.dateFrom]  inclusive ms bound
 * @param {number|null} [filters.dateTo]    inclusive ms bound
 * @param {string} [filters.query]          description substring (case-insensitive)
 */
export async function getTransactionsPage({ limit = 30, before = null, filters = null } = {}) {
  const f = filters ?? {}
  const collection = pagedCollection(before, f.dateFrom ?? null, f.dateTo ?? null)

  const norm = {
    types: f.types?.length ? new Set(f.types) : null,
    categoryIds: f.categoryIds?.length ? new Set(f.categoryIds.map(Number)) : null,
    accountIds: f.accountIds?.length ? new Set(f.accountIds.map(Number)) : null,
    tripIds: f.tripIds?.length ? new Set(f.tripIds.map(Number)) : null,
    owedOnly: Boolean(f.owedOnly),
    query: f.query?.trim() ? f.query.trim().toLowerCase() : null,
  }
  const needsPredicate =
    norm.types || norm.categoryIds || norm.accountIds || norm.tripIds || norm.owedOnly || norm.query

  const bounded = needsPredicate
    ? collection.filter((t) => matchesFilters(t, norm))
    : collection
  return bounded.limit(limit).toArray()
}

/**
 * Text-search variant kept for compatibility — delegates to the filtered
 * paged query.
 */
export async function searchTransactionsPage({ query = '', limit = 30, before = null } = {}) {
  return getTransactionsPage({ limit, before, filters: { query } })
}

/**
 * Autofill memory: recent DISTINCT transactions whose description starts with
 * `prefix` (case-insensitive), newest first. Deduped by lowercased
 * description, keeping the most recent occurrence — so picking "Aldi"
 * prefills the last time's type/category/account. The amount is intentionally
 * NOT part of the suggestion (the form leaves it empty).
 *
 * @param {string} prefix   at least 1 char; empty returns []
 * @param {number} [limit]  max suggestions to return (default 4)
 * @returns {Promise<Array<{description,type,categoryId,accountId,fromAccountId,toAccountId}>>}
 */
export async function getDescriptionSuggestions(prefix, limit = 4) {
  const p = (prefix ?? '').trim().toLowerCase()
  if (!p) return []

  // Scan the most recent window newest-first (phone-scale data); dedupe by
  // lowercased description keeping the first (most recent) hit.
  const MAX_SCAN = 500
  const recent = await db.transactions.orderBy('[date+id]').reverse().limit(MAX_SCAN).toArray()

  const seen = new Set()
  const out = []
  for (const t of recent) {
    const desc = (t.description || '').trim()
    if (!desc) continue
    const key = desc.toLowerCase()
    if (!key.startsWith(p) || seen.has(key)) continue
    seen.add(key)
    out.push({
      description: desc,
      type: t.type,
      categoryId: t.categoryId ?? null,
      accountId: t.accountId ?? null,
      fromAccountId: t.fromAccountId ?? null,
      toAccountId: t.toAccountId ?? null,
    })
    if (out.length >= limit) break
  }
  return out
}
