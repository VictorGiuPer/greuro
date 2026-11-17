import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CloudDatabase } from './cloudDatabase'
import { getOwedTransactions, getOwedNameSuggestions, resolveOwedTransactions, undoOwedResolution } from './owed'
import { effectiveAmount } from '../lib/txAmount'
import { accountBalances, cashFlow, incomeExpenseTotals } from './derive'
import { updateTransaction, deleteTransaction } from './transactions'
import { countAccountUsage, deleteAccount } from './accounts'
import { buildBackup, applyBackup } from './backup'

const fixture = vi.hoisted(() => ({ database: null }))
vi.mock('./db', () => ({ get db() { return fixture.database } }))
let client, original

beforeEach(async () => {
  original = [
    { id: 1, date: 1, type: 'expense', amount: 100, reimbursable: 1, owedAmount: 20, paidBackNote: 'Nadine', updatedAt: 1, extra: 'preserved' },
    { id: 2, date: 2, type: 'expense', amount: 100, reimbursable: 1, owedAmount: 30, paidBackNote: ' nadine ', updatedAt: 1 },
    { id: 3, date: 3, type: 'expense', amount: 100, reimbursable: 1, owedAmount: 40, paidBackNote: 'Work team', resolved: 1, updatedAt: 1 },
    { id: 4, date: 4, type: 'expense', amount: 100, updatedAt: 1 },
  ]
  original = original.map((tx) => ({ ...tx, accountId: 1 }))
  client = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({
      data: { data: { data: { accounts: [{ id: 1, name: 'Bank' }, { id: 2, name: 'Wallet' }], transactions: original } }, updated_at: 'revision-1' }, error: null,
    }) }) }) }),
    rpc: vi.fn(async () => ({ data: 'revision-2', error: null })),
  }
  fixture.database = new CloudDatabase(client)
  await fixture.database.initialize('user-1')
})

describe('owed persistence', () => {
  it('loads all history and suggests distinct names including resolved entries', async () => {
    expect(await getOwedTransactions()).toHaveLength(3)
    expect(await getOwedNameSuggestions('n')).toEqual([])
    expect(await getOwedNameSuggestions('NA')).toEqual(['nadine'])
    expect(await getOwedNameSuggestions('wo')).toEqual(['Work team'])
    expect(client.rpc).not.toHaveBeenCalled()
  })

  it('resolves only eligible IDs in one save and can undo them together', async () => {
    const changes = await resolveOwedTransactions([1, 2, 2, 3, 4, 99])
    expect(changes).toHaveLength(2)
    expect(client.rpc).toHaveBeenCalledTimes(1)
    expect(effectiveAmount(await fixture.database.transactions.get(1))).toBe(80)
    expect(await fixture.database.transactions.get(1)).toMatchObject({ amount: 100, owedAmount: 20, paidBackNote: 'Nadine', extra: 'preserved' })
    expect(await fixture.database.transactions.get(4)).toEqual(original[3])
    await undoOwedResolution(changes)
    expect(client.rpc).toHaveBeenCalledTimes(2)
    expect(effectiveAmount(await fixture.database.transactions.get(1))).toBe(100)
    expect((await fixture.database.transactions.get(2)).resolved).toBe(0)
    expect((await fixture.database.transactions.get(3)).resolved).toBe(1)
  })

  it('rolls back every member when the cloud save fails', async () => {
    client.rpc.mockResolvedValueOnce({ data: null, error: { message: 'Network unavailable' } })
    await expect(resolveOwedTransactions([1, 2])).rejects.toThrow('Network unavailable')
    expect(await fixture.database.transactions.toArray()).toEqual(original)
  })

  it('rolls back a failed undo and permits retry', async () => {
    const changes = await resolveOwedTransactions([1, 2])
    client.rpc.mockResolvedValueOnce({ data: null, error: { message: 'Network unavailable' } })
    await expect(undoOwedResolution(changes)).rejects.toThrow('Network unavailable')
    expect((await fixture.database.transactions.get(1)).resolved).toBe(1)
    await undoOwedResolution(changes)
    expect((await fixture.database.transactions.get(1)).resolved).toBe(0)
  })

  it('refuses the whole undo if any entry was subsequently edited', async () => {
    const changes = await resolveOwedTransactions([1, 2])
    await fixture.database.transactions.update(2, { updatedAt: changes[1].updatedAt + 1, description: 'Changed' })
    await expect(undoOwedResolution(changes)).rejects.toThrow('changed since resolving')
    expect((await fixture.database.transactions.get(1)).resolved).toBe(1)
  })
})


describe('repayment accounts and persistence', () => {
  it('resolves mixed origins into one account with no income or extra rows, then undoes', async () => {
    await fixture.database.transactions.update(1, { accountId: 2 })
    const changes = await resolveOwedTransactions([1, 2], { repaymentAccountId: 1 })
    expect(await fixture.database.transactions.count()).toBe(4)
    expect(await fixture.database.transactions.get(1)).toMatchObject({ repaymentAccountId: 1, resolved: 1 })
    const balances = await accountBalances()
    expect(balances.get(2)).toBe(-100)
    expect(balances.get(1)).toBe(-210)
    expect((await incomeExpenseTotals({ from: 0, to: Infinity })).income).toBe(0)
    const receipt = (await fixture.database.transactions.get(1)).repaidAt
    expect((await cashFlow({ accountId: 1, from: receipt, to: receipt })).inflow).toBe(50)
    await undoOwedResolution(changes)
    expect(await fixture.database.transactions.get(1)).toMatchObject({ resolved: 0, repaymentAccountId: null, repaidAt: null })
  })
  it('defaults mixed origins to their individual original accounts', async () => {
    await fixture.database.transactions.update(1, { accountId: 2 })
    await resolveOwedTransactions([1, 2])
    expect((await fixture.database.transactions.get(1)).repaymentAccountId).toBe(2)
    expect((await fixture.database.transactions.get(2)).repaymentAccountId).toBe(1)
  })
  it('preserves metadata on edits and removes it when unresolving or changing type', async () => {
    await resolveOwedTransactions([1], { repaymentAccountId: 2 })
    const before = await fixture.database.transactions.get(1)
    await updateTransaction(1, { description: 'Edited', owedAmount: 10 })
    expect(await fixture.database.transactions.get(1)).toMatchObject({ repaymentAccountId: 2, repaidAt: before.repaidAt })
    expect((await accountBalances()).get(2)).toBe(10)
    await updateTransaction(1, { resolved: 0 })
    expect(await fixture.database.transactions.get(1)).toMatchObject({ repaymentAccountId: null, repaidAt: null })
    await resolveOwedTransactions([1], { repaymentAccountId: 2 })
    await updateTransaction(1, { type: 'income' })
    expect(await fixture.database.transactions.get(1)).toMatchObject({ repaymentAccountId: null, repaidAt: null })
  })
  it('guards destination deletion and removes the credit when the expense is deleted', async () => {
    await resolveOwedTransactions([1], { repaymentAccountId: 2 })
    expect(await countAccountUsage(2)).toBe(1)
    expect(await deleteAccount(2)).toEqual({ ok: false, count: 1 })
    await deleteTransaction(1)
    expect((await accountBalances()).get(2)).toBe(0)
  })
  it('round trips metadata through backup replace and remaps the account on merge', async () => {
    await resolveOwedTransactions([1], { repaymentAccountId: 2 })
    const saved = await buildBackup()
    await applyBackup(saved, 'replace')
    expect(await fixture.database.transactions.get(1)).toMatchObject({ repaymentAccountId: 2, repaidAt: saved.data.transactions[0].repaidAt })
    // Force incoming account IDs to map to existing accounts by name.
    saved.data.accounts = saved.data.accounts.map((a) => ({ ...a, id: a.id + 10 }))
    saved.data.transactions = saved.data.transactions.map((t) => ({ ...t, accountId: t.accountId + 10, repaymentAccountId: t.repaymentAccountId == null ? null : t.repaymentAccountId + 10 }))
    await applyBackup(saved, 'merge')
    const imported = (await fixture.database.transactions.toArray()).filter((t) => t.id > 4)
    expect(imported.find((t) => t.repaidAt != null).repaymentAccountId).toBe(2)
  })
  it('rolls back an invalid destination atomically', async () => {
    await expect(resolveOwedTransactions([1, 2], { repaymentAccountId: 999 })).rejects.toThrow('account')
    expect((await fixture.database.transactions.get(1)).resolved).toBeUndefined()
  })
})
