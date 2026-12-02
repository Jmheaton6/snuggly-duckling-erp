import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertTriangle } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { must, supabase } from '../../lib/supabase'
import { outOfStockStatus, useItems, useLocations, useOutOfStock } from '../../lib/queries'
import { useAuth } from '../../lib/auth'
import { addDays, date, money, money0, pct, today } from '../../lib/format'
import type { DailySales } from '../../lib/types'
import { Card, ErrorNote, Kpi, PageHeader, Spinner, cx } from '../../components/ui'
import { FocusNow } from './FocusNow'

// Chart series from the Graphite and gold design system (chart-series-1, chart-series-2).
const SERIES = ['#52525b', '#eab308']

const count = async (q: PromiseLike<{ count: number | null; error: { message: string } | null }>) => {
  const { count, error } = await q
  if (error) throw new Error(error.message)
  return count ?? 0
}

export function Dashboard() {
  const t = today()
  // Money (sales, margin, inventory value, what we owe) is for managers; purchasing counts also for the warehouse.
  const { profile } = useAuth()
  const manager = profile?.role === 'manager'
  const buyer = manager || profile?.role === 'warehouse'
  const out = useOutOfStock(buyer && !manager)
  const { data: locations } = useLocations()
  const { data: items } = useItems()
  const sales = useQuery({
    queryKey: ['sales', 'daily', t],
    enabled: manager,
    queryFn: () => must(supabase.from('v_daily_sales').select('*').gte('day', addDays(t, -62)).order('day')) as Promise<DailySales[]>,
  })
  const pipeline = useQuery({
    queryKey: ['sales_orders', 'purchase_orders', 'supplier_bills', 'dashboard'],
    queryFn: async () => {
      const [openSo, openPo, bills] = await Promise.all([
        count(supabase.from('sales_orders').select('id', { count: 'exact', head: true }).eq('status', 'placed')),
        buyer ? count(supabase.from('purchase_orders').select('id', { count: 'exact', head: true }).in('status', ['sent', 'partial'])) : 0,
        manager ? must(supabase.from('supplier_bills').select('amount, due_date').is('paid_at', null)) as Promise<{ amount: number; due_date: string }[]> : [],
      ])
      const dueSoon = bills.filter((b) => b.due_date <= addDays(t, 7))
      return { openSo, openPo, owed: bills.reduce((s, b) => s + b.amount, 0), dueSoon: dueSoon.reduce((s, b) => s + b.amount, 0) }
    },
  })

  if (sales.isLoading) return <Spinner />
  const rows = sales.data ?? []
  const sum = (from: string, to: string, f: (r: DailySales) => number) => rows.filter((r) => r.day >= from && r.day <= to).reduce((s, r) => s + f(r), 0)
  const last7 = sum(addDays(t, -6), t, (r) => r.net_sales)
  // Open days = days in the window with at least one sale (Sundays and not-yet-open today drop out).
  const openDays7 = new Set(rows.filter((r) => r.day >= addDays(t, -6) && r.day <= t && r.net_sales > 0).map((r) => r.day)).size
  const sales30 = sum(addDays(t, -29), t, (r) => r.net_sales)
  const cogs30 = sum(addDays(t, -29), t, (r) => r.cogs)
  const invValue = (items ?? []).reduce((s, i) => s + i.inventory_value, 0)
  const stores = (locations ?? []).filter((l) => l.kind === 'store')

  const chart: Record<string, string | number>[] = []
  for (let d = addDays(t, -41); d <= t; d = addDays(d, 1)) {
    const point: Record<string, string | number> = { day: d.slice(5) }
    for (const s of stores) point[s.name] = rows.find((r) => r.day === d && r.location_id === s.id)?.net_sales ?? 0
    chart.push(point)
  }

  return (
    <>
      <PageHeader title="Dashboard" description={`Today is ${date(t)}. Every figure here is computed live from posted transactions.`} />
      <ErrorNote error={sales.error ?? pipeline.error} />
      {/* Managers get Focus now (everything that needs attention); the warehouse gets the stockout banner. */}
      {manager && <FocusNow />}
      {/* Red if anything needs a decision (a late PO, or nothing on order); amber if it's all on order and on time. */}
      {!manager && buyer && (out.data?.length ?? 0) > 0 && (() => {
        const act = out.data!.some((i) => i.state !== 'on_order')
        return (
          <Link to="/purchasing" className={cx('mb-4 flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm', act ? 'border-red-300 bg-red-50 text-red-800 hover:bg-red-100' : 'border-gold-300 bg-gold-50 text-gold-900 hover:bg-gold-100')}>
            <span className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" /><span><b className="font-semibold">Out of stock:</b> {out.data!.map((i) => `${i.name} (${outOfStockStatus(i)})`).join(' · ')}</span></span>
            <span className="shrink-0 font-medium">Purchase Orders →</span>
          </Link>
        )
      })()}
      {/* Money row, then operations row. Each tile opens the page that explains its number. */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {manager && <>
          <Kpi to="/reports" label="Net sales, last 7 days" value={money0(last7)}
            sub={openDays7 ? `${money0(last7 / openDays7)} a day across ${openDays7} open days` : undefined} />
          <Kpi to="/financials" label="Gross margin, 30 days" value={pct(sales30 ? (sales30 - cogs30) / sales30 : null, 1)} sub={`${money0(sales30 - cogs30)} on ${money0(sales30)}`} />
          <Kpi to="/financials" label="Inventory value (avg cost)" value={money0(invValue)} sub={`${items?.length ?? 0} items, all locations`} />
        </>}
        <Kpi to="/sales-orders" label="Open sales orders" value={pipeline.data?.openSo ?? '—'} sub="Placed, waiting for pickup" />
        {buyer && <Kpi to="/purchasing" label="Purchase orders in transit" value={pipeline.data?.openPo ?? '—'} sub="Sent or partly received" />}
        {manager && <Kpi to="/suppliers" label="Owed to suppliers" value={money0(pipeline.data?.owed)} sub={`${money0(pipeline.data?.dueSoon)} due in the next 7 days`} />}
      </div>

      {manager && <Card title="Net sales by store, last 6 weeks" className="mt-4">
        <div className="h-72">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} margin={{ top: 4, right: 8, bottom: 0, left: 0 }} barCategoryGap={2}>
              <CartesianGrid vertical={false} stroke="#f4f4f5" />
              <XAxis dataKey="day" tick={{ fontSize: 11, fill: '#52525b' }} tickLine={false} axisLine={{ stroke: '#d4d4d8' }} interval={6} />
              <YAxis tick={{ fontSize: 11, fill: '#52525b' }} tickLine={false} axisLine={false} width={48} tickFormatter={(v) => `$${v}`} />
              <Tooltip formatter={(v) => money(Number(v))} cursor={{ fill: '#f4f4f5' }} contentStyle={{ fontSize: 12, borderRadius: 8 }} itemStyle={{ color: '#18181b' }} />
              <Legend iconType="square" wrapperStyle={{ fontSize: 12 }} formatter={(v) => <span style={{ color: '#3f3f46' }}>{v}</span>} />
              {stores.map((s, i) => (
                <Bar key={s.id} dataKey={s.name} stackId="a" fill={SERIES[i]} stroke="#ffffff" strokeWidth={1}
                  radius={i === stores.length - 1 ? [4, 4, 0, 0] : 0} />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </div>
        <p className="mt-2 text-xs text-zinc-600">Gaps are Sundays, when both stores are closed.</p>
      </Card>}
    </>
  )
}
