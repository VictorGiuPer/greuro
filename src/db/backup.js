import { savingsPool } from '../lib/savings'
import { validateSavings } from '../lib/budgetDomain'
import { db } from './db'
import { setSetting } from './settings'

/**
 * JSON backup / restore — the complete, versioned dump of everything
 * (accounts, categories, transactions, scheduled, settings, goals).
 *
 * Restore modes:
 *   - replace: wipe all tables and load the backup verbatim, PRESERVING ids
 *     → export→import round-trips losslessly.
 *   - merge: reuse existing accounts (matched by case-insensitive name) and
 *     categories (name + kind); everything else is inserted with fresh ids
 *     and remapped references. Settings are NOT overwritten in merge mode.
 *
 * Nothing is written until applyBackup() — validateBackup() is the read-only
 * preview step. `goals` is optional so older backups still import cleanly.
 */

export const BACKUP_FORMAT = 'budget-app-backup'
export const BACKUP_VERSION = 1

const TABLES = ['accounts', 'categories', 'transactions', 'scheduled', 'settings', 'goals', 'trips']
// Tables an older backup file MUST contain; goals/trips may be absent (older export).
const REQUIRED_TABLES = ['accounts', 'categories', 'transactions', 'scheduled', 'settings']
// Additive tables introduced later — imported as [] when missing from a file.
const OPTIONAL_TABLES = ['goals', 'trips']

/** Read the whole database into a plain versioned object. */
export async function buildBackup() {
  const [accounts, categories, transactions, scheduled, settings, goals, trips] = await Promise.all(
    TABLES.map((t) => db[t].toArray()),
  )
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    data: { accounts, categories, transactions, scheduled, settings, goals, trips },
  }
}

/** Build + download as a .json file, and remember the backup time. */
export async function exportBackupFile({ recordExport = true } = {}) {
  const backup = await buildBackup()
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `budget-backup-${new Date().toISOString().slice(0, 10)}.json`
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  // Mobile browsers may begin handling the download after click() returns.
  // Keep the object URL alive briefly so the generated file remains readable.
  window.setTimeout(() => {
    URL.revokeObjectURL(url)
    a.remove()
  }, 1000)
  if (recordExport) await setSetting('lastBackupAt', Date.now())
}

/**
 * Validate a parsed backup object (read-only).
 * @returns {{ ok:true, counts:object, exportedAt:string } | { ok:false, error:string }}
 */
export function validateBackup(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'Not a JSON object.' }
  if (obj.format !== BACKUP_FORMAT) return { ok: false, error: 'Not a budget-app backup file.' }
  if (obj.version !== BACKUP_VERSION)
    return { ok: false, error: `Unsupported backup version ${obj.version}.` }
  if (!obj.data || typeof obj.data !== 'object') return { ok: false, error: 'Backup has no data.' }
  const counts = {}
  for (const t of REQUIRED_TABLES) {
    if (!Array.isArray(obj.data[t])) return { ok: false, error: `Backup is missing "${t}".` }
    counts[t] = obj.data[t].length
  }
  // goals/trips are optional (absent in older exports).
  for (const t of OPTIONAL_TABLES) {
    counts[t] = Array.isArray(obj.data[t]) ? obj.data[t].length : 0
  }
  const badTx = obj.data.transactions.find(
    (t) => typeof t.amount !== 'number' || typeof t.date !== 'number' || !t.type,
  )
  if (badTx) return { ok: false, error: 'Backup contains malformed transactions.' }
  return { ok: true, counts, exportedAt: obj.exportedAt }
}

const stripId = ({ id, ...rest }) => rest
const nameKey = (s) => String(s ?? '').trim().toLowerCase()

/**
 * Write a validated backup into the database.
 * @param mode 'replace' | 'merge'
 * @returns per-table imported counts
 */
export async function applyBackup(obj, mode, targetDb = db) {
  const valid = validateBackup(obj)
  if (!valid.ok) throw new Error(valid.error)
  const { accounts, categories, transactions, scheduled, settings } = obj.data
  const goals = Array.isArray(obj.data.goals) ? obj.data.goals : []
  const trips = Array.isArray(obj.data.trips) ? obj.data.trips : []

  const imported = { accounts: 0, categories: 0, transactions: 0, scheduled: 0, settings: 0, goals: 0, trips: 0 }

  await targetDb.transaction('rw', TABLES.map((t) => targetDb[t]), async () => {
    if (mode === 'replace') {
      await Promise.all(TABLES.map((t) => targetDb[t].clear()))
      await targetDb.accounts.bulkAdd(accounts)
      await targetDb.categories.bulkAdd(categories)
      await targetDb.transactions.bulkAdd(transactions)
      await targetDb.scheduled.bulkAdd(scheduled)
      await targetDb.settings.bulkAdd(settings)
      await targetDb.goals.bulkAdd(goals)
      await targetDb.trips.bulkAdd(trips)
      imported.accounts = accounts.length
      imported.categories = categories.length
      imported.transactions = transactions.length
      imported.scheduled = scheduled.length
      imported.settings = settings.length
      imported.goals = goals.length
      imported.trips = trips.length
      await markRestoredSavings(targetDb)
      return
    }

    // ---- merge ----
    const existingAccounts = await targetDb.accounts.toArray()
    const existingCategories = await targetDb.categories.toArray()
    const accountByName = new Map(existingAccounts.map((a) => [nameKey(a.name), a.id]))
    const categoryByKey = new Map(
      existingCategories.map((c) => [`${nameKey(c.name)}|${c.kind}`, c.id]),
    )

    const accountIdMap = new Map()
    for (const a of accounts) {
      const match = accountByName.get(nameKey(a.name))
      if (match != null) {
        accountIdMap.set(a.id, match)
      } else {
        const newId = await targetDb.accounts.add(stripId(a))
        accountByName.set(nameKey(a.name), newId)
        accountIdMap.set(a.id, newId)
        imported.accounts += 1
      }
    }

    const categoryIdMap = new Map()
    for (const c of categories) {
      const key = `${nameKey(c.name)}|${c.kind}`
      const match = categoryByKey.get(key)
      if (match != null) {
        categoryIdMap.set(c.id, match)
      } else {
        const newId = await targetDb.categories.add(stripId(c))
        categoryByKey.set(key, newId)
        categoryIdMap.set(c.id, newId)
        imported.categories += 1
      }
    }

    const goalIdMap = new Map()
    for (const goal of goals) {
      const newId = await targetDb.goals.add(stripId(goal))
      goalIdMap.set(goal.id, newId)
      imported.goals += 1
    }
    // Trips are inserted fresh; keep an old→new id map to remap tripId.
    const tripIdMap = new Map()
    for (const trip of trips) {
      const newId = await targetDb.trips.add({ ...stripId(trip), goalId: trip.goalId ? (goalIdMap.get(trip.goalId) ?? null) : null })
      tripIdMap.set(trip.id, newId)
      imported.trips += 1
    }

    const remapRefs = (row) => ({
      ...row,
      goalId: row.goalId ? (goalIdMap.get(row.goalId) ?? null) : null,
      categoryId: row.categoryId != null ? (categoryIdMap.get(row.categoryId) ?? null) : null,
      repaymentAccountId: row.repaymentAccountId != null ? (accountIdMap.get(row.repaymentAccountId) ?? null) : null,
      accountId: row.accountId != null ? (accountIdMap.get(row.accountId) ?? null) : null,
      fromAccountId:
        row.fromAccountId != null ? (accountIdMap.get(row.fromAccountId) ?? null) : null,
      toAccountId: row.toAccountId != null ? (accountIdMap.get(row.toAccountId) ?? null) : null,
      tripId: row.tripId != null ? (tripIdMap.get(row.tripId) ?? null) : null,
    })

    const transactionIdMap = new Map()
    for (const t of transactions) {
      const newId = await targetDb.transactions.add({ ...remapRefs(stripId(t)), refundOfTransactionId: null })
      transactionIdMap.set(t.id, newId)
      imported.transactions += 1
    }
    for (const t of transactions) if (t.refundOfTransactionId) await targetDb.transactions.update(transactionIdMap.get(t.id), { refundOfTransactionId: transactionIdMap.get(t.refundOfTransactionId) ?? null })
    for (const s of scheduled) {
      await targetDb.scheduled.add(remapRefs(stripId(s)))
      imported.scheduled += 1
    }
    await markRestoredSavings(targetDb)
    // Other settings intentionally untouched in merge mode.
  })

  return imported
}

async function markRestoredSavings(targetDb) {
  const data = Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await targetDb[t].toArray()])))
  validateSavings(data)
  if (savingsPool(data).shortfall > 0 && savingsPool(data).earmarked > 0) await targetDb.settings.put({ key: 'savingsResolutionRequired', value: true })
}
