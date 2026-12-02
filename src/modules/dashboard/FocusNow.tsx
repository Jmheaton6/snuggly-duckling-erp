import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ArrowRight, CircleCheck } from 'lucide-react'
import { must, supabase } from '../../lib/supabase'
import { outOfStockStatus, useBoms, useItems, useLocations, useOutOfStock } from '../../lib/queries'
import { date, docNo, money, pct, qty, today } from '../../lib/format'
import { useMrpPlan } from '../mrp/useMrpPlan'
import { Card, Spinner, cx } from '../../components/ui'

// "Focus now": one list of what needs a manager's attention today, pulled from every section, worst first.
// Each line is one sentence and a link to the exact place to act. A category with nothing in it doesn't show.
type Line = { tone: 'red' | 'amber'; text: ReactNode; to: string; act: string }
const list = (names: string[]) => (names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`)

export function FocusNow() {
  const t = today()
  const out = useOutOfStock()
  const mrp = useMrpPlan(6)
  const { data: items } = useItems()
  const { data: boms } = useBoms()
  const { data: locations } = useLocations()
  const q = useQuery({
    queryKey: ['stock', 'replenishment', 'purchase_orders', 'sales_orders', 'supplier_bills', 'suppliers', 'production_orders', 'focus', t],
    queryFn: async () => {
      const [rop, pos, sos, backorders, scores, bills, wos] = await Promise.all([
        must(supabase.from('v_replenishment').select('item_id, name, kind, below_rop').eq('kind', 'resale').eq('below_rop', true)) as Promise<{ item_id: number; name: string }[]>,
        must(supabase.from('purchase_orders').select('id, expected_date, suppliers(name)').in('status', ['sent', 'partial']).lt('expected_date', t).order('expected_date')) as unknown as Promise<{ id: number; expected_date: string; suppliers: { name: string } }[]>,
        must(supabase.from('v_sales_orders').select('id, customer_name, requested_date').eq('status', 'placed').lt('requested_date', t).order('requested_date')) as Promise<{ id: number; customer_name: string; requested_date: string }[]>,
        must(supabase.from('v_backorders').select('item_id, backordered, est_available_date')) as Promise<{ item_id: number; backordered: number; est_available_date: string }[]>,
        must(supabase.from('v_supplier_scorecard').select('supplier_id, rating, on_time_rate, fill_rate').eq('rating', 'Replace')) as Promise<{ supplier_id: number; on_time_rate: number | null; fill_rate: number | null }[]>,
        must(supabase.from('supplier_bills').select('amount, due_date, suppliers(name)').is('paid_at', null).lt('due_date', t)) as unknown as Promise<{ amount: number; due_date: string; suppliers: { name: string } }[]>,
        must(supabase.from('production_orders').select('id, item_id, qty_planned, location_id, items(name)').eq('status', 'planned')) as unknown as Promise<{ id: number; item_id: number; qty_planned: number; location_id: number; items: { name: string } }[]>,
      ])
      const names = await must(supabase.from('suppliers').select('id, name')) as { id: number; name: string }[]
      return { rop, pos, sos, backorders, scores: scores.map((s) => ({ ...s, name: names.find((n) => n.id === s.supplier_id)?.name ?? 'Supplier' })), bills, wos }
    },
  })
  if (q.isLoading || out.isLoading) return <Card title="Focus now" className="mb-4"><Spinner /></Card>
  const d = q.data
  const name = (id: number) => items?.find((i) => i.id === id)?.name ?? 'Item'
  const lines: Line[] = []

  // Out of stock: a late PO or nothing on order is red (needs a decision); on order and on time is amber (just wait).
  const outLine = (i: NonNullable<typeof out.data>[number]): Line => ({
    tone: i.state === 'on_order' ? 'amber' : 'red',
    text: <><b>{i.name}</b> is out of stock{i.kind === 'component' ? ' at the warehouse' : ''} · {outOfStockStatus(i)}.</>,
    to: i.state === 'none' ? '/purchasing' : `/purchasing?open=${i.open[0].po_id}`,
    act: i.state === 'none' ? 'Order it' : 'Open PO',
  })
  for (const i of (out.data ?? []).filter((x) => x.state !== 'on_order')) lines.push(outLine(i))
  // Late POs already named on an out-of-stock line aren't repeated here.
  const named = new Set((out.data ?? []).filter((x) => x.state === 'late').flatMap((x) => x.open.map((o) => o.po_id)))
  const latePos = (d?.pos ?? []).filter((p) => !named.has(p.id))
  if (latePos.length) {
    const p = latePos[0]
    const days = Math.round((Date.parse(t) - Date.parse(p.expected_date)) / 864e5)
    lines.push({ tone: 'red', text: <>{latePos.length === 1 ? <><b>{docNo('purchase_order', p.id)}</b> from {p.suppliers.name} is {days} days late</> : <><b>{latePos.length} POs are late</b>; the oldest, {docNo('purchase_order', p.id)} from {p.suppliers.name}, by {days} days</>}. Chase it or close it short.</>, to: `/purchasing?open=${p.id}`, act: 'Open PO' })
  }
  if (d?.sos.length) lines.push({ tone: 'red', text: <><b>{d.sos.length} pickup order{d.sos.length === 1 ? ' is' : 's are'} past the pickup date</b> ({list(d.sos.map((o) => `${docNo('sales_order', o.id)} ${o.customer_name}`))}).</>, to: '/sales-orders', act: 'Sales Orders' })
  const pastDue = (mrp.plan ? mrp.plan.order.flatMap((id) => mrp.plan!.records.get(id)!.orders) : []).filter((o) => o.pastDue)
  if (pastDue.length) {
    const make = pastDue.filter((o) => ['made', 'kit'].includes(mrp.plan!.byId.get(o.itemId)!.kind)).length
    lines.push({ tone: 'red', text: <><b>MRP: {pastDue.length} planned order{pastDue.length === 1 ? ' is' : 's are'} past due</b> ({make} to make, {pastDue.length - make} to buy). Release them today.</>, to: '/mrp', act: 'MRP' })
  }
  // Planned work orders that can't start in full with what's at their location.
  const short = (d?.wos ?? []).filter((w) => {
    const code = locations?.find((l) => l.id === w.location_id)?.code ?? ''
    return (boms ?? []).filter((b) => b.parent_id === w.item_id).some((b) => Number(items?.find((i) => i.id === b.component_id)?.by_location[code] ?? 0) < Number(w.qty_planned) * Number(b.qty_per) - 1e-9)
  })
  for (const i of (out.data ?? []).filter((x) => x.state === 'on_order')) lines.push(outLine(i))
  if (short.length) lines.push({ tone: 'amber', text: <><b>{short.length} work order{short.length === 1 ? ' is' : 's are'} short on materials</b> ({list(short.map((w) => `${docNo('production', w.id)} ${w.items.name}`))}).</>, to: `/production?open=${short[0].id}`, act: 'Open it' })
  if (d?.rop.length) lines.push({ tone: 'amber', text: <><b>{d.rop.length} item{d.rop.length === 1 ? ' is' : 's are'} at the reorder point</b>: {list(d.rop.map((r) => r.name))}. Order the EOQ.</>, to: '/purchasing', act: 'Purchase Orders' })
  if (d?.backorders.length) {
    const first = [...d.backorders].sort((a, b) => (a.est_available_date ?? '').localeCompare(b.est_available_date ?? ''))[0]
    lines.push({ tone: 'amber', text: <><b>{d.backorders.length} item{d.backorders.length === 1 ? ' is' : 's are'} backordered</b> on open orders: {list(d.backorders.map((b) => `${qty(Number(b.backordered))} ${name(b.item_id)}`))}{first?.est_available_date ? `; first expected ${date(first.est_available_date)}` : ''}.</>, to: '/sales-orders', act: 'Sales Orders' })
  }
  for (const s of d?.scores ?? []) lines.push({ tone: 'amber', text: <><b>{s.name}</b> is rated Replace (on time {pct(s.on_time_rate == null ? null : Number(s.on_time_rate))}, fill {pct(s.fill_rate == null ? null : Number(s.fill_rate), 1)}).</>, to: '/suppliers', act: 'Suppliers' })
  if (d?.bills.length) lines.push({ tone: 'amber', text: <><b>{money(d.bills.reduce((s, b) => s + Number(b.amount), 0))} in supplier bills is overdue</b> ({list([...new Set(d.bills.map((b) => b.suppliers.name))])}).</>, to: '/purchasing', act: 'Pay bills' })

  return (
    <Card title="Focus now" className="mb-4" padded={false}
      actions={<span className="text-xs text-zinc-600">From every section, worst first · {lines.length ? `${lines.length} to look at` : 'all clear'}</span>}>
      {lines.length === 0 ? <p className="flex items-center gap-2 px-4 py-3 text-sm text-green-700"><CircleCheck className="size-4" />Nothing needs attention right now.</p> : (
        <ul className="divide-y divide-zinc-100 text-sm">
          {lines.map((l, i) => (
            <li key={i} className="flex items-center justify-between gap-3 px-4 py-2">
              <span className="flex min-w-0 items-start gap-2.5"><span className={cx('mt-1.5 size-2 shrink-0 rounded-full', l.tone === 'red' ? 'bg-red-600' : 'bg-gold-500')} /><span>{l.text}</span></span>
              <Link to={l.to} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-gold-800 hover:underline">{l.act}<ArrowRight className="size-3" /></Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
