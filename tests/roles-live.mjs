// What each staff role can read and open on the live site (read-only; the one write attempt is
// refused before anything is saved). Usage: node tests/roles-live.mjs [url]
import { chromium } from 'playwright'
import { createClient } from '@supabase/supabase-js'
process.loadEnvFile('.env.local')
const SITE = process.argv[2] ?? 'https://jmheaton6.github.io/snuggly-duckling-erp/'
const problems = []
const expect = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) problems.push(msg) }

const rows = async (sb, table) => { const { data, error } = await sb.from(table).select('*').limit(5); return error ? -1 : data.length }
for (const [role, canBooks, canBuy] of [['manager', true, true], ['cashier', false, false], ['warehouse', false, true]]) {
  const sb = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } })
  await sb.auth.signInWithPassword({ email: `${role}@snugglyduckling.example`, password: process.env.DEMO_PASSWORD })
  for (const t of ['journal_lines', 'accounts']) expect((await rows(sb, t) > 0) === canBooks, `${role} ${canBooks ? 'reads' : "can't read"} ${t}`)
  for (const t of ['supplier_bills', 'purchase_orders', 'po_lines']) expect((await rows(sb, t) > 0) === canBuy, `${role} ${canBuy ? 'reads' : "can't read"} ${t}`)
  expect(await rows(sb, 'v_on_order') > 0, `${role} still sees what's on order (Inventory)`)
  if (role === 'warehouse') {
    const { error } = await sb.rpc('post_sale', { p_location_id: 1, p_lines: [{ item_id: 6, qty: 1 }] })
    expect(!!error && /not allowed/.test(error.message), 'warehouse cannot ring a POS sale')
  }
}

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
for (const [role, blocked, open] of [['cashier', ['/financials', '/purchasing', '/suppliers', '/reports', '/production', '/mrp', '/replenishment', '/settings', '/ripple'], ['/pos', '/inventory']],
                                      ['warehouse', ['/pos', '/financials', '/reports', '/settings', '/ripple'], ['/purchasing', '/production']]]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.goto(SITE)
  await page.getByLabel('Email').fill(`${role}@snugglyduckling.example`)
  await page.getByLabel('Password').fill(process.env.DEMO_PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForTimeout(2500)
  for (const p of blocked) { await page.goto(SITE + '#' + p); await page.waitForTimeout(700); expect(new URL(page.url()).hash === '#/', `${role} typing #${p} lands on the Dashboard`) }
  for (const p of open) { await page.goto(SITE + '#' + p); await page.waitForTimeout(700); expect(new URL(page.url()).hash === '#' + p, `${role} can open #${p}`) }
  await page.goto(SITE + '#/'); await page.waitForTimeout(1500)
  const tiles = await page.locator('main').innerText()
  expect(!/Gross margin|Owed to suppliers|Inventory value/.test(tiles), `${role} Dashboard shows no money tiles`)
  await page.close()
}
await browser.close()
console.log(problems.length ? `\n${problems.length} problem(s)` : '\nall role checks passed')
if (problems.length) process.exit(1)
