import type { ReactNode } from 'react'
import { AlertTriangle, Check, ShoppingCart, Truck, type LucideIcon } from 'lucide-react'
import { addDays, date, docNo, money, qty, today, weekStart } from '../../lib/format'
import { CalendarGrid, type CalendarEvent } from '../../components/CalendarGrid'
import { Button, Card, cx } from '../../components/ui'
import type { Po } from './PurchasingPage'

// The buying calendar: the day each supplier's items reach their reorder point (order then, at the EOQ),
// when each sent PO is due, which are late, and what arrived. Click a day for the details.
type Kind = 'order' | 'late' | 'arriving' | 'arrived'
const KIND: Record<Kind, { word: string; icon: LucideIcon; tone: CalendarEvent['tone']; dot: string; meaning: string }> = {
  order: { word: 'Order', icon: ShoppingCart, tone: 'gold', dot: 'bg-gold-300', meaning: 'items reach their reorder point (create the PO that day)' },
  late: { word: 'Late', icon: AlertTriangle, tone: 'red', dot: 'bg-red-200', meaning: 'was due and hasn\'t arrived (shown on today)' },
  arriving: { word: 'Arriving', icon: Truck, tone: 'blue', dot: 'bg-blue-200', meaning: 'expected date = sent + quoted lead time' },
  arrived: { word: 'Arrived', icon: Check, tone: 'gray', dot: 'bg-zinc-300', meaning: 'received that day' },
}
const ORDER: Kind[] = ['order', 'late', 'arriving', 'arrived']
const WEEKS = 5   // last week + the next four

// One row of v_replenishment: what each bought item needs and the day it reaches its reorder point.
export type Reorder = { item_id: number; name: string; uom: string; kind: string; supplier_id: number | null; supplier_name: string | null; avg_cost: number; eoq: number | null; order_by: string | null; below_rop: boolean }
export type PoDraft = { supplierId: number; lines: { item_id: number; qty: number }[] }
type Entry = { day: string; kind: Kind; key: string; who: string; po?: Po; items?: Reorder[] }

const localDay = (ts: string) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
const total = (p: Po) => p.po_lines.reduce((s, l) => s + Number(l.qty_ordered) * Number(l.unit_cost), 0)

export function PoCalendar({ pos, reorder, day, onDay, onOpenPo, onCreatePo }: {
  pos: Po[]; reorder: Reorder[]; day: string; onDay: (d: string) => void; onOpenPo: (id: number) => void; onCreatePo: (d: PoDraft) => void
}) {
  const t = today()
  const from = weekStart(addDays(t, -7))
  const end = addDays(from, WEEKS * 7)

  // Order: one entry per supplier per day its items reach the reorder point (already there = today).
  // Arrivals: one per sent PO on its expected date (late ones move to today), one per day a PO was received.
  // Partly received POs already arrived (on time is judged by the first delivery), so they show as Arrived only.
  const entries: Entry[] = []
  const toOrder = reorder.filter((r) => r.supplier_id && r.order_by && r.order_by < end)
  for (const sid of new Set(toOrder.map((r) => r.supplier_id!))) {
    const mine = toOrder.filter((r) => r.supplier_id === sid)
    for (const d of new Set(mine.map((r) => r.order_by!))) {
      entries.push({ day: d, kind: 'order', key: `o${sid}${d}`, who: mine[0].supplier_name!, items: mine.filter((r) => r.order_by === d) })
    }
  }
  for (const p of pos) {
    if (p.status === 'sent' && p.expected_date) {
      const late = p.expected_date < t
      entries.push({ day: late ? t : p.expected_date, kind: late ? 'late' : 'arriving', key: `a${p.id}`, who: p.suppliers.name, po: p })
    }
    for (const d of new Set(p.po_receipts.map((r) => localDay(r.ts)))) {
      if (d >= from && d < end) entries.push({ day: d, kind: 'arrived', key: `r${p.id}${d}`, who: p.suppliers.name, po: p })
    }
  }
  entries.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.who.localeCompare(b.who))
  const events: CalendarEvent[] = entries.map((e) => {
    const k = KIND[e.kind]
    return { date: e.day, key: e.key, tone: k.tone, count: e.items?.length, label: <><k.icon className="mr-1 inline size-3 -translate-y-px" />{e.who}</> }
  })
  const picked = entries.filter((e) => e.day === day)

  return (
    <div className="space-y-4">
      <div>
        <CalendarGrid from={from} weeks={WEEKS} events={events} selected={day} onSelect={onDay} />
        <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-zinc-700">
          {ORDER.map((k) => (
            <span key={k}><span className={cx('mr-1.5 inline-block size-2.5 rounded-sm align-middle', KIND[k].dot)} /><b className="font-medium">{KIND[k].word}</b> = {KIND[k].meaning}</span>
          ))}
        </p>
      </div>

      <Card title={day === t ? `Today, ${date(day)}` : new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' })}>
        {picked.length === 0 ? <p className="text-sm text-zinc-600">Nothing to order and nothing due or received this day.</p> : (
          <ul className="divide-y divide-zinc-100">
            {picked.map((e) => <DayRow key={e.key} e={e} onOpenPo={onOpenPo} onCreatePo={onCreatePo} />)}
          </ul>
        )}
      </Card>
    </div>
  )
}

function DayRow({ e, onOpenPo, onCreatePo }: { e: Entry; onOpenPo: (id: number) => void; onCreatePo: (d: PoDraft) => void }) {
  const k = KIND[e.kind]
  let detail: ReactNode, action: ReactNode
  if (e.kind === 'order') {
    const lines = e.items!.map((r) => ({ item_id: r.item_id, qty: Number(r.eoq ?? 0) }))
    detail = `EOQ: ${e.items!.map((r) => `${qty(Number(r.eoq ?? 0), r.uom)} ${r.name}`).join(' · ')}`
    action = <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => onCreatePo({ supplierId: e.items![0].supplier_id!, lines })}><ShoppingCart className="size-3.5" />Create PO</Button>
  } else {
    const p = e.po!
    detail = `${docNo('purchase_order', p.id)} · ${p.po_lines.length} ${p.po_lines.length === 1 ? 'item' : 'items'} · ${money(total(p))}${e.kind === 'late' ? ` · was due ${date(p.expected_date)}` : ''}`
    action = <Button size="sm" className="shrink-0" onClick={() => onOpenPo(p.id)}>Open</Button>
  }
  return (
    <li className="flex items-center justify-between gap-3 py-2.5">
      <span className="flex min-w-0 items-start gap-2.5">
        <span className={cx('mt-0.5 grid size-6 shrink-0 place-items-center rounded', k.dot)}><k.icon className="size-3.5 text-zinc-800" /></span>
        <span className="min-w-0">
          <span className="text-sm font-medium">{k.word}: {e.who}</span>
          <span className="block text-xs text-zinc-600">{detail}</span>
        </span>
      </span>
      {action}
    </li>
  )
}
