import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { must, supabase } from '../../lib/supabase'
import { useSettings } from '../../lib/queries'
import { addDays, date, money, pct, qty, today } from '../../lib/format'
import { DataTable, type Column } from '../../components/DataTable'
import { Badge, Drawer, ErrorNote, MathNote, PageHeader, Spinner, cx } from '../../components/ui'

// One row per stocked item, computed in the database from usage history (v_replenishment).
type Rep = {
  item_id: number; sku: string; name: string; kind: string; uom: string; supplier_id: number | null; supplier_name: string | null
  avg_cost: number; lead_days: number; n_days: number; avg_daily: number; sd_daily: number; annual_demand: number; holding_cost: number
  z: number; ordering_cost: number; h_pct: number; review_days: number
  on_hand: number; on_order: number; committed: number; position: number; safety_stock: number; rop: number; eoq: number | null
  order_up_to: number; periodic_qty: number; below_rop: boolean; order_by: string | null
  abc_class: 'A' | 'B' | 'C'; usage_value: number      // class by yearly $ usage sets z (service level)
}
type Mode = 'rop' | 'periodic'
const CLASS_TONE = { A: 'purple', B: 'blue', C: 'gray' } as const
type Filter = 'now' | 'week' | 'all'

export function ReplenishmentPage() {
  const q = useQuery({ queryKey: ['stock', 'replenishment'], queryFn: () => must(supabase.from('v_replenishment').select('*').order('sku')) as Promise<Rep[]> })
  const [mode, setMode] = useState<Mode>('rop')
  const [filter, setFilter] = useState<Filter>('now')
  const [picked, setPicked] = useState<number | null>(null)
  const settings = useSettings()
  if (q.isLoading) return <Spinner />
  const all = (q.data ?? []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v])) as Rep)
  // Only resale items use the reorder point. Things we make and the ingredients and packaging that go
  // into them are planned by MRP (master schedule + dependent demand), so no suggestion here.
  const byMrp = (r: Rep) => r.kind !== 'resale'
  const suggest = (r: Rep) => (byMrp(r) ? 0 : mode === 'rop' ? (r.below_rop ? r.eoq ?? 0 : 0) : r.periodic_qty)
  const soon = addDays(today(), 7)
  const inFilter = (r: Rep) => filter === 'all' ? true
    : byMrp(r) ? false
    : mode === 'periodic' ? r.periodic_qty > 0
    : filter === 'now' ? r.below_rop : r.below_rop || (r.order_by != null && r.order_by <= soon)
  const rows = all.filter(inFilter)
  const s = all[0]
  const current = all.find((r) => r.item_id === picked)

  const columns: Column<Rep>[] = [
    { key: 'name', header: 'Item', render: (r) => <span className="font-medium">{r.name}<span className="block text-xs font-normal text-zinc-600">{r.sku} · {r.kind === 'made' ? 'Made in-house' : r.supplier_name}</span></span> },
    { key: 'abc_class', header: 'Class', render: (r) => <span className="whitespace-nowrap"><Badge tone={CLASS_TONE[r.abc_class]}>{r.abc_class}</Badge><span className="ml-1.5 text-xs text-zinc-600">z {r.z}</span></span> },
    { key: 'avg_daily', header: 'Avg use / day', align: 'right', render: (r) => qty(r.avg_daily, r.uom) },
    { key: 'lead_days', header: 'Lead time', align: 'right', render: (r) => `${r.lead_days} ${r.lead_days === 1 ? 'day' : 'days'}` },
    { key: 'position', header: 'Inventory position', align: 'right', render: (r) => <span>{qty(r.position, r.uom)}<span className="block whitespace-nowrap text-xs text-zinc-600">{qty(r.on_hand)} + {qty(r.on_order)}{Number(r.committed) ? ` − ${qty(r.committed)}` : ''}</span></span> },
    ...(mode === 'rop' ? [
      { key: 'rop', header: 'Reorder point', align: 'right', render: (r: Rep) => <span className={r.below_rop ? 'font-semibold text-red-700' : ''}>{qty(r.rop, r.uom)}</span> },
      { key: 'eoq', header: 'EOQ', align: 'right', render: (r: Rep) => qty(r.eoq, r.uom) },
      { key: 'order_by', header: 'Order by', render: (r: Rep) => r.below_rop ? <Badge tone="red">Today</Badge> : r.order_by ? date(r.order_by) : <span className="text-zinc-500">No usage</span> },
    ] as Column<Rep>[] : [
      { key: 'order_up_to', header: 'Order-up-to level', align: 'right', render: (r: Rep) => qty(r.order_up_to, r.uom) },
    ] as Column<Rep>[]),
    { key: 'suggest', header: 'Suggested order', align: 'right', value: (r) => suggest(r),
      render: (r) => byMrp(r) ? <span className="text-xs text-zinc-600">Planned by MRP</span> : suggest(r) > 0 ? <span className="font-semibold">{qty(suggest(r), r.uom)}<span className="block text-xs font-normal text-zinc-600">{money(suggest(r) * r.avg_cost)}</span></span> : <span className="text-zinc-500">—</span> },
  ]

  return (
    <>
      <PageHeader title="Replenishment"
        description="When each item reaches its reorder point and how much to order, computed from usage history. Click an item to see its math." />
      <ErrorNote error={q.error} />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Method" className="inline-flex max-w-full overflow-x-auto rounded-md bg-zinc-100 p-0.5 text-sm">
          {([['rop', 'Reorder point (continuous)'], ['periodic', `Periodic review (every ${s?.review_days ?? '—'} days)`]] as [Mode, string][]).map(([m, label]) => (
            <button key={m} onClick={() => setMode(m)} aria-pressed={mode === m} className={cx('whitespace-nowrap rounded px-3 py-1.5', segment(mode === m))}>{label}</button>
          ))}
        </div>
        <div role="group" aria-label="Show" className="inline-flex max-w-full overflow-x-auto rounded-md bg-zinc-100 p-0.5 text-sm">
          {([['now', mode === 'rop' ? `Order now (${all.filter((r) => !byMrp(r) && r.below_rop).length})` : `Needs an order (${all.filter((r) => !byMrp(r) && r.periodic_qty > 0).length})`],
            ...(mode === 'rop' ? [['week', `Order within 7 days (${all.filter((r) => !byMrp(r) && (r.below_rop || (r.order_by != null && r.order_by <= soon))).length})`]] : []),
            ['all', `All items (${all.length})`]] as [Filter, string][]).map(([f, label]) => (
            <button key={f} onClick={() => setFilter(f)} aria-pressed={filter === f} className={cx('whitespace-nowrap rounded px-3 py-1.5', segment(filter === f))}>{label}</button>
          ))}
        </div>
      </div>

      {s && (
        <div className="mb-4 grid gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-700">
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <span className="w-16 font-medium text-zinc-800">Formulas</span>
            {mode === 'rop' ? <>
              <span><b className="font-medium">Reorder point</b> = d̄ × L + z × σ × √L</span>
              <span><b className="font-medium">EOQ</b> = √(2 × D × S ÷ H)</span>
              <span>Order when inventory position (on hand + on order − committed) ≤ reorder point</span>
            </> : <>
              <span><b className="font-medium">Order-up-to</b> = d̄ × (R + L) + z × σ × √(R + L)</span>
              <span><b className="font-medium">Order</b> = order-up-to − inventory position</span>
            </>}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <span className="w-16 font-medium text-zinc-800">Inputs</span>
            <span>d̄, σ from the last {s.n_days} days of usage</span>
            <span>Class = share of yearly $ usage: top {pct(settings.get('abc_a_share'), 0)} A, up to {pct(settings.get('abc_b_share'), 0)} B, rest C</span>
            <span>z by ABC class: A {settings.get('service_level_z_a')} · B {settings.get('service_level_z')} · C {settings.get('service_level_z_c')}</span>
            <span>S = {money(s.ordering_cost)} per order</span>
            <span>H = {pct(s.h_pct, 0)} of avg cost per year</span>
            {mode === 'periodic' && <span>R = {s.review_days} days</span>}
            <Link to="/settings" className="font-medium text-gold-800 hover:underline">Change in Settings</Link>
          </div>
        </div>
      )}

      <p className="mb-4 text-sm text-zinc-700">
        This page shows the math; nothing is ordered here. Place orders on <Link to="/purchasing" className="font-medium text-gold-800 hover:underline">Purchase Orders</Link> (suggested POs and the order calendar)
        {' '}and <Link to="/production" className="font-medium text-gold-800 hover:underline">Production</Link> (suggested work orders).
        {' '}The reorder point plans resale items; what we make and its ingredients and packaging are planned by <Link to="/mrp" className="font-medium text-gold-800 hover:underline">MRP</Link>, so they show the math here but no suggestion.
      </p>
      <DataTable rows={rows} columns={columns} rowKey={(r) => r.item_id} onRowClick={(r) => setPicked(r.item_id)} dense noun="items"
        empty={mode === 'rop' ? 'Nothing is at or below its reorder point. Try "Order within 7 days" or "All items".' : 'Every item is at or above its order-up-to level.'} />
      <Drawer open={!!current} onClose={() => setPicked(null)} title={current?.name ?? ''} subtitle={current && `${current.sku} · ${current.kind === 'made' ? 'made in-house' : current.supplier_name}`}>
        {current && <ItemMath r={current} mode={mode} cut={[Number(settings.get('abc_a_share') ?? 0.8), Number(settings.get('abc_b_share') ?? 0.95)]} />}
      </Drawer>
    </>
  )
}

function ItemMath({ r, mode, cut }: { r: Rep; mode: Mode; cut: [number, number] }) {
  const f = (n: number, d = 2) => n.toLocaleString('en-US', { maximumFractionDigits: d })
  return (
    <div className="space-y-3">
      <MathNote title="Usage history" lines={[
        ['Days of history', f(r.n_days, 0)],
        ['Average use per day (d̄)', f(r.avg_daily, 3)],
        ['Std. deviation per day (σ)', f(r.sd_daily, 3)],
        ['Lead time (L)', `${r.lead_days} days`],
      ]} />
      <MathNote title="ABC class sets the service level (z)" lines={[
        ['Yearly dollar usage', `${f(r.annual_demand, 0)} a year × ${money(r.avg_cost)} = ${money(r.usage_value)}`],
        ['Class', `${r.abc_class}: ${r.abc_class === 'A' ? `among the items making up the top ${pct(cut[0], 0)} of dollar usage` : r.abc_class === 'B' ? `in the next ${pct(cut[1] - cut[0], 0)} of dollar usage` : `in the last ${pct(1 - cut[1], 0)} of dollar usage`}`],
        ['z', <b key="z">{r.z} ({r.abc_class === 'A' ? 'more' : r.abc_class === 'B' ? 'standard' : 'less'} safety stock; EOQ doesn't change)</b>],
      ]} />
      <MathNote title="Reorder point = d̄ × L + z × σ × √L" lines={[
        ['Lead-time demand', `${f(r.avg_daily, 3)} × ${r.lead_days} = ${f(r.avg_daily * r.lead_days, 1)}`],
        ['Safety stock', `${r.z} × ${f(r.sd_daily, 3)} × √${r.lead_days} = ${f(r.safety_stock, 1)}`],
        ['Reorder point', <b key="rop">{f(r.rop, 1)}</b>],
        ['Inventory position', `on hand ${f(r.on_hand)} + on order ${f(r.on_order)} − committed to open orders ${f(r.committed)} = ${f(r.position)}`],
        ['Status', r.below_rop ? 'At or below the reorder point: order now' : `Above it; at ${f(r.avg_daily, 1)}/day it hits the reorder point by ${date(r.order_by)}`],
      ]} />
      <MathNote title="EOQ = √(2 × D × S ÷ H)" lines={[
        ['Annual demand D', `${f(r.avg_daily, 3)} × 365 = ${f(r.annual_demand, 0)}`],
        ['Ordering cost S', money(r.ordering_cost)],
        ['Holding cost H', `${r.h_pct} × ${money(r.avg_cost)} = ${money(r.holding_cost)} per unit per year`],
        ['EOQ', <b key="eoq">√(2 × {f(r.annual_demand, 0)} × {r.ordering_cost} ÷ {f(r.holding_cost, 4)}) = {f(r.eoq ?? 0, 0)}</b>],
      ]} />
      {mode === 'periodic' && (
        <MathNote title={`Periodic review: order up to d̄ × (R + L) + z × σ × √(R + L)`} lines={[
          ['Review interval R', `${r.review_days} days`],
          ['Order-up-to level', `${f(r.avg_daily, 3)} × ${r.review_days + r.lead_days} + ${r.z} × ${f(r.sd_daily, 3)} × √${r.review_days + r.lead_days} = ${f(r.order_up_to, 1)}`],
          ['Order now', <b key="pq">{f(r.order_up_to, 1)} − {f(r.position)} = {f(r.periodic_qty, 0)}</b>],
        ]} />
      )}
    </div>
  )
}

const segment = (on: boolean) => (on ? 'bg-white font-medium text-zinc-900 shadow-xs' : 'text-zinc-600 hover:text-zinc-900')
