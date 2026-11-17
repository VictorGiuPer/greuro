// Isolated browser verification. All Supabase traffic is mocked; no real data
// or credentials are read or changed.
import { chromium } from 'playwright-core'
import { mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { periodAllocation } from '../src/lib/savings.js'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '4321', '--strictPort'], { windowsHide: true, stdio: 'pipe', env: { ...process.env, VITE_SUPABASE_URL: 'https://test.invalid', VITE_SUPABASE_PUBLISHABLE_KEY: 'test-only-key' } })
let ready = false
server.stdout.on('data', (chunk) => { if (chunk.toString().includes('Local:')) ready = true })
for (let i = 0; i < 100 && !ready; i++) await delay(100)
if (!ready) { server.kill(); throw new Error('Isolated Vite server did not start') }
await mkdir('.test-tmp/screenshots', { recursive: true })
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Europe/Brussels', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => { errors.push(e.message); console.error('Browser error:', e.message) })
  const now = Date.now()
  let revision = 1
  let failNextSave = false
  let saveAttempts = 0
  let data = {
    accounts: [
      { id: 1, name: 'Wallet', type: 'asset', usage: 'active', startingBalance: 200 },
      { id: 2, name: 'Bank', type: 'asset', usage: 'active', startingBalance: 5000 },
      { id: 3, name: 'Investments', type: 'asset', usage: 'investment', startingBalance: 1000 },
    ],
    categories: [{ id: 1, name: 'Food', kind: 'expense', color: '#a78bfa', icon: 'Utensils' }, { id: 2, name: 'Salary', kind: 'income', color: '#2ee8c6', icon: 'Briefcase' }],
    transactions: [
      { id: 1, type: 'expense', amount: 60, owedAmount: 30, reimbursable: 1, resolved: 0, paidBackNote: 'Nora', description: 'Dinner', date: now - 1000, accountId: 1, categoryId: 1 },
      { id: 2, type: 'expense', amount: 40, owedAmount: 20, reimbursable: 1, resolved: 0, paidBackNote: 'Nora', description: 'Lunch', date: now - 1000, accountId: 2, categoryId: 1 },
      { id: 3, type: 'expense', amount: 2640, description: 'Other spending', date: now - 1000, accountId: 2, categoryId: 1 },
      { id: 4, type: 'income', amount: 2900, description: 'Salary', date: now - 1000, accountId: 2, categoryId: 2 },
      { id: 5, type: 'transfer', amount: 500, description: 'Invest', date: now - 1000, fromAccountId: 2, toAccountId: 3 },
    ],
    trips: [], goals: [],
    settings: [{ key: 'onboarded', value: true }, { key: 'mainAccountId', value: 2 }, { key: 'lastBackupAt', value: now }], scheduled: [],
  }
  const user = { id: '00000000-0000-0000-0000-000000000001', email: 'test@example.invalid', aud: 'authenticated', role: 'authenticated' }
  const token = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: user.id, role: 'authenticated', exp: 4102444800 })).toString('base64url')}.test`
  await page.route('**/auth/v1/**', async (route) => {
    const payload = route.request().url().includes('/user') ? user : { access_token: token, refresh_token: 'test-only', token_type: 'bearer', expires_in: 3600, user }
    await route.fulfill({ json: payload })
  })
  await page.route('**/rest/v1/budget_backups*', (route) => route.fulfill({ json: { user_id: user.id, updated_at: `r${revision}`, data: { format: 'budget-app-backup', version: 1, data } } }))
  await page.route('**/rest/v1/rpc/save_budget_backup', async (route) => {
    saveAttempts++
    if (failNextSave) { failNextSave = false; return route.fulfill({ status: 500, json: { message: 'Test save failed' } }) }
    const input = route.request().postDataJSON()
    if (input.p_expected_updated_at !== `r${revision}`) return route.fulfill({ status: 409, json: { message: 'Stale revision' } })
    data = input.p_data.data; revision++
    await route.fulfill({ json: `r${revision}` })
  })
  await page.goto('http://127.0.0.1:4321/greuro/')
  await page.getByLabel('Email', { exact: true }).fill('test@example.invalid')
  await page.getByLabel('Password', { exact: true }).fill('test-only-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const nav = page.locator('nav')
  await nav.waitFor()
  const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Income left', exact: true }) })
  await card.getByText('-340,00', { exact: false }).waitFor()
  assert.equal(await card.locator('select, button').count(), 0)
  assert.equal(await card.locator('h2').textContent(), 'Income left')
  assert.equal(await page.getByRole('heading', { name: 'Net Earnings', exact: true }).count(), 1)
  assert.equal(await page.getByRole('heading', { name: 'Cash Flow', exact: true }).count(), 0)
  for (const period of ['Week', 'Quarter', 'Year', 'Month']) {
    await page.getByRole('button', { name: period, exact: true }).click()
    await card.getByText('-340,00', { exact: false }).waitFor()
  }
  await page.getByRole('button', { name: 'Custom', exact: true }).click()
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Europe/Brussels' })
  await page.locator('#period-from').fill(today)
  await page.locator('#period-to').fill(today)
  await card.getByText('-340,00', { exact: false }).waitFor()
  await page.getByRole('button', { name: 'Month', exact: true }).click()
  await page.screenshot({ path: '.test-tmp/screenshots/income-left-mobile.png', fullPage: true })

  await nav.getByRole('button', { name: 'Owed', exact: true }).click()
  const repayment = page.getByRole('dialog', { name: 'Repayment received', exact: true })
  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).click()
  assert.equal(await repayment.getByLabel('Received into').inputValue(), 'original')
  assert.equal(await repayment.locator('option').count(), 3)
  const beforeCancel = saveAttempts
  await repayment.getByRole('button', { name: 'Cancel', exact: true }).click()
  assert.equal(saveAttempts, beforeCancel)
  assert.equal(data.transactions[0].resolved, 0)

  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).click()
  await repayment.getByLabel('Received into').selectOption('2')
  await page.screenshot({ path: '.test-tmp/screenshots/repayment-mobile.png', fullPage: true })
  failNextSave = true
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).click()
  await repayment.getByRole('alert').waitFor()
  assert.equal(data.transactions[0].resolved, 0)
  assert.equal(await repayment.getByLabel('Received into').inputValue(), '2')
  const beforeRetry = saveAttempts
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).evaluate((button) => { button.click(); button.click() })
  await repayment.waitFor({ state: 'hidden' })
  assert.equal(saveAttempts, beforeRetry + 1)
  assert.equal(data.transactions.length, 5)
  assert.deepEqual(data.transactions.slice(0, 2).map((t) => t.repaymentAccountId), [2, 2])
  assert.equal(periodAllocation(data).savings, -290)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).waitFor()
  assert.equal(data.transactions[0].resolved, 0)

  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).click()
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).click()
  await repayment.waitFor({ state: 'hidden' })
  assert.deepEqual(data.transactions.slice(0, 2).map((t) => t.repaymentAccountId), [1, 2])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).waitFor()

  await page.locator('button[aria-controls="pending-owed-name-nora"]').click()
  await page.getByRole('button', { name: 'Resolve Dinner owed by Nora', exact: true }).click()
  assert.match(await repayment.locator('option').first().textContent(), /Wallet/)
  await repayment.getByLabel('Received into').selectOption('2')
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).click()
  await repayment.waitFor({ state: 'hidden' })
  assert.equal(data.transactions[0].repaymentAccountId, 2)
  assert.equal(data.transactions[1].resolved, 0)
  await page.getByRole('button', { name: 'Owed history', exact: true }).click()
  await page.locator('button[aria-controls="history-owed-name-nora"]').click()
  await page.getByText(/Resolved.*Bank/).waitFor()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()

  await nav.getByRole('button', { name: 'Transactions', exact: true }).click()
  const transaction = page.getByRole('dialog', { name: /edit transaction/i })
  await page.getByRole('button').filter({ hasText: 'Dinner' }).click()
  await transaction.getByRole('button', { name: 'Resolved', exact: true }).click()
  await repayment.getByRole('button', { name: 'Cancel', exact: true }).click()
  assert.equal(await transaction.getByRole('button', { name: 'Resolved', exact: true }).getAttribute('aria-pressed'), 'false')
  await transaction.getByRole('button', { name: 'Resolved', exact: true }).click()
  await repayment.getByLabel('Received into').selectOption('2')
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).click()
  assert.equal(data.transactions[0].resolved, 0)
  failNextSave = true
  await transaction.getByRole('button', { name: 'Save Changes', exact: true }).click()
  await transaction.getByText('Test save failed', { exact: true }).waitFor()
  assert.equal(data.transactions[0].resolved, 0)
  assert.equal(await transaction.getByRole('button', { name: 'Resolved', exact: true }).getAttribute('aria-pressed'), 'true')
  await transaction.getByText('Received into Bank', { exact: false }).waitFor()
  const beforeFormRetry = saveAttempts
  await transaction.getByRole('button', { name: 'Save Changes', exact: true }).evaluate((button) => { button.click(); button.click() })
  await transaction.waitFor({ state: 'hidden' })
  assert.equal(saveAttempts, beforeFormRetry + 1)
  assert.equal(data.transactions[0].resolved, 1)
  assert.equal(data.transactions[0].repaymentAccountId, 2)
  const repaidAt = data.transactions[0].repaidAt
  assert.ok(repaidAt >= now)
  await page.getByRole('button').filter({ hasText: 'Dinner' }).click()
  await transaction.getByText('Received into Bank', { exact: false }).waitFor()
  await transaction.getByPlaceholder('Merchant or name').fill('Dinner edited')
  await transaction.getByRole('button', { name: 'Save Changes', exact: true }).click()
  await transaction.waitFor({ state: 'hidden' })
  assert.equal(data.transactions[0].repaidAt, repaidAt)
  assert.equal(data.transactions[0].repaymentAccountId, 2)

  // New expenses use the same picker and wait for the normal Add action.
  await page.getByRole('button', { name: 'Add transaction', exact: true }).click()
  const newTransaction = page.getByRole('dialog', { name: /new transaction/i })
  await newTransaction.getByRole('textbox', { name: 'Amount (supports calculations)', exact: true }).fill('20')
  await newTransaction.getByPlaceholder('Merchant or name').fill('New split expense')
  await newTransaction.getByRole('button', { name: /Optional/ }).click()
  await newTransaction.getByRole('switch').click()
  await newTransaction.locator('#tx-owed-amount').fill('10')
  await newTransaction.getByRole('button', { name: 'Resolved', exact: true }).click()
  await repayment.getByRole('button', { name: 'Confirm repayment', exact: true }).click()
  // Choosing the original account also works before selecting the payment account.
  await newTransaction.locator('select').nth(0).selectOption('1')
  await newTransaction.locator('select').nth(1).selectOption('1')
  assert.equal(data.transactions.length, 5)
  await newTransaction.getByRole('button', { name: 'Add Transaction', exact: true }).click()
  await newTransaction.waitFor({ state: 'hidden' })
  assert.equal(data.transactions.length, 6)
  assert.equal(data.transactions[5].repaymentAccountId, 1)

  await nav.getByRole('button', { name: 'Overview', exact: true }).click()
  await card.waitFor()
  assert.equal(await page.locator('body').evaluate((el) => el.scrollWidth <= innerWidth), true)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.screenshot({ path: '.test-tmp/screenshots/income-left-desktop.png', fullPage: true })
  await nav.getByRole('button', { name: 'Owed', exact: true }).click()
  await page.getByRole('button', { name: 'Resolve all owed by Nora', exact: true }).click()
  await page.screenshot({ path: '.test-tmp/screenshots/repayment-desktop.png', fullPage: true })
  assert.equal(await repayment.evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  assert.deepEqual(errors, [])
  console.log('Repayment flows and Income left verified on mobile and desktop; all Supabase calls mocked.')
} finally {
  await browser.close()
  server.kill()
}
