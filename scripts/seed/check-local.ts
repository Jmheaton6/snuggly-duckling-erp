// Loads the full simulated history into a local PGlite database and checks it:
// every call succeeds, the books balance, stock matches the ledger and the
// simulation's own count, and demand is varied enough for EOQ/ROP to mean something.
import { openLocalDb } from '../lib/pglite-db.ts'
import { simulate } from './simulate.ts'

const end = process.argv[2] ?? new Date(Date.now() - 864e5).toISOString().slice(0, 10)
const t0 = Date.now()
const sim = simulate({ end })
console.log(`simulated ${sim.start} → ${sim.end}: ${sim.sql.length} statements in ${Date.now() - t0} ms`)
console.log(sim.stats)

const db = await openLocalDb('supabase/migrations')
const t1 = Date.now()
const CHUNK = 400
for (let i = 0; i < sim.sql.length; i += CHUNK) {
  const chunk = sim.sql.slice(i, i + CHUNK)
  try {
    await db.exec('begin;' + chunk.join(';\n') + ';commit;')
  } catch {
    await db.exec('rollback')
    for (const [j, s] of chunk.entries()) {
      try { await db.exec(s) } catch (e) { console.error(`FAILED at statement ${i + j}:\n${s.slice(0, 600)}\n→ ${(e as Error).message}`); process.exit(1) }
    }
  }
}
console.log(`loaded in ${((Date.now() - t1) / 1000).toFixed(1)} s`)

const q = async (s: string) => (await db.query<Record<string, unknown>>(s)).rows
const one = async (s: string) => (await q(s))[0]
const fails: string[] = []
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg) }

const jb = await one(`select sum(debit) - sum(credit) as diff from journal_lines`)
check(Number(jb.diff) === 0, `journal balances overall (diff ${jb.diff})`)
const unbalanced = await one(`select count(*) n from (select ref_type, ref_id from journal_lines group by 1,2 having sum(debit) <> sum(credit)) x`)
check(Number(unbalanced.n) === 0, `every document's journal entry balances (${unbalanced.n} unbalanced)`)
const ledger = await one(`select count(*) n from (select item_id, location_id, sum(qty) q from inventory_txns group by 1,2) l
  full join stock s using (item_id, location_id) where coalesce(l.q,0) <> coalesce(s.qty,0)`)
check(Number(ledger.n) === 0, `stock table equals the sum of the ledger (${ledger.n} mismatches)`)
const neg = await one(`select count(*) n from stock where qty < 0`)
check(Number(neg.n) === 0, `no negative on-hand`)
const dbStock = new Map((await q(`select item_id || ':' || location_id k, qty::float q from stock where qty <> 0`)).map((r) => [r.k as string, r.q as number]))
const simMismatch = sim.finalStock.filter((s) => Math.abs((dbStock.get(s.key) ?? 0) - s.qty) > 1e-6)
check(simMismatch.length === 0 && dbStock.size === sim.finalStock.length, `simulation's stock matches the database (${simMismatch.length} mismatches)`)
const inv = await one(`select (select coalesce(sum(debit - credit),0) from journal_lines where account = '1200') gl,
  (select sum(s.qty * i.avg_cost) from stock s join items i on i.id = s.item_id) perpetual`)
check(Math.abs(Number(inv.gl) - Number(inv.perpetual)) < 25, `GL inventory ${Number(inv.gl).toFixed(2)} ≈ on-hand × avg cost ${Number(inv.perpetual).toFixed(2)}`)

console.log('\n— monthly P&L —')
console.table(await q(`select to_char(date_trunc('month', ts at time zone 'America/Denver'), 'YYYY-MM') m,
  round(sum(case when a.type in ('revenue','contra_revenue') then credit - debit else 0 end)) net_sales,
  round(sum(case when a.type = 'cogs' then debit - credit else 0 end)) cogs,
  round(sum(case when a.type = 'expense' then debit - credit else 0 end)) opex,
  round(sum(case when a.type in ('revenue','contra_revenue') then credit - debit when a.type in ('cogs','expense') then credit - debit else 0 end)) net_income
  from journal_lines j join accounts a on a.code = j.account group by 1 order by 1`))

console.log('— supplier behavior (what the scorecard must rediscover) —')
console.table(await q(`select s.name, count(distinct p.id) pos,
  round(100.0 * avg(case when local_date(r.ts) <= p.expected_date then 1 else 0 end)) on_time_pct,
  round(avg(local_date(r.ts) - local_date(p.sent_at)), 1) actual_lead, max(s.lead_time_days) quoted,
  round(100.0 * sum(l.qty_received) / sum(l.qty_ordered)) fill_pct
  from purchase_orders p join suppliers s on s.id = p.supplier_id
  join po_receipts r on r.po_id = p.id and r.id = (select min(id) from po_receipts where po_id = p.id)
  join po_lines l on l.po_id = p.id group by s.name order by 1`))

console.log('— demand variety (daily units, last 180 days) —')
console.table(await q(`with d as (select i.name, local_date(t.ts) as dt, -sum(t.qty) u from inventory_txns t join items i on i.id = t.item_id
    where t.txn_type in ('sale','sale_kit','prod_issue') and t.ts > (select max(ts) from sales) - interval '180 days' group by 1,2)
  select name, round(avg(u),2) avg_daily, round(stddev(u),2) sd_daily, count(*) days from d group by 1 order by 2 desc limit 12`))

console.log(await q(`select status, count(*) from purchase_orders group by 1 order by 1`))
console.log(await q(`select status, count(*) from sales_orders group by 1 order by 1`))
console.log(await q(`select status, count(*) from production_orders group by 1 order by 1`))
console.log(await q(`select count(*) bills_open, sum(amount) owed, min(due_date) earliest_due from supplier_bills where paid_at is null`))

// The read models the screens use.
const ov = await one(`select count(*) n, sum(inventory_value) v, sum(on_order) oo, sum(committed) c from v_item_overview`)
check(Number(ov.n) === 35 && Math.abs(Number(ov.v) - Number(inv.perpetual)) < 1, `v_item_overview: ${ov.n} items, value ${ov.v}, on order ${ov.oo}, committed ${ov.c}`)
const av = await one(`select count(*) n, sum(available) a, min(eta) eta from item_availability()`)
check(Number(av.n) === 21 * 3, `item_availability: ${av.n} rows, ${av.a} units sellable`)
const ds = await one(`select count(*) n, sum(net_sales) s from v_daily_sales`)
check(Number(ds.n) > 400, `v_daily_sales: ${ds.n} store-days, $${ds.s}`)
const ct = await one(`select count(*) n from v_customer_totals`)
check(Number(ct.n) >= 10, `v_customer_totals: ${ct.n} customers with purchases`)

const sol = await one(`select count(*) filter (where status = 'placed') open_lines, sum(backordered) bo, min(est_available_date) eta from v_sales_order_lines`)
check(Number(sol.open_lines) > 0, `v_sales_order_lines: ${sol.open_lines} open lines, ${sol.bo} units backordered, earliest ETA ${sol.eta}`)
const t0v = Date.now(); const so2 = await one(`select count(*) n, sum(backordered_lines) b from v_sales_orders`)
check(Number(so2.n) > 100, `v_sales_orders: ${so2.n} orders, ${so2.b} backordered lines (${Date.now() - t0v} ms)`)
console.log(await q(`select * from v_backorders`))

// Phase 3: supplier scorecard and reorder rules.
console.table(await q(`select name, pos_received, on_time_rate, avg_actual_lead, quoted_lead, fill_rate, owed, overdue, next_due, rating from v_supplier_scorecard order by supplier_id`))
const ratings = (await q(`select rating, count(*) n from v_supplier_scorecard group by 1`)).map((r) => r.rating)
check(ratings.includes('Keep') && ratings.includes('Watch') && ratings.includes('Replace'), `scorecard spreads across ${ratings.join(' / ')}`)
const t0r = Date.now(); const rep = await q(`select * from v_replenishment order by sku`)
console.table(rep.slice(0, 8).map((r) => ({ sku: r.sku, d: r.avg_daily, sd: r.sd_daily, L: r.lead_days, rop: r.rop, eoq: r.eoq, pos: r.position, below: r.below_rop, by: r.order_by })))
const cola = rep.find((r) => r.sku === 'SD-1101')!
const S = 35, Hp = 0.25, Z = 1.65
const eoqHand = Math.ceil(Math.sqrt(2 * Number(cola.avg_daily) * 365 * S / (Hp * Number(cola.avg_cost))))
const ropHand = Number(cola.avg_daily) * Number(cola.lead_days) + Z * Number(cola.sd_daily) * Math.sqrt(Number(cola.lead_days))
check(rep.length === 32 && Math.abs(Number(cola.eoq) - eoqHand) <= 1 && Math.abs(Number(cola.rop) - ropHand) < 0.2,
  `v_replenishment: ${rep.length} items in ${Date.now() - t0r} ms; Cola EOQ ${cola.eoq} (hand ${eoqHand}), ROP ${cola.rop} (hand ${ropHand.toFixed(1)})`)

// Phase 5: P&L activity, balances and top sellers agree with each other.
const pl = await one(`select sum(debit) d, sum(credit) c,
  sum(case when type in ('revenue','contra_revenue') then credit - debit else 0 end) net_sales,
  sum(case when type = 'cogs' then debit - credit else 0 end) cost_of_sales,
  sum(case when type = 'expense' then debit - credit else 0 end) opex
  from account_activity(date '${sim.start}', date '${sim.end}')`)
check(Math.abs(Number(pl.d) - Number(pl.c)) < 0.01, `account_activity balances: debits ${pl.d} = credits ${pl.c}; net sales ${pl.net_sales}, cost of sales ${pl.cost_of_sales}, opex ${pl.opex}`)
const last30 = `date '${sim.end}' - 29, date '${sim.end}'`
const ti = await one(`select sum(net_sales) s from top_items(${last30})`)
const dsum = await one(`select sum(net_sales) s from v_daily_sales where day between date '${sim.end}' - 29 and date '${sim.end}'`)
check(Math.abs(Number(ti.s) - Number(dsum.s)) < 0.05, `top_items net sales ${ti.s} = daily sales ${dsum.s} (last 30 days)`)
const invBal = await one(`select account_balance('1200', date '${sim.end}') b`)
check(Math.abs(Number(invBal.b) - Number(inv.gl)) < 0.01, `account_balance('1200') ${invBal.b} = GL inventory ${inv.gl}`)

// Ripple: the ledger's recorded on-hand-after matches the running total and today's stock.
const qa = await one(`select count(*) filter (where t.qty_after is distinct from r.run) bad, count(*) n
  from inventory_txns t join (select id, sum(qty) over (partition by item_id, location_id order by id) run from inventory_txns) r on r.id = t.id`)
const last = await one(`select count(*) bad from stock s
  where s.qty <> (select qty_after from inventory_txns t where t.item_id = s.item_id and t.location_id = s.location_id order by id desc limit 1)`)
check(Number(qa.bad) === 0 && Number(last.bad) === 0, `ledger qty_after: ${qa.n} rows match the running total; latest row = stock everywhere`)
const act = await q(`select * from recent_activity(400, 20)`)
const rs = act.find((a) => a.ref_type === 'sale')!
const rp = (await one(`select ripple('sale', ${rs.ref_id}, '${(rs.ts as Date).toISOString()}') r`)).r as { ledger: { qty: string }[]; journal: { debit: string; credit: string }[] }
const dr = rp.journal.reduce((t, j) => t + Number(j.debit), 0), crd = rp.journal.reduce((t, j) => t + Number(j.credit), 0)
check(act.length === 20 && rp.ledger.length > 0 && Math.abs(dr - crd) < 0.005, `recent_activity + ripple: sale #${rs.ref_id} → ${rp.ledger.length} ledger rows, journal ${dr.toFixed(2)} = ${crd.toFixed(2)}`)
const anySale = await one(`select max(id) as id from sales`), anyPo = await one(`select po_id from po_receipts group by po_id having count(*) > 0 limit 1`)
const foundSale = await q(`select * from find_activity('sale', ${anySale.id})`)
const foundPo = await q(`select ref_type from find_activity('purchase_order', ${anyPo.po_id})`)
check(foundSale.length === 1 && foundPo.some((r) => r.ref_type === 'purchase_order') && foundPo.some((r) => r.ref_type === 'po_receipt'), `find_activity: S-${anySale.id} found; PO-${anyPo.po_id} found with its receipts`)

// Role enforcement inside the business functions (as the API would call them).
await db.exec(`insert into auth.users values ('00000000-0000-0000-0000-00000000000c', 'c@x'), ('00000000-0000-0000-0000-00000000000e', 'e@x'), ('00000000-0000-0000-0000-00000000000a', 'w@x');
  insert into profiles (id, full_name, role) values ('00000000-0000-0000-0000-00000000000c', 'Cashier', 'cashier'), ('00000000-0000-0000-0000-00000000000a', 'Warehouse', 'warehouse');
  insert into profiles (id, full_name, role, customer_id) values ('00000000-0000-0000-0000-00000000000e', 'Emma', 'customer', 7)`)
const as = async (sub: string, sql: string) => {
  await db.exec(`select set_config('request.jwt.claim.role', 'authenticated', false), set_config('request.jwt.claim.sub', '${sub}', false)`)
  try { await db.exec(sql); return 'allowed' } catch (e) { return (e as Error).message } finally {
    await db.exec(`select set_config('request.jwt.claim.role', '', false), set_config('request.jwt.claim.sub', '', false)`)
  }
}
const CASHIER = '00000000-0000-0000-0000-00000000000c', EMMA = '00000000-0000-0000-0000-00000000000e', WAREHOUSE = '00000000-0000-0000-0000-00000000000a'
check((await as(CASHIER, `select post_sale(1, '[{"item_id":6,"qty":1}]')`)) === 'allowed', 'cashier can ring a sale')
check((await as(WAREHOUSE, `select post_sale(1, '[{"item_id":6,"qty":1}]')`)).includes('not allowed'), 'warehouse cannot ring a POS sale (only hand over pickup orders)')
check((await as(CASHIER, `select post_sale(1, '[{"item_id":6,"qty":1,"discount":10}]')`)).includes("can't be more than the line"), 'a line discount bigger than the line is refused')
check((await as(CASHIER, `select create_purchase_order(3, 3, '[{"item_id":6,"qty":24}]')`)).includes('not allowed'), 'cashier cannot create purchase orders')
check((await as(EMMA, `select post_sale(1, '[{"item_id":6,"qty":1}]')`)).includes('not allowed'), 'customer cannot ring sales')
const wrong = await one(`select i.id, i.supplier_id from items i where i.supplier_id is not null and i.supplier_id <> (select min(supplier_id) from items where supplier_id is not null) limit 1`)
const other = await one(`select min(supplier_id) as id from items where supplier_id is not null`)
let poErr = 'allowed'
try { await db.exec(`select create_purchase_order(${other.id}, 3, '[{"item_id":${wrong.id},"qty":5}]', false)`) } catch (e) { poErr = (e as Error).message }
check(poErr.includes('is not supplied by'), `a PO refuses an item its supplier does not supply (${poErr})`)
check((await as(EMMA, `select create_sales_order(1, 1, current_date + 1, '[{"item_id":6,"qty":2}]')`)) === 'allowed', 'customer can place a pickup order')
const emmaOrder = await one(`select customer_id, source from sales_orders order by id desc limit 1`)
check(Number(emmaOrder.customer_id) === 7 && emmaOrder.source === 'portal', 'portal order is forced onto the customer\'s own account')
check((await as(EMMA, `select create_sales_order(1, 3, current_date + 1, '[{"item_id":6,"qty":300}]')`)).includes('business orders only'), 'an individual cannot pick up at the warehouse')
check((await as(CASHIER, `select create_sales_order(1, 3, current_date + 1, '[{"item_id":6,"qty":10}]')`)).includes('at least $250'), 'a small business order cannot pick up at the warehouse')
check((await as(CASHIER, `select create_sales_order(1, 3, current_date + 1, '[{"item_id":6,"qty":200}]')`)) === 'allowed', 'a business order of $258 can pick up at the warehouse')
check((await as(EMMA, `select adjust_stock(6, 1, 'COUNT', p_new_qty => 0)`)).includes('not allowed'), 'customer cannot adjust stock')
check((await as(EMMA, `select reset_demo('x')`)).includes('not allowed'), 'customer cannot reset the demo')

// Production times: staff enter when work actually started and finished (last 7 days, never future).
await db.exec(`insert into auth.users values ('00000000-0000-0000-0000-00000000000f', 'w@x');
  insert into profiles (id, full_name, role) values ('00000000-0000-0000-0000-00000000000f', 'Warehouse', 'warehouse')`)
const WH = '00000000-0000-0000-0000-00000000000f'
const popcorn = await one(`select id from items where sku = 'SD-3002'`)
check((await as(WH, `select create_production_order(${popcorn.id}, 24, 1, current_date + 1)`)).includes('made at the Warehouse & Kitchen'), 'a work order at a store is refused (work orders are made at the warehouse)')
await as(WH, `select create_production_order(${popcorn.id}, 24, 3, current_date + 1)`)
const wo = await one(`select max(id) id from production_orders`)
check((await as(WH, `select start_production_order(${wo.id}, 24, now() + interval '2 hours')`)).includes('future'), 'production start time cannot be in the future')
check((await as(WH, `select start_production_order(${wo.id}, 24, now() - interval '3 hours')`)) === 'allowed', 'warehouse starts a work order 3 hours ago')
check((await as(WH, `select complete_production_order(${wo.id}, 23, 1, 0, 'BURNT', now() - interval '4 hours')`)).includes('after the start'), 'finish before start is refused')
check((await as(WH, `select complete_production_order(${wo.id}, 23, 1, 2, 'BURNT', now() - interval '1 hour')`)) === 'allowed', 'warehouse completes it 1 hour ago')
const done = await one(`select round(extract(epoch from finished_at - started_at) / 60) mins, qty_good, unit_cost, material_cost from production_orders where id = ${wo.id}`)
check(Number(done.mins) === 120 && Number(done.qty_good) === 23, `work order recorded ${done.mins} min, ${done.qty_good} good at $${done.unit_cost}/unit (material $${done.material_cost})`)

// Reset round-trip: snapshot, change things, reset, and confirm we're back.
const fingerprint = async () => one(`select (select count(*) from sales) sales, (select sum(qty) from stock) stock,
  (select sum(debit) from journal_lines) debits, (select sum(avg_cost) from items) costs, (select value from settings where key = 'ordering_cost') s`)
await db.exec(`select snapshot_seed('${sim.end}')`)
const before = await fingerprint()
await db.exec(`select post_sale(1, '[{"item_id":1,"qty":1}]'); update settings set value = 99 where key = 'ordering_cost'`)
const changed = await fingerprint()
const r = await one(`select reset_demo()`)
const after = await fingerprint()
check(JSON.stringify(before) !== JSON.stringify(changed) && JSON.stringify(before) === JSON.stringify(after),
  `reset_demo restores the snapshot (${JSON.stringify(r.reset_demo)})`)
await db.exec(`select post_sale(1, '[{"item_id":1,"qty":1}]')`)
const nextId = await one(`select max(id) id from sales`)
check(Number(nextId.id) === Number(before.sales) + 1, `ids continue after reset (next sale #${nextId.id})`)
// Returns: one receipt line split into rows with different reasons; together they can't exceed what's left.
const sl = await one(`select l.id, l.sale_id, l.qty - l.returned_qty as left from sale_lines l where l.qty - l.returned_qty >= 3 order by l.id desc limit 1`)
const leftBefore = Number(sl.left)
await q(`select process_return(${sl.sale_id}, '[{"sale_line_id":${sl.id},"qty":1,"reason_code":"CHANGED_MIND"},{"sale_line_id":${sl.id},"qty":1,"reason_code":"STALE"}]')`)
const leftNow = await one(`select qty - returned_qty as left from sale_lines where id = ${sl.id}`)
let overErr = ''
try { await q(`select process_return(${sl.sale_id}, '[{"sale_line_id":${sl.id},"qty":${Number(leftNow.left)},"reason_code":"CHANGED_MIND"},{"sale_line_id":${sl.id},"qty":1,"reason_code":"STALE"}]')`) } catch (e) { overErr = String(e) }
check(Number(leftNow.left) === leftBefore - 2 && overErr.includes('can still be returned'), `split return: 2 rows on one line (left ${leftBefore} → ${leftNow.left}); over-return across rows refused`)

// Rest of a register sale: buy what's here; the rest is sent from the warehouse now (pickup order + transfer), or the
// customer is sent to another store (noted on the sale). Both are linked to the sale for the Ripple view.
const rs1 = await one(`select post_sale(1, '[{"item_id":6,"qty":1}]', 0, 7) id`)
const so1 = await one(`select rest_of_sale(${rs1.id}, 6, 8, 'warehouse', 3, current_date + 1) id`)
await one(`select rest_of_sale(${rs1.id}, 6, 5, 'other_store', 2) id`)
const linked = await one(`select o.rest_of_sale_id, s.note, (select count(*) from transfers t where t.note like 'For SO-' || lpad(o.id::text, 5, '0') || '%') tr
  from sales_orders o join sales s on s.id = o.rest_of_sale_id where o.id = ${so1.id}`)
check(Number(linked.rest_of_sale_id) === Number(rs1.id) && Number(linked.tr) === 1 && String(linked.note).includes('shipped from') && String(linked.note).includes('customer sent there'),
  `rest_of_sale: SO-${so1.id} linked to sale #${rs1.id} with its warehouse transfer; sale note "${linked.note}"`)
// None here at all: no sale, just the pickup order (customer and store passed in) and the warehouse transfer.
const soNone = await one(`select rest_of_sale(null, 6, 4, 'warehouse', 3, current_date + 1, 7, 1) id`)
const noneRow = await one(`select o.customer_id, o.location_id, o.rest_of_sale_id, o.note, (select count(*) from transfers t where t.note like 'For SO-' || lpad(o.id::text, 5, '0') || '%') tr
  from sales_orders o where o.id = ${soNone.id}`)
check(Number(noneRow.customer_id) === 7 && Number(noneRow.location_id) === 1 && noneRow.rest_of_sale_id == null && Number(noneRow.tr) === 1,
  `rest_of_sale with none here: SO-${soNone.id} for customer 7 at store 1, no sale, 1 transfer ("${noneRow.note}")`)

// Return window (Settings, 30 days): past it a cashier is refused; a manager needs a reason, saved on the return.
const MANAGER = '00000000-0000-0000-0000-00000000000d'
await db.exec(`insert into auth.users values ('${MANAGER}', 'm@x'); insert into profiles (id, full_name, role) values ('${MANAGER}', 'Manager', 'manager')`)
const lineAt = (where: string) => one(`select l.id, l.sale_id from sale_lines l join sales s on s.id = l.sale_id
  where l.qty - l.returned_qty >= 1 and ${where} order by s.ts desc limit 1`)
const oldLine = await lineAt(`local_date(s.ts) < local_date(now()) - setting('return_window_days')::int`)
const newLine = await lineAt(`local_date(s.ts) >= local_date(now()) - 5`)
const ret = (l: Record<string, unknown>, reason?: string) => `select process_return(${l.sale_id}, '[{"sale_line_id":${l.id},"qty":1,"reason_code":"CHANGED_MIND"}]'${reason == null ? '' : `, p_override_reason => '${reason}'`})`
const cashierOld = await as(CASHIER, ret(oldLine))
const cashierNew = await as(CASHIER, ret(newLine))
const managerBare = await as(MANAGER, ret(oldLine, '  '))
const managerOk = await as(MANAGER, ret(oldLine, 'Unopened case, regular business customer'))
const saved = await one(`select override_reason from returns where sale_id = ${oldLine.sale_id} order by id desc limit 1`)
const recent = await one(`select override_reason from returns where sale_id = ${newLine.sale_id} order by id desc limit 1`)
check(cashierOld.includes('Past the 30-day return policy. A manager must approve this return.') && cashierNew === 'allowed',
  `return window, cashier: S-${oldLine.sale_id} (old) refused, S-${newLine.sale_id} (recent) allowed`)
check(managerBare.includes('Enter a reason for the exception') && managerOk === 'allowed' && saved.override_reason === 'Unopened case, regular business customer' && recent.override_reason == null,
  `return window, manager: blank reason refused; with a reason allowed and saved ("${saved.override_reason}"); recent return has no override`)

// Gift boxes for "the rest here tomorrow": the warehouse has fewer packed Sweet Tooth Boxes than needed, so the
// transfer packs the missing ones there first (components out, boxes in at component cost), then moves them all.
const kit = await one(`select id, name from items where name = 'Sweet Tooth Box'`)
const packedBefore = Number((await one(`select stock_qty(${kit.id}, 3) n`)).n)
const want = packedBefore + 12
const compsBefore = await q(`select b.component_id, b.qty_per, stock_qty(b.component_id, 3) n from bom_lines b where b.parent_id = ${kit.id}`)
const storeBefore = Number((await one(`select stock_qty(${kit.id}, 1) n`)).n)
const kitSale = await one(`select post_sale(1, '[{"item_id":6,"qty":1}]', 0, 7) id`)
const kitSo = await one(`select rest_of_sale(${kitSale.id}, ${kit.id}, ${want}, 'warehouse', 3, current_date + 1) id`)
const tr = await one(`select id, qty, packed from transfers where note like 'For SO-' || lpad('${kitSo.id}', 5, '0') || '%'`)
const packRows = await q(`select item_id, qty, unit_cost, txn_type from inventory_txns where ref_type = 'transfer' and ref_id = ${tr.id} and txn_type in ('prod_issue', 'prod_receipt')`)
const boxIn = packRows.find((r) => r.txn_type === 'prod_receipt')!
const compCost = packRows.filter((r) => r.txn_type === 'prod_issue').reduce((t, r) => t - Number(r.qty) * Number(r.unit_cost), 0)
const compsUsed = compsBefore.every((c) => packRows.some((r) => r.txn_type === 'prod_issue' && r.item_id === c.component_id && Math.abs(Number(r.qty) + 12 * Number(c.qty_per)) < 1e-6))
const compsAfter = await q(`select b.component_id, stock_qty(b.component_id, 3) n from bom_lines b where b.parent_id = ${kit.id}`)
const compsDown = compsBefore.every((c) => Math.abs(Number(compsAfter.find((a) => a.component_id === c.component_id)!.n) - (Number(c.n) - 12 * Number(c.qty_per))) < 1e-6)
const whAfter = Number((await one(`select stock_qty(${kit.id}, 3) n`)).n), storeAfter = Number((await one(`select stock_qty(${kit.id}, 1) n`)).n)
check(kitSo.id != null && Number(tr.qty) === want && Number(tr.packed) === 12 && Number(boxIn.qty) === 12 && compsUsed && compsDown
  && Math.abs(Number(boxIn.unit_cost) * 12 - compCost) < 0.01 && whAfter === 0 && storeAfter === storeBefore + want,
  `rest_of_sale, gift boxes: ${want} ${kit.name} (warehouse had ${packedBefore} packed) → packed 12 at $${Number(boxIn.unit_cost).toFixed(4)} (= component cost), TR-${tr.id} moved ${want}, SO-${kitSo.id} placed`)
// Estimated dates from materials. Movie Night Box with only 5 gift boxes at the warehouse and a 500-box PO on the way:
// 60 boxes are ready the day after that PO arrives, not tomorrow. Then make_work_orders dates its work order the same way,
// and with Cheddar Popcorn out it makes a Cheddar Popcorn work order first.
const mnb = await one(`select id from items where name = 'Movie Night Box'`)
const giftBox = await one(`select id, supplier_id from items where name = 'Gift Box'`)
const cheddarPop = await one(`select id from items where name = 'Cheddar Popcorn 8 oz'`)
await db.exec(`update production_orders set status = 'cancelled' where item_id in (${mnb.id}, ${cheddarPop.id}) and status in ('planned', 'in_progress');
  update po_lines set qty_received = qty_ordered where item_id = ${giftBox.id}`)
for (const c of await q(`select component_id from bom_lines where parent_id = ${mnb.id}`))
  await db.exec(`select adjust_stock(${c.component_id}, 3, 'COUNT', p_new_qty => ${c.component_id === giftBox.id ? 5 : 1000})`)
await db.exec(`select adjust_stock(${mnb.id}, 3, 'COUNT', p_new_qty => 0)`)
const gbPo = await one(`select create_purchase_order(${giftBox.supplier_id}, 3, '[{"item_id":${giftBox.id},"qty":500}]') id`)
const gbDue = (await one(`select expected_date::text d from purchase_orders where id = ${gbPo.id}`)).d as string
const plusDays = async (d: string, n: number) => (await one(`select ('${d}'::date + ${n})::text d`)).d as string
const etaA = (await one(`select item_eta_plan(${mnb.id}, 60, 1) p`)).p as { date: string; why: string; make: number }
check(etaA.date === await plusDays(gbDue, 1) && Number(etaA.make) === 60 && etaA.why.includes('Gift Box short 55') && etaA.why.includes(`PO-${String(gbPo.id).padStart(5, '0')}`),
  `eta from materials: 60 Movie Night Box → ${etaA.date} (gift box PO due ${gbDue} + 1 day): "${etaA.why}"`)
const wosA = (await one(`select make_work_orders(${mnb.id}, 60) w`)).w as { id: number; item: string; qty: number; due: string }[]
const etaA2 = (await one(`select item_eta_plan(${mnb.id}, 60, 1) p`)).p as { date: string; why: string; make: number }
check(wosA.length === 1 && wosA[0].due === etaA.date && etaA2.date === etaA.date && Number(etaA2.make) === 0 && etaA2.why.includes(`WO-${String(wosA[0].id).padStart(5, '0')}`),
  `make_work_orders: WO-${wosA[0]?.id} for 60 Movie Night Box due ${wosA[0]?.due}; the order's date now comes from it ("${etaA2.why}")`)
await db.exec(`update production_orders set status = 'cancelled' where id = ${wosA[0].id};
  select adjust_stock(${giftBox.id}, 3, 'COUNT', p_new_qty => 1000); select adjust_stock(${cheddarPop.id}, 3, 'COUNT', p_new_qty => 0)`)
const wosB = (await one(`select make_work_orders(${mnb.id}, 10) w`)).w as { id: number; item: string; qty: number; due: string }[]
check(wosB.length === 2 && wosB[0].item === 'Cheddar Popcorn 8 oz' && Number(wosB[0].qty) >= 10 && wosB[1].item === 'Movie Night Box' && wosB[1].due === await plusDays(wosB[0].due, 1),
  `make_work_orders with Cheddar Popcorn out: ${wosB.map((w) => `WO-${w.id} ${w.qty} ${w.item} due ${w.due}`).join(', then ')}`)
if (fails.length) { console.error(`\n${fails.length} check(s) failed`); process.exit(1) }
console.log('\nall checks passed')
