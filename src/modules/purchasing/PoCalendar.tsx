import { AlertTriangle, Check, Truck, type LucideIcon } from 'lucide-react'
import { addDays, date, docNo, money, today, weekStart } from '../../lib/format'
import { CalendarGrid, type CalendarEvent } from '../../components/CalendarGrid'
import { Button, Card, cx } from '../../components/ui'
import type { Po } from './PurchasingPage'

// The arrivals calendar: when each PO we sent is due, which are late, and what arrived.
// When to ORDER lives on the Replenishment calendar, so it is not repeated here.
type Kind = 'arriving' | 'late' | 'arrived'
const KIND: Record<Kind, { word: string; icon: LucideIcon; tone: CalendarEvent['tone']; dot: string; meaning: string }> = {
  late: { word: 'Late', icon: AlertTriangle, tone: 'red', dot: 'bg-red-200', meaning: 'was due and hasn\'t arrived (shown on today)' },
  arriving: { word: 'Arriving', icon: Truck, tone: 'blue', dot: 'bg-blue-200', meaning: 'expected date = sent + quoted lead time' },
  arrived: { word: 'Arrived', icon: Check, tone: 'gray', dot: 'bg-zinc-300', meaning: 'received that day' },
}
const ORDER: Kind[] = ['late', 'arriving', 'arrived']
const WEEKS = 5   // last week + the next four

type Entry = { day: string; kind: Kind; key: string; po: Po }

const localDay = (ts: string) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
const total = (p: Po) => p.po_lines.reduce((s, l) => s + Number(l.qty_ordered) * Number(l.unit_cost), 0)

export function PoCalendar({ pos, day, onDay, onOpenPo }: { pos: Po[]; day: string; onDay: (d: string) => void; onOpenPo: (id: number) => void }) {
  const t = today()
  const from = weekStart(addDays(t, -7))
  const end = addDays(from, WEEKS * 7)

  // One entry per sent PO on its expected date (late ones move to today), and one per day a PO was received.
  // Partly received POs already arrived (on time is judged by the first delivery), so they show as Arrived only.
  const entries: Entry[] = []
  for (const p of pos) {
    if (p.status === 'sent' && p.expected_date) {
      const late = p.expected_date < t
      entries.push({ day: late ? t : p.expected_date, kind: late ? 'late' : 'arriving', key: `a${p.id}`, po: p })
    }
    for (const d of new Set(p.po_receipts.map((r) => localDay(r.ts)))) {
      if (d >= from && d < end) entries.push({ day: d, kind: 'arrived', key: `r${p.id}${d}`, po: p })
    }
  }
  entries.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.po.suppliers.name.localeCompare(b.po.suppliers.name))
  const events: CalendarEvent[] = entries.map((e) => {
    const k = KIND[e.kind]
    return { date: e.day, key: e.key, tone: k.tone, label: <><k.icon className="mr-1 inline size-3 -translate-y-px" />{e.po.suppliers.name}</> }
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
        {picked.length === 0 ? <p className="text-sm text-zinc-600">Nothing due or received this day.</p> : (
          <ul className="divide-y divide-zinc-100">
            {picked.map((e) => {
              const k = KIND[e.kind], p = e.po
              return (
                <li key={e.key} className="flex items-center justify-between gap-3 py-2.5">
                  <span className="flex min-w-0 items-start gap-2.5">
                    <span className={cx('mt-0.5 grid size-6 shrink-0 place-items-center rounded', k.dot)}><k.icon className="size-3.5 text-zinc-800" /></span>
                    <span className="min-w-0">
                      <span className="text-sm font-medium">{k.word}: {p.suppliers.name}</span>
                      <span className="block text-xs text-zinc-600">
                        {docNo('purchase_order', p.id)} · {p.po_lines.length} {p.po_lines.length === 1 ? 'item' : 'items'} · {money(total(p))}{e.kind === 'late' && ` · was due ${date(p.expected_date)}`}
                      </span>
                    </span>
                  </span>
                  <Button size="sm" className="shrink-0" onClick={() => onOpenPo(p.id)}>Open</Button>
                </li>
              )
            })}
          </ul>
        )}
      </Card>
    </div>
  )
}
