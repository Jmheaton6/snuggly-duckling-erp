// Full demo dry run on the live site. Writes data: run tests/reset-demo.mjs afterwards.
import { chromium } from 'playwright'
import { createClient } from '@supabase/supabase-js'
process.loadEnvFile('.env.local')
const SITE = 'https://jmheaton6.github.io/snuggly-duckling-erp/'
const mk = () => createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } })
const mgr = mk(); await mgr.auth.signInWithPassword({ email: 'manager@snugglyduckling.example', password: process.env.DEMO_PASSWORD })
const call = async (c, fn, args) => { const { data, error } = await c.rpc(fn, args); if (error) throw new Error(fn + ': ' + error.message); return data }
const log = (k, v) => console.log(`\n### ${k}\n` + (typeof v === 'string' ? v : JSON.stringify(v, null, 1)))
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM })
const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } })
await page.goto(SITE); await page.getByLabel('Email').fill('manager@snugglyduckling.example'); await page.getByLabel('Password').fill(process.env.DEMO_PASSWORD)
await page.getByRole('button', { name: 'Sign in' }).click(); await page.waitForTimeout(2500)
const go = async (r, w = 3500) => { await page.goto(SITE + '#' + r); await page.waitForTimeout(w) }

// Andrew: quick POS sale at Main Street (2 Cola + 1 Movie Night Box, card)
const s1 = await call(mgr, 'post_sale', { p_location_id: 1, p_lines: [{ item_id: 6, qty: 2 }, { item_id: 33, qty: 1 }], p_tender: 'card' }).catch(async (e) => { log('post_sale err', e.message); return null })
if (s1) log('POS sale', (await mgr.from('sales').select('id, subtotal, tax, total, cogs').eq('id', s1)).data)

// Leah (phone, as Dr. Wright): the big order
const dw = mk(); await dw.auth.signInWithPassword({ email: 'zach.wright@example.com', password: process.env.DEMO_PASSWORD })
const so = await call(dw, 'create_sales_order', { p_customer_id: null, p_location_id: 1, p_requested_date: '2026-12-04', p_lines: [{ item_id: 30, qty: 96 }, { item_id: 33, qty: 15 }, { item_id: 6, qty: 24 }] })
log('SO', (await mgr.from('v_sales_orders').select('id, customer_name, total, backordered_lines, est_available_date').eq('id', so)).data)
log('SO lines', (await mgr.from('v_sales_order_lines').select('item_name, qty, available, backordered, short, est_available_date').eq('sales_order_id', so)).data)
await go('/sales-orders?open=' + so); log('SO drawer (before)', await page.locator('[role=dialog]').innerText())
await go('/inventory?open=30'); log('Inventory drawer trail mix', (await page.locator('[role=dialog]').innerText()).slice(0, 1200))

// Leah: MRP → Create work order for Trail Mix
await go('/mrp?open=30', 5000)
log('MRP record', await page.locator('#mrp-record table').innerText())
const row = page.locator('main tr', { hasText: 'House Trail Mix 12 oz' }).filter({ has: page.getByRole('button', { name: 'Create work order' }) }).first()
log('MRP row', await row.innerText())
await row.getByRole('button', { name: 'Create work order' }).click(); await page.waitForTimeout(3000)
const wo = (await mgr.from('production_orders').select('id, qty_planned, due_date').order('id', { ascending: false }).limit(1)).data[0]
log('WO', wo)
await go('/production?open=' + wo.id); log('WO drawer', await page.locator('[role=dialog]').innerText())
await call(mgr, 'start_production_order', { p_id: wo.id })
await call(mgr, 'complete_production_order', { p_id: wo.id, p_qty_good: 118, p_qty_scrapped: 2, p_qty_reworked: 0, p_reason_code: 'SEAL_FAIL' })
log('WO done', (await mgr.from('production_orders').select('qty_started, qty_good, qty_scrapped, material_cost, unit_cost').eq('id', wo.id)).data)

// Joe: Move from warehouse on the order
await go('/sales-orders?open=' + so)
const mv = page.getByRole('button', { name: /^Move .* from warehouse/ }).first()
log('Move button', await mv.innerText())
await mv.click(); await page.waitForTimeout(3000)
log('SO drawer after move', await page.locator('[role=dialog]').innerText())

// David: suggested POs
await go('/purchasing', 5000)
log('Purchasing top', (await page.locator('main').innerText()).slice(0, 2500))
await browser.close()
console.log('\nSO_ID=' + so + ' WO_ID=' + wo.id + ' SALE1=' + s1)
