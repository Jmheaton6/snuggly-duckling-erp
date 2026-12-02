import { useEffect, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ChevronDown, ChevronRight, Pencil, Send } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { useItems, useLocations, useSuppliers } from '../../lib/queries'
import { date, docNo, qty } from '../../lib/format'
import { useToast } from '../../lib/toast'
import { Badge, Button, Card, ErrorNote, Field, Input, Kpi, MathNote, Modal, PageHeader, Select, Spinner } from '../../components/ui'
import { lotSize, type Bucket, type MrpItem, type MrpRecord, type Peg, type PlannedOrder } from './engine'
import { makes, useMrpPlan, type Plan } from './useMrpPlan'
import { useLinkedId } from '../../lib/links'

type Row = 'forecast' | 'customer' | 'gross' | 'scheduled' | 'projected' | 'net' | 'receipts' | 'releases'
const ROWS: [Row, string][] = [
  ['gross', 'Gross requirements'], ['scheduled', 'Scheduled receipts'], ['projected', 'Projected on hand'],
  ['net', 'Net requirements'], ['receipts', 'Planned order receipts'], ['releases', 'Planned order releases'],
]
// What each row of the record means, in plain words, shown next to its name.
const MEANING: Record<Row, string> = {
  forecast: 'expected sales', customer: 'pickup orders due', gross: 'total needed', scheduled: 'open orders arriving',
  projected: 'left at week end', net: 'still short', receipts: 'new orders arriving', releases: 'when to place them',
}
const short = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
const ltText = (i: MrpItem) => `${i.leadDays} day${i.leadDays === 1 ? '' : 's'} (${i.leadSource === 'production' ? 'production' : i.leadSource === 'item' ? 'item override' : 'supplier quote'})`
const qText = (i: MrpItem) => (i.lotRule === 'FOQ' ? `FOQ ${qty(i.lotQty, i.uom)}` : 'L4L')

// The item you last looked at stays picked when you leave MRP and come back (this browser only).
// A link with ?open= (from the Ripple view) still wins.
const REMEMBER = 'mrp-item'
const remembered = () => { try { return Number(localStorage.getItem(REMEMBER)) || null } catch { return null } }

export function MrpPage() {
  const [weeks, setWeeks] = useState(6)
  const { plan, isLoading, error } = useMrpPlan(weeks)
  const linked = useLinkedId()
  const [selected, setPicked] = useState<number | null>(remembered())
  const setSelected = (id: number) => { setPicked(id); try { localStorage.setItem(REMEMBER, String(id)) } catch { /* private window: just don't remember */ } }
  // A new ?open= link while MRP is already open switches to that item too.
  useEffect(() => { if (linked) setSelected(linked) }, [linked])   // eslint-disable-line react-hooks/exhaustive-deps


  if (isLoading) return <Spinner />
  if (error || !plan) return <ErrorNote error={error} />

  const orders = plan.order.flatMap((id) => plan.records.get(id)!.orders).sort((a, b) => a.orderBy.localeCompare(b.orderBy) || plan.level.get(a.itemId)! - plan.level.get(b.itemId)!)
  const pastDue = orders.filter((o) => o.pastDue).length
  const firstWithOrders = plan.order.find((id) => plan.records.get(id)!.orders.length > 0 && plan.level.get(id) === 0)
  // A remembered item that's no longer planned (made inactive) falls back to the default.
  const current = plan.records.get(selected != null && plan.records.has(selected) ? selected : firstWithOrders ?? plan.order[0])!
  const open = (id: number) => { setSelected(id); requestAnimationFrame(() => document.getElementById('mrp-record')?.scrollIntoView({ behavior: 'smooth', block: 'start' })) }

  return (
    <>
      <PageHeader title="Material requirements planning"
        description="What to make and buy, and when. MRP starts from what we expect to sell, works down each bill of materials, and suggests the orders that keep every item from running short."
        actions={
          <Field label="Horizon" className="w-36">
            <Select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>
              {[4, 6, 8].map((n) => <option key={n} value={n}>{n} weeks</option>)}
            </Select>
          </Field>
        } />

      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Planned orders" value={orders.length} sub={`${orders.filter((o) => !makes(plan.byId.get(o.itemId)!)).length} to buy · ${orders.filter((o) => makes(plan.byId.get(o.itemId)!)).length} to make`} />
        <Kpi label="Past due" value={pastDue} tone={pastDue ? 'bad' : 'good'} sub={pastDue ? 'Order-by date already passed: release today' : 'Every order can still be placed on time'} />
        <Kpi label="Master schedule (MPS)" value={`${plan.rates.size} items`} sub={`Made items and boxes: forecast or the ${plan.soCount} open sales orders, whichever is greater`} />
        <Kpi label="Week 1" value={`${short(plan.buckets[0].start)} – ${short(plan.buckets[0].end)}`} sub="Overdue demand and late receipts count in week 1" />
      </div>

      <Steps />

      <div id="mrp-record" className="mb-4 scroll-mt-4">
        <RecordCard rec={current} plan={plan} onOpen={open} />
      </div>

      <PlannedOrders orders={orders} plan={plan} onOpen={open} />
    </>
  )
}


// How to read the page: the three steps of MRP, in the order the page shows them.
function Steps() {
  const steps: [string, string][] = [
    ['Master schedule (MPS)', 'For each item we make or pack: the forecast or its customer orders, whichever is greater, week by week.'],
    ['MRP record', 'The textbook table for one item: what is needed, what is coming, what is left, and what to order. Pick any item; click a number for its math.'],
    ['Planned orders', 'The bottom row of every record, for all items, by the week to place them. Release one to create the work order or PO.'],
  ]
  return (
    <ol className="mb-4 grid gap-3 lg:grid-cols-3">
      {steps.map(([t, d], i) => (
        <li key={t} className="flex gap-3 rounded-lg border border-zinc-200 bg-white p-3">
          <span className="grid size-6 shrink-0 place-items-center rounded-full bg-gold-500 text-xs font-semibold text-zinc-900">{i + 1}</span>
          <span className="text-sm"><b className="font-semibold">{t}</b><span className="block text-xs text-zinc-600">{d}</span></span>
        </li>
      ))}
    </ol>
  )
}

function PlannedOrders({ orders, plan, onOpen }: { orders: PlannedOrder[]; plan: Plan; onOpen: (id: number) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: locations } = useLocations()
  const [busy, setBusy] = useState<string | null>(null)
  const warehouse = locations?.find((l) => l.kind === 'warehouse')?.id

  // Releasing a planned order places it: it becomes a scheduled receipt (an open PO or work order).
  async function release(o: PlannedOrder) {
    const item = plan.byId.get(o.itemId)!
    const key = `${o.itemId}-${o.week}`
    setBusy(key)
    try {
      if (makes(item)) {
        const id = await rpc<number>('create_production_order', { p_item_id: item.id, p_qty: o.qty, p_location_id: warehouse, p_due_date: o.needDate, p_note: 'Released from MRP' })
        toast(`${docNo('production', id)} created: make ${qty(o.qty, item.uom)} ${item.name} by ${date(o.needDate)}`)
      } else {
        const id = await rpc<number>('create_purchase_order', { p_supplier_id: item.supplierId, p_location_id: warehouse, p_lines: [{ item_id: item.id, qty: o.qty }], p_send: true, p_note: 'Released from MRP' })
        toast(`${docNo('purchase_order', id)} sent to ${item.supplierName}: ${qty(o.qty, item.uom)} ${item.name}`)
      }
      await qc.invalidateQueries()
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not release the order', 'error')
    } finally { setBusy(null) }
  }

  // One group per week, by when to place the order (past due counts in week 1). Week 1 starts open.
  const [openWeeks, setOpenWeeks] = useState<Set<number>>(new Set([1]))
  const toggle = (w: number) => setOpenWeeks((cur) => { const n = new Set(cur); if (n.has(w)) n.delete(w); else n.add(w); return n })
  const groups = plan.buckets.map((b, i) => ({ b, w: i + 1, list: orders.filter((o) => o.releaseWeek === i + 1) })).filter((g) => g.list.length)

  return (
    <Card title="Planned orders" className="mb-4" padded={false}
      actions={<span className="text-xs text-zinc-600">Grouped by the week to place them · order by = need date − lead time</span>}>
      {orders.length === 0 ? <p className="px-4 py-6 text-sm text-zinc-600">Nothing to order: on-hand and open orders cover every requirement in the horizon.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-xs text-zinc-600">
              <tr>
                <th className="px-4 py-2 font-medium">Order by</th>
                <th className="px-3 py-2 font-medium">Item</th>
                <th className="px-3 py-2 font-medium">Level</th>
                <th className="px-3 py-2 font-medium">Make / buy</th>
                <th className="px-3 py-2 text-right font-medium">Net req.</th>
                <th className="px-3 py-2 text-right font-medium">Order qty</th>
                <th className="px-3 py-2 font-medium">Needed</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            {groups.map(({ b, w, list }) => {
              const isOpen = openWeeks.has(w)
              const make = list.filter((o) => makes(plan.byId.get(o.itemId)!)).length
              const late = list.filter((o) => o.pastDue).length
              return (
                <tbody key={w} className="divide-y divide-zinc-100 border-t border-zinc-200">
                  <tr className="cursor-pointer bg-zinc-50/60 hover:bg-zinc-100" onClick={() => toggle(w)}>
                    <td colSpan={8} className="px-4 py-2">
                      <span className="flex items-center gap-2">
                        {isOpen ? <ChevronDown className="size-4 text-zinc-600" /> : <ChevronRight className="size-4 text-zinc-600" />}
                        <b className="font-semibold">Week {w}</b>
                        <span className="text-zinc-600">{short(b.start)} – {short(b.end)}</span>
                        <span className="text-zinc-700">· {list.length} {list.length === 1 ? 'order' : 'orders'}: {make} to make, {list.length - make} to buy</span>
                        {late > 0 && <Badge tone="red">{late} past due</Badge>}
                      </span>
                    </td>
                  </tr>
                  {isOpen && list.map((o) => {
                    const item = plan.byId.get(o.itemId)!
                    return (
                      <tr key={`${o.itemId}-${o.week}`} className="hover:bg-zinc-50">
                        <td className="whitespace-nowrap px-4 py-1.5 pl-10">
                          <span className="num">{date(o.orderBy)}</span>
                          {o.pastDue && <span className="ml-2"><Badge tone="red">Past due</Badge></span>}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5">
                          <button className="text-left font-medium text-zinc-900 hover:underline" title={`${item.sku}: open its MRP record`} onClick={() => onOpen(item.id)}>{item.name}</button>
                        </td>
                        <td className="px-3 py-1.5 text-zinc-700">{plan.level.get(item.id)}</td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-zinc-700">{makes(item) ? 'Make' : `Buy · ${item.supplierName ?? 'no supplier'}`}</td>
                        <td className="num whitespace-nowrap px-3 py-1.5 text-right text-zinc-700">{qty(o.net, item.uom)}</td>
                        <td className="num whitespace-nowrap px-3 py-1.5 text-right font-semibold">{qty(o.qty, item.uom)}<span className="ml-1 text-xs font-normal text-zinc-600">{qText(item)}</span></td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-zinc-700">{date(o.needDate)} <span className="text-xs text-zinc-600">wk {o.week}</span></td>
                        <td className="px-4 py-1.5 text-right">
                          <Button size="sm" className="whitespace-nowrap" busy={busy === `${o.itemId}-${o.week}`} disabled={!makes(item) && !item.supplierId} onClick={() => release(o)}>
                            <Send className="size-3.5" />{makes(item) ? 'Create work order' : 'Send PO'}
                          </Button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              )
            })}
          </table>
        </div>
      )}
    </Card>
  )
}

function RecordCard({ rec, plan, onOpen }: { rec: MrpRecord; plan: Plan; onOpen: (id: number) => void }) {
  const [cell, setCell] = useState<{ row: Row; w: number } | null>(null)
  const [editing, setEditing] = useState(false)
  const item = rec.item
  const children = plan.bomList.filter((b) => b.parent_id === item.id)
  const parents = plan.bomList.filter((b) => b.component_id === item.id)
  const levels = [...new Set(plan.order.map((id) => plan.level.get(id)!))]
  const active = cell && rec[cell.row] ? cell : null

  return (
    <Card padded={false}
      title={<span>MRP record</span>}
      actions={
        <Select className="w-72" value={item.id} onChange={(e) => { onOpen(Number(e.target.value)); setCell(null) }}>
          {levels.map((lv) => (
            <optgroup key={lv} label={`BOM level ${lv}${lv === 0 ? ' (sold finished)' : ''}`}>
              {plan.order.filter((id) => plan.level.get(id) === lv).map((id) => {
                const r = plan.records.get(id)!
                return <option key={id} value={id}>{r.orders.length ? '● ' : ''}{r.item.name}</option>
              })}
            </optgroup>
          ))}
        </Select>
      }>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] border-collapse text-sm">
          <thead>
            <tr className="bg-zinc-50">
              <th className="w-80 border-b border-r border-zinc-200 px-3 py-2 text-left font-semibold">{item.name}</th>
              <th className="border-b border-r border-zinc-200 px-2 py-2 text-center text-xs font-medium text-zinc-600">Start</th>
              {plan.buckets.map((b, w) => (
                <th key={b.start} className="border-b border-r border-zinc-200 px-2 py-1.5 text-center last:border-r-0">
                  <div className="text-sm font-semibold">{w + 1}</div>
                  <div className="text-[11px] font-normal text-zinc-600">{short(b.start)}</div>
                </th>
              ))}
            </tr>
            <HeaderRow cols={plan.buckets.length}>
              <span>{item.sku} · BOM level {rec.level}</span>
            </HeaderRow>
            <HeaderRow cols={plan.buckets.length}>
              <span>LT = {ltText(item)}</span>
            </HeaderRow>
            <HeaderRow cols={plan.buckets.length}>
              <span className="flex items-center gap-2">Q: {qText(item)}
                <button onClick={() => setEditing(true)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-gold-800 hover:bg-gold-50"><Pencil className="size-3" />Edit LT / Q</button>
              </span>
            </HeaderRow>
          </thead>
          <tbody>
            {/* Items we make or pack start with their master schedule: forecast and customer orders. */}
            {([...(rec.forecast ? [['forecast', 'Forecast (MPS)'], ['customer', 'Customer orders']] : []), ...ROWS] as [Row, string][]).map(([row, label]) => (
              <tr key={row} className={row === 'releases' ? 'bg-gold-50' : row === 'forecast' || row === 'customer' ? 'text-zinc-600' : ''}>
                <th className={`whitespace-nowrap border-b border-r border-zinc-200 px-3 py-2 text-left ${row === 'forecast' || row === 'customer' ? 'font-normal' : 'font-medium'}`}>{label}<span className="ml-1.5 text-xs font-normal text-zinc-500">{MEANING[row]}</span></th>
                <td className="num border-b border-r border-zinc-200 px-2 py-2 text-center text-zinc-700">{row === 'projected' ? qty(item.onHand) : ''}</td>
                {(rec[row] ?? []).map((v, w) => {
                  const show = row === 'projected' || v !== 0
                  const late = row === 'releases' && v > 0 && w === 0 && rec.orders.some((o) => o.pastDue)
                  const on = active?.row === row && active.w === w
                  return (
                    <td key={w} className="border-b border-r border-zinc-200 p-0 text-center last:border-r-0">
                      <button onClick={() => setCell(on ? null : { row, w })}
                        className={`num h-full w-full px-2 py-2 ${on ? 'bg-blue-50 ring-2 ring-inset ring-blue-700' : 'hover:bg-zinc-50'} ${row === 'releases' && v > 0 ? 'font-semibold' : ''} ${late ? 'text-red-700' : v < 0 ? 'text-red-700' : ''}`}>
                        {show ? qty(v) : <span className="text-zinc-500">·</span>}
                      </button>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 p-4 lg:grid-cols-[1fr_320px]">
        <div>
          {active ? <CellMath rec={rec} row={active.row} w={active.w} buckets={plan.buckets} rate={plan.rates.get(item.id)?.per_open_day} days={plan.openDays[active.w]} />
            : <p className="text-sm text-zinc-600">Click any number in the record to see how it was calculated.</p>}
          {rec.beyond > 0 && <p className="mt-3 text-xs text-zinc-600">{qty(rec.beyond, item.uom)} more is required after week {plan.buckets.length}; widen the horizon to plan it.</p>}
        </div>
        <div className="space-y-3 text-sm">
          {children.length > 0 && (
            <Structure title={`Bill of materials (per 1 ${item.name})`} links={children.map((b) => ({ id: b.component_id, text: `${qty(b.qty_per)} ${plan.byId.get(b.component_id)?.uom === 'lb' ? 'lb' : '×'}`, item: plan.byId.get(b.component_id) }))} onOpen={(id) => { onOpen(id); setCell(null) }} />
          )}
          {parents.length > 0 && (
            <Structure title="Used in (parents)" links={parents.map((b) => ({ id: b.parent_id, text: `${qty(b.qty_per)} per`, item: plan.byId.get(b.parent_id) }))} onOpen={(id) => { onOpen(id); setCell(null) }} />
          )}
          {!children.length && !parents.length && <p className="text-xs text-zinc-600">Not part of any bill of materials; only sold directly.</p>}
        </div>
      </div>
      <EditPlanning item={item} open={editing} onClose={() => setEditing(false)} />
    </Card>
  )
}

function HeaderRow({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <th className="border-b border-r border-zinc-200 px-3 py-1.5 text-left text-xs font-medium text-zinc-700">{children}</th>
      <td colSpan={cols + 1} className="border-b border-zinc-200" />
    </tr>
  )
}

function Structure({ title, links, onOpen }: { title: string; links: { id: number; text: string; item?: MrpItem }[]; onOpen: (id: number) => void }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-600">{title}</p>
      <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200">
        {links.map((l) => (
          <li key={l.id}>
            <button onClick={() => onOpen(l.id)} className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-zinc-50">
              <span className="min-w-0 truncate">{l.item?.name}</span>
              <span className="flex shrink-0 items-center gap-1 text-xs text-zinc-600"><span className="num">{l.text}</span><ArrowRight className="size-3" /></span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CellMath({ rec, row, w, buckets, rate, days }: { rec: MrpRecord; row: Row; w: number; buckets: Bucket[]; rate?: number; days: number }) {
  const u = rec.item.uom
  const q = (n: number) => qty(n, u)
  const prior = w === 0 ? rec.item.onHand : rec.projected[w - 1]
  const priorLabel = w === 0 ? 'On hand at start' : `Projected on hand, week ${w}`
  const week = `Week ${w + 1} (${short(buckets[w].start)} – ${short(buckets[w].end)})`
  const pegLines = (pegs: Peg[]): [string, ReactNode][] => pegs.length
    ? pegs.map((p, i) => [`${i + 1}. ${p.label}`, <>{q(p.qty)} <span className={`font-normal ${p.late ? 'text-red-700' : 'text-blue-700'}`}>· {p.detail ?? date(p.date)}</span></>])
    : [['Nothing dated this week', q(0)]]

  const fc = rec.forecast?.[w] ?? 0
  if (row === 'forecast') return (
    <MathNote title={`Forecast (MPS) · ${week}`} lines={[
      ['Formula', 'units sold per open day × open days this week (stores closed Sundays)'],
      ['Sold per open day', `${rate ?? 0} (last 180 days, direct sales only)`],
      ['Open days this week', `${days}${w === 0 ? ' (from today)' : ''}`],
      ['= Forecast', `${rate ?? 0} × ${days} = ${q(fc)}`],
    ]} />
  )
  const orderPegs = rec.grossPegs[w].filter((p) => p.kind === 'order'), depPegs = rec.grossPegs[w].filter((p) => p.kind !== 'order')
  if (row === 'customer') return <MathNote title={`Customer orders · ${week}`} lines={[...pegLines(orderPegs), ['Total', q(rec.customer[w])]]} />
  if (row === 'gross' && rec.forecast) {
    const dep = depPegs.reduce((t, p) => t + p.qty, 0)
    return (
      <MathNote title={`Gross requirements · ${week}`} lines={[
        ['Master schedule', `the greater of forecast ${q(fc)} and customer orders ${q(rec.customer[w])} = ${q(Math.max(fc, rec.customer[w]))}`],
        ...(depPegs.length ? [['+ Needed by parents', ''] as [string, ReactNode], ...pegLines(depPegs)] : []),
        ['= Gross requirements', `${q(Math.max(fc, rec.customer[w]))}${dep ? ` + ${q(dep)}` : ''} = ${q(rec.gross[w])}`],
      ]} />
    )
  }
  if (row === 'gross') return <MathNote title={`Gross requirements · ${week}`} lines={[...pegLines(rec.grossPegs[w]), ['Total', q(rec.gross[w])]]} />
  if (row === 'scheduled') return <MathNote title={`Scheduled receipts (open orders) · ${week}`} lines={[...pegLines(rec.scheduledPegs[w]), ['Total', q(rec.scheduled[w])]]} />
  if (row === 'projected') return (
    <MathNote title={`Projected on hand · ${week}`} lines={[
      ['Formula', 'prior on hand + scheduled receipts + planned order receipts − gross requirements'],
      [priorLabel, q(prior)], ['+ Scheduled receipts', q(rec.scheduled[w])], ['+ Planned order receipts', q(rec.receipts[w])], ['− Gross requirements', q(rec.gross[w])],
      ['= Projected on hand', `${q(prior)} + ${q(rec.scheduled[w])} + ${q(rec.receipts[w])} − ${q(rec.gross[w])} = ${q(rec.projected[w])}`],
    ]} />
  )
  if (row === 'net') return (
    <MathNote title={`Net requirements · ${week}`} lines={[
      ['Formula', 'gross requirements − scheduled receipts − prior projected on hand (never below 0)'],
      ['Gross requirements', q(rec.gross[w])], ['− Scheduled receipts', q(rec.scheduled[w])], [`− ${priorLabel}`, q(prior)],
      ['= Net requirements', `max(0, ${q(rec.gross[w])} − ${q(rec.scheduled[w])} − ${q(prior)}) = ${q(rec.net[w])}`],
    ]} />
  )
  if (row === 'receipts') {
    const i = rec.item
    return (
      <MathNote title={`Planned order receipts · ${week}`} lines={[
        ['Net requirement', q(rec.net[w])],
        ['Lot rule', i.lotRule === 'FOQ' ? `FOQ ${q(i.lotQty!)}: order whole lots of ${q(i.lotQty!)}` : i.uom === 'lb' ? 'Lot for lot: order exactly the net requirement' : 'Lot for lot: the net requirement, rounded up to whole units'],
        ['= Planned order receipt', i.lotRule === 'FOQ' && rec.net[w] > 0
          ? `⌈${q(rec.net[w])} ÷ ${q(i.lotQty!)}⌉ × ${q(i.lotQty!)} = ${q(lotSize(rec.net[w], i))}` : q(rec.receipts[w])],
        ...(rec.receipts[w] > rec.net[w] ? [['Extra carried forward', `${q(rec.receipts[w] - rec.net[w])} stays in projected on hand`] as [string, ReactNode]] : []),
      ]} />
    )
  }
  const released = rec.orders.filter((o) => o.releaseWeek === w + 1)
  return (
    <MathNote title={`Planned order releases · ${week}`} lines={released.length ? released.flatMap((o): [string, ReactNode][] => [
      [`Receipt needed (week ${o.week})`, `${q(o.qty)} on ${date(o.needDate)}`],
      ['− Lead time', ltText(rec.item)],
      ['= Order by', <>{date(o.orderBy)}{o.pastDue && <span className="text-red-700"> · past due, so it's released now in week 1</span>}</>],
    ]) : [['No release this week', q(0)]]} />
  )
}

function EditPlanning({ item, open, onClose }: { item: MrpItem; open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: items } = useItems()
  const { data: suppliers } = useSuppliers()
  const row = items?.find((i) => i.id === item.id)
  const [lead, setLead] = useState<string | null>(null)
  const [rule, setRule] = useState<'L4L' | 'FOQ' | null>(null)
  const [lotQ, setLotQ] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const leadVal = lead ?? (row?.lead_time_days != null ? String(row.lead_time_days) : '')
  const ruleVal = rule ?? item.lotRule
  const lotVal = lotQ ?? (item.lotQty != null ? String(item.lotQty) : '')
  const supplierLead = suppliers?.find((s) => s.id === item.supplierId)?.lead_time_days

  function close() { setLead(null); setRule(null); setLotQ(null); setError(null); onClose() }
  async function save() {
    setBusy(true); setError(null)
    try {
      if (ruleVal === 'FOQ' && !(Number(lotVal) > 0)) throw new Error('A fixed order quantity needs a lot size above 0')
      await must(supabase.from('items').update({
        lead_time_days: leadVal === '' ? null : Number(leadVal),
        lot_rule: ruleVal, lot_qty: ruleVal === 'FOQ' ? Number(lotVal) : null,
      }).eq('id', item.id))
      await qc.invalidateQueries()
      toast(`Planning data saved for ${item.name}; MRP recalculated`)
      close()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Modal open={open} onClose={close} title={`Planning data · ${item.name}`}
      footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" busy={busy} onClick={save}>Save & recalculate</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={makes(item) ? 'Production lead time (days)' : 'Lead time override (days)'} className="sm:col-span-2"
          hint={makes(item) ? 'Time to make or pack one batch.' : `Blank = supplier quote${supplierLead != null ? ` (${supplierLead} days)` : ''}.`}>
          <Input type="number" min="0" value={leadVal} onChange={(e) => setLead(e.target.value)} />
        </Field>
        <Field label="Lot rule">
          <Select value={ruleVal} onChange={(e) => setRule(e.target.value as 'L4L' | 'FOQ')}>
            <option value="L4L">L4L (lot for lot)</option>
            <option value="FOQ">FOQ (fixed order quantity)</option>
          </Select>
        </Field>
        <Field label={`Lot size${item.uom === 'lb' ? ' (lb)' : ''}`} hint={ruleVal === 'FOQ' ? 'Orders are whole multiples of this.' : 'Not used for lot for lot.'}>
          <Input type="number" min="0" step="any" value={ruleVal === 'FOQ' ? lotVal : ''} disabled={ruleVal !== 'FOQ'} onChange={(e) => setLotQ(e.target.value)} />
        </Field>
        <div className="sm:col-span-2"><ErrorNote error={error} /></div>
      </div>
    </Modal>
  )
}
