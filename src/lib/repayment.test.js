import { describe, expect, it } from 'vitest'
import { balancesFor, accountFlow, periodAllocation, allocationHistory } from './savings'
import { repaymentFields, validateRepayment } from './repayment'
import { applyBudgetAction } from './budgetDomain'

const october = Date.UTC(2026, 9, 12, 12)
const november = Date.UTC(2026, 10, 12, 12)
const accounts = [
  { id: 1, name: 'Wallet', type: 'asset', startingBalance: 100 },
  { id: 2, name: 'Bank', type: 'asset', startingBalance: 1000 },
  { id: 3, name: 'Investments', type: 'asset', usage: 'investment', startingBalance: 0 },
  { id: 4, name: 'Other investments', type: 'asset', usage: 'investment', startingBalance: 0 },
]
const expense = { id: 1, type: 'expense', amount: 60, owedAmount: 30, reimbursable: 1, resolved: 1, accountId: 1, categoryId: 1, date: october, repaymentAccountId: 2, repaidAt: november }
const budget = (transactions = [expense]) => ({ accounts, transactions, categories: [{ id: 1, kind: 'expense' }], settings: [], goals: [], trips: [], scheduled: [] })

describe('repayment bookkeeping', () => {
  it('keeps the gross debit, credits the receiving account, and only reduces spending', () => {
    const d = budget()
    expect(balancesFor(d).get(1)).toBe(40)
    expect(balancesFor(d).get(2)).toBe(1030)
    expect(periodAllocation(d)).toEqual({ income: 0, expenses: 30, investments: 0, savings: -30 })
    expect(d.transactions).toHaveLength(1)
  })
  it('uses the receipt date for balances and flows, but the original date for spending', () => {
    const d = budget()
    expect(balancesFor(d, november - 1).get(2)).toBe(1000)
    expect(accountFlow(d, 1, { from: october, to: october })).toEqual({ inflow: 0, outflow: 60, net: -60 })
    expect(accountFlow(d, 2, { from: november, to: november })).toEqual({ inflow: 30, outflow: 0, net: 30 })
    expect(periodAllocation(d, { from: october, to: november - 1 }).expenses).toBe(30)
    expect(periodAllocation(d, { from: november, to: november }).income).toBe(0)
    expect(periodAllocation(d, { from: november, to: november }).expenses).toBe(0)
  })
  it('preserves legacy timing and same-account balances', () => {
    const legacy = { ...expense, repaymentAccountId: null, repaidAt: null }
    expect(balancesFor(budget([legacy]), october).get(1)).toBe(70)
    expect(accountFlow(budget([legacy]), 1, { from: october, to: october }).outflow).toBe(30)
    expect(repaymentFields(legacy, legacy, november)).toEqual({ repaymentAccountId: null, repaidAt: null })
    expect(balancesFor(budget([{ ...expense, repaymentAccountId: 1 }])).get(1)).toBe(70)
  })
  it('preserves edits, clears on unresolve/type change, and timestamps a new selection on save', () => {
    expect(repaymentFields({ ...expense, description: 'Edited' }, expense, november + 1)).toEqual({ repaymentAccountId: 2, repaidAt: november })
    expect(repaymentFields({ ...expense, resolved: 0 }, expense)).toEqual({ repaymentAccountId: null, repaidAt: null })
    expect(repaymentFields({ ...expense, type: 'income' }, expense)).toEqual({ repaymentAccountId: null, repaidAt: null })
    expect(repaymentFields({ ...expense, repaidAt: null }, expense, november + 1).repaidAt).toBe(november + 1)
    expect(balancesFor(budget([{ ...expense, owedAmount: 20 }])).get(2)).toBe(1020)
    expect(balancesFor(budget([])).get(2)).toBe(1000)
  })
  it('rejects orphan destinations, incomplete metadata and invalid dates', () => {
    expect(() => validateRepayment({ ...expense, repaymentAccountId: 99 }, accounts)).toThrow('account')
    expect(() => validateRepayment({ ...expense, repaidAt: null }, accounts)).toThrow('details')
    expect(() => validateRepayment({ ...expense, repaidAt: october - 1 }, accounts)).toThrow('date')
  })
  it('keeps the budget action and account deletion guard repayment-aware', () => {
    const d = budget([{ ...expense, resolved: 0, repaymentAccountId: null, repaidAt: null }])
    const result = applyBudgetAction(d, 'transaction.update', { id: 1, fields: { resolved: 1, repaymentAccountId: 2 } }, { now: november })
    expect(result.result).toMatchObject({ repaymentAccountId: 2, repaidAt: november })
    expect(() => applyBudgetAction(result.data, 'account.delete', { id: 2 })).toThrow('history')
    const removed = applyBudgetAction(result.data, 'transaction.update', { id: 1, fields: { reimbursable: 0 } })
    expect(removed.result).toMatchObject({ resolved: 0, repaymentAccountId: null, repaidAt: null })
  })
})

describe('income left', () => {
  const row = (type, amount, extra = {}) => ({ type, amount, date: november, accountId: 2, ...extra })
  const d = () => budget([
    row('income', 2900), row('expense', 2700),
    row('transfer', 500, { fromAccountId: 2, toAccountId: 3 }),
    row('transfer', 100, { fromAccountId: 2, toAccountId: 1 }),
    row('transfer', 100, { fromAccountId: 3, toAccountId: 4 }),
    row('expense', 900, { isAdjustment: 1 }),
  ])
  it('deducts expenses and investment contributions, ignoring internal transfers and adjustments', () => {
    expect(periodAllocation(d())).toEqual({ income: 2900, expenses: 2700, investments: 500, savings: -300 })
  })
  it('nets investment withdrawals and uses the same formula as monthly allocation', () => {
    const data = d()
    data.transactions.push(row('transfer', 200, { fromAccountId: 3, toAccountId: 2 }))
    expect(periodAllocation(data).savings).toBe(-100)
    expect(allocationHistory(data, november).find((r) => r.current).savings).toBe(-100)
  })
  it('honors inclusive period bounds, excluded categories, and cents', () => {
    const data = d()
    data.categories.push({ id: 9, excludeFromStats: true })
    data.transactions.push(row('income', 500, { categoryId: 9 }), row('expense', 0.1), row('expense', 0.2))
    expect(periodAllocation(data, { from: november, to: november }).savings).toBe(-300.3)
    expect(periodAllocation(data, { from: november + 1, to: november + 2 }).savings).toBe(0)
  })
})
