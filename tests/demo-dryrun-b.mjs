import { chromium } from 'playwright'
import { createClient } from '@supabase/supabase-js'
process.loadEnvFile('.env.local')
const SITE = 'https://jmheaton6.github.io/snuggly-duckling-erp/'
const SO = Number(process.argv[2])
const mgr = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } })
await mgr.auth.signInWithPassword({ email: 'manager@snugglyduckling.example', password: process.env.DEMO_PASSWORD })
const call = async (fn, args) => { const { data, error } = await mgr.rpc(fn, args); if (error) throw new Error(fn + ': ' + error.message); return data }
const log = (k, v) => console.log(`\n### ${k}\n` + (typeof v === 'string' ? v : JSON.stringify(v, null, 1)))
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM })
const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } })
await page.goto(SITE); await page.getByLabel('Email').fill('manager@snugglyduckling.example'); await page.getByLabel('Password').fill(process.env.DEMO_PASSWORD)
await page.getByRole('button', { name: 'Sign in' }).click(); await page.waitForTimeout(2500)
const go = async (r, w = 3500) => { await page.goto(SITE + '#' + r); await page.waitForTimeout(w) }

// David: Replenishment row for Sparkling Water + Settings EOQ inputs
await go('/replenishment', 4500)
const rr = page.locator('main tr', { hasText: 'Sparkling Water' }).first()
log('Replenishment row', await rr.innerText())
await rr.click(); await page.waitForTimeout(1500)
log('Replenishment drawer', await page.locator('[role=dialog]').innerText())
await page.keyboard.press('Escape')
// David: Create PO from the suggestion and send it (UI)
await go('/purchasing', 5000)
await page.getByRole('button', { name: 'Create PO' }).first().click(); await page.waitForTimeout(2000)
log('New PO modal', await page.locator('[role=dialog]').innerText())
const send = page.locator('[role=dialog]').getByRole('button', { name: /Send/ }).first()
log('send btn', await send.innerText()); await send.click(); await page.waitForTimeout(3500)
const po = (await mgr.from('purchase_orders').select('id, status, expected_date, sent_at, suppliers(name), po_lines(id, qty_ordered, unit_cost)').order('id', { ascending: false }).limit(1)).data[0]
log('PO', po)
// receive in full (the demo does it by scanning the label; same function)
await call('receive_purchase_order', { p_po_id: po.id })
log('PO after receive', (await mgr.from('purchase_orders').select('status, supplier_bills(amount, due_date)').eq('id', po.id)).data)
log('Sparkling stock', (await mgr.from('stock').select('location_id, qty').eq('item_id', 9)).data)

// Andrew: Fulfill the big order (UI)
await go('/sales-orders?open=' + SO)
await page.locator('[role=dialog]').getByRole('button', { name: 'Fulfill order' }).click(); await page.waitForTimeout(4000)
log('after fulfill', await page.locator('[role=dialog]').last().innerText())
const sale = (await mgr.from('sales').select('id, subtotal, tax, total, cogs, tender').eq('sales_order_id', SO)).data[0]
log('big sale', sale)
// Andrew: return 2 Trail Mix from that sale (broken seal → quality → Returns Hold)
const sl = (await mgr.from('sale_lines').select('id, item_id, qty, unit_price').eq('sale_id', sale.id)).data
log('sale lines', sl)
const tl = sl.find((l) => l.item_id === 30)
const ret = await call('process_return', { p_sale_id: sale.id, p_lines: [{ sale_line_id: tl.id, qty: 2, reason_code: 'SEAL' }] })
log('return', (await mgr.from('returns').select('id, kind, refund_total, cogs_reversed').eq('id', ret)).data)
log('hold stock', (await mgr.from('stock').select('location_id, qty').eq('item_id', 30)).data)

// Eric: Financials + Ripple of the big sale
await go('/financials', 5000); log('Financials', (await page.locator('main').innerText()).slice(0, 3000))
await go('/reports', 5000); log('Reports', (await page.locator('main').innerText()).slice(0, 1500))
await go(`/ripple?type=sale&id=${sale.id}`, 5000); log('Ripple', (await page.locator('main').innerText()).slice(0, 2500))
await browser.close()
