import { budgetAction, readBudget } from './budgetActions'
import { db } from './db'
import { accountBalances } from './derive'
import { addTransaction } from './transactions'
import { todayNoon } from '../lib/dates'

/** Account reads + writes, with a referential-integrity guard on delete. */

/**
 * How an account is used:
 *   - 'active'     everyday money; offered for expense/income and transfers,
 *                  excluded from the investment growth forecast.
 *   - 'investment' return-bearing; offered only for transfers (you move money
 *                  into it), and it's what the growth forecast projects.
 * Legacy rows without the field are treated as 'active'.
 */
export function accountUsage(account) {
  return account?.usage === 'investment' ? 'investment' : 'active'
}

export function getAccounts() {
  return db.accounts.orderBy('name').toArray()
}

/**
 * Count transactions that reference an account in ANY position
 * (accountId for expense/income, fromAccountId/toAccountId for transfers).
 */
export async function countAccountUsage(id) {
  const references = (t) => t.accountId === id || t.fromAccountId === id || t.toAccountId === id || t.repaymentAccountId === id
  const [transactions, scheduled] = await Promise.all([db.transactions.filter(references).count(), db.scheduled.filter(references).count()])
  return transactions + scheduled
}

export async function addAccount(data) {
  const now = Date.now()
  return db.accounts.add({
    name: (data.name ?? '').trim(),
    type: data.type === 'liability' ? 'liability' : 'asset',
    usage: data.usage === 'investment' ? 'investment' : 'active',
    startingBalance: Number(data.startingBalance) || 0,
    expectedAnnualReturn: Number(data.expectedAnnualReturn) || 0,
    createdAt: now,
    updatedAt: now,
  })
}

export async function updateAccount(id, patch) {
  const clean = { updatedAt: Date.now() }
  if (patch.name != null) clean.name = String(patch.name).trim()
  if (patch.type != null) clean.type = patch.type === 'liability' ? 'liability' : 'asset'
  if (patch.usage != null) clean.usage = patch.usage === 'investment' ? 'investment' : 'active'
  if (patch.startingBalance != null) clean.startingBalance = Number(patch.startingBalance) || 0
  if (patch.expectedAnnualReturn != null)
    clean.expectedAnnualReturn = Number(patch.expectedAnnualReturn) || 0
  if ((await readBudget()).goals.some((g) => g.modelVersion === 2)) {
    const { updatedAt, ...fields } = clean
    return budgetAction('account.update', { id, fields })
  }
  return db.accounts.update(id, clean)
}

/** Description used for the entries created by setAccountBalance(). */
export const BALANCE_ADJUSTMENT_LABEL = 'Balance adjustment'

/**
 * Correct an account's CURRENT balance. Rather than rewriting history, this
 * books the difference as a visible "Balance adjustment" transaction flagged
 * `isAdjustment` — it moves the balance and net worth, but is excluded from
 * every income / expense / cash-flow statistic (see derive.js), so a quarterly
 * correction never looks like a spending spike.
 *
 * @returns {Promise<{ changed: boolean, delta?: number, id?: number }>}
 */
export async function setAccountBalance(accountId, newBalance) {
  const target = Number(newBalance)
  if (!Number.isFinite(target)) return { changed: false }

  const balances = await accountBalances()
  const current = balances.get(accountId) ?? 0
  const delta = target - current
  // Ignore sub-cent drift so a no-op save never litters the ledger.
  if (Math.abs(delta) < 0.005) return { changed: false }

  const id = await addTransaction({
    type: delta > 0 ? 'income' : 'expense',
    amount: Math.abs(delta),
    date: todayNoon(),
    description: BALANCE_ADJUSTMENT_LABEL,
    categoryId: null,
    accountId,
    isAdjustment: 1,
  })
  return { changed: true, delta, id }
}

/**
 * Delete an account only if no transaction references it. Never orphans data.
 * @returns {{ ok: true } | { ok: false, count: number }}
 */
export async function deleteAccount(id) {
  const count = await countAccountUsage(id)
  if (count > 0) return { ok: false, count }
  if ((await readBudget()).goals.some((g) => g.modelVersion === 2)) await budgetAction('account.delete', { id })
  else await db.accounts.delete(id)
  return { ok: true }
}
