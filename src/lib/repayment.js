// Repayments belong to the expense, but their cash movement is independent
// of its net spending value. Legacy resolutions keep their original timing.
export function hasRepayment(tx) {
  return tx.type === 'expense' && Boolean(tx.reimbursable) && Boolean(tx.resolved)
}

export function cashMovements(tx) {
  const amount = Number(tx.amount) || 0
  if (tx.type === 'transfer') return [
    { accountId: tx.fromAccountId, amount: -amount, date: tx.date },
    { accountId: tx.toAccountId, amount, date: tx.date },
  ]
  if (tx.type === 'income') return [{ accountId: tx.accountId, amount, date: tx.date }]
  if (hasRepayment(tx) && tx.repaymentAccountId == null && tx.repaidAt == null) {
    return [{ accountId: tx.accountId, amount: -Math.max(0, amount - Math.max(0, Number(tx.owedAmount) || 0)), date: tx.date }]
  }
  const movements = [{ accountId: tx.accountId, amount: -amount, date: tx.date }]
  if (hasRepayment(tx)) movements.push({
    accountId: tx.repaymentAccountId ?? tx.accountId,
    amount: Math.min(amount, Math.max(0, Number(tx.owedAmount) || 0)),
    date: tx.repaidAt ?? tx.date,
  })
  return movements
}

// Shared by normal CRUD and budget actions. Unspecified metadata on legacy
// resolved rows stays absent; only a new resolution receives a timestamp.
export function repaymentFields(tx, previous = null, now = Date.now()) {
  if (!hasRepayment(tx)) return { repaymentAccountId: null, repaidAt: null }
  const tracked = !previous || !hasRepayment(previous) || tx.repaymentAccountId != null || tx.repaidAt != null
  return {
    repaymentAccountId: tx.repaymentAccountId ?? (tracked ? tx.accountId : null),
    repaidAt: tx.repaidAt ?? (tracked ? now : null),
  }
}

export function validateRepayment(tx, accounts) {
  const hasAccount = tx.repaymentAccountId != null
  const hasDate = tx.repaidAt != null
  if (!hasAccount && !hasDate) return
  if (!hasRepayment(tx) || hasAccount !== hasDate) throw new Error('Repayment details require a resolved reimbursable expense, an account and a date.')
  if (!Number.isSafeInteger(tx.repaymentAccountId) || tx.repaymentAccountId <= 0 || !accounts.some((a) => a.id === tx.repaymentAccountId)) throw new Error('Repayment account does not exist.')
  if (!Number.isFinite(tx.date) || !Number.isInteger(tx.repaidAt) || tx.repaidAt < tx.date || tx.repaidAt > 8640000000000000) throw new Error('Repayment date must be on or after the expense date.')
}
