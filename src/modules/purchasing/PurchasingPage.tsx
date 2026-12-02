import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertTriangle, Check, FileText, Mail, PackageCheck, Plus, Printer, Send, ShoppingCart, Wallet, X } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { findByCode, useItems, useLocations, useOutOfStock, useSuppliers, type OutOfStock } from '../../lib/queries'
import { addDays, date, dateTime, docNo, money, qty, today } from '../../lib/format'
import { useAuth } from '../../lib/auth'
import { useToast } from '../../lib/toast'
import { DataTable, type Column } from '../../components/DataTable'
import { printArea } from '../../components/Receipt'
import { ScanInput } from '../../components/ScanInput'
import { useQtyPrompt } from '../../components/QtyPrompt'
import { PoCalendar, type PoDraft, type Suggestion } from './PoCalendar'
import { makes, useMrpPlan } from '../mrp/useMrpPlan'
import { Badge, Button, Card, Drawer, ErrorNote, Field, Input, Modal, PageHeader, Select, Spinner, cx, type Tone } from '../../components/ui'
import { useLinkedId } from '../../lib/links'

type PoLine = { id: number; item_id: number; qty_ordered: number; qty_received: number; unit_cost: number; items: { name: string; sku: string; uom: string; barcode: string } }
type Bill = { id: number; amount: number; bill_date: string; due_date: string; paid_at: string | null }
export type Po = {
  id: number; status: 'draft' | 'sent' | 'partial' | 'received' | 'closed' | 'cancelled'
  created_at: string; sent_at: string | null; expected_date: string | null; lead_time_quoted: number | null; closed_at: string | null
  location_id: number; supplier_id: number
  suppliers: { name: string; email: string | null; contact_name: string | null; payment_terms: string; address: string | null }
  locations: { name: string; address: string | null }
  po_lines: PoLine[]; po_receipts: { id: number; ts: string; location_id: number }[]; supplier_bills: Bill[]
}

const PO_STATUS: Record<Po['status'], { label: string; tone: Tone }> = {
  draft: { label: 'Draft', tone: 'gray' },
  sent: { label: 'Order sent', tone: 'yellow' },
  partial: { label: 'Partly received', tone: 'blue' },
  received: { label: 'Received', tone: 'blue' },
  closed: { label: 'Closed', tone: 'green' },
  cancelled: { label: 'Cancelled', tone: 'gray' },
}
const TABS = [
  { key: 'open', label: 'Open', match: (s: Po['status']) => s === 'draft' || s === 'sent' || s === 'partial' },
  { key: 'received', label: 'Received', match: (s: Po['status']) => s === 'received' },
  { key: 'closed', label: 'Closed', match: (s: Po['status']) => s === 'closed' },
  { key: 'cancelled', label: 'Cancelled', match: (s: Po['status']) => s === 'cancelled' },
  { key: 'all', label: 'All', match: () => true },
]

type View = 'list' | 'calendar'
const segment = (on: boolean) => (on ? 'bg-white font-medium text-zinc-900 shadow-xs' : 'text-zinc-600 hover:text-zinc-900')

const localDay = (ts: string) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5)
const poTotal = (p: Po) => p.po_lines.reduce((s, l) => s + Number(l.qty_ordered) * Number(l.unit_cost), 0)
const firstReceipt = (p: Po) => p.po_receipts.map((r) => localDay(r.ts)).sort()[0] ?? null

// On time = first receipt on or before the expected date (sent date + quoted lead time).
function Timeliness({ po }: { po: Po }) {
  const got = firstReceipt(po)
  if (!po.expected_date) return <span className="text-zinc-500">—</span>
  if (got) {
    const late = daysBetween(po.expected_date, got)
    return late <= 0 ? <Badge tone="green">On time</Badge> : <Badge tone="red">{late} day{late === 1 ? '' : 's'} late</Badge>
  }
  if (po.status === 'cancelled') return <span className="text-zinc-500">—</span>
  const overdue = daysBetween(po.expected_date, today())
  return overdue > 0 ? <Badge tone="red">Overdue {overdue}d</Badge> : <span className="text-xs text-zinc-600">Due in {-overdue}d</span>
}

function usePurchaseOrders() {
  return useQuery({
    queryKey: ['purchase_orders', 'list'],
    queryFn: () => must(supabase.from('purchase_orders')
      .select('id, status, created_at, sent_at, expected_date, lead_time_quoted, closed_at, location_id, supplier_id, suppliers(name, email, contact_name, payment_terms, address), locations(name, address), po_lines(id, item_id, qty_ordered, qty_received, unit_cost, items(name, sku, uom, barcode)), po_receipts(id, ts, location_id), supplier_bills(id, amount, bill_date, due_date, paid_at)')
      .order('id', { ascending: false })) as unknown as Promise<Po[]>,
  })
}

// Suggested PO lines from the two planning methods, split the textbook way:
// resale items (independent demand) by the reorder point, ingredients and packaging (dependent demand) by MRP.
type Reorder = { item_id: number; name: string; uom: string; supplier_id: number | null; supplier_name: string | null; eoq: number | null; order_by: string | null }
function useSuggestions() {
  const rop = useQuery({
    queryKey: ['stock', 'replenishment', 'purchasing'],
    queryFn: () => must(supabase.from('v_replenishment').select('item_id, name, uom, supplier_id, supplier_name, eoq, order_by').eq('kind', 'resale')) as Promise<Reorder[]>,
  })
  const mrp = useMrpPlan(6)
  const t = today()
  const out: Suggestion[] = []
  for (const r of rop.data ?? []) {
    if (r.supplier_id && r.order_by && Number(r.eoq) > 0) out.push({ item_id: r.item_id, name: r.name, uom: r.uom, supplier_id: r.supplier_id, supplier_name: r.supplier_name ?? '', qty: Number(r.eoq), day: r.order_by, source: 'ROP' })
  }
  for (const id of mrp.plan?.order ?? []) {
    const rec = mrp.plan!.records.get(id)!
    if (rec.item.kind !== 'component' || makes(rec.item) || !rec.item.supplierId) continue
    for (const o of rec.orders) {
      const day = o.pastDue ? t : o.orderBy
      const same = out.find((x) => x.source === 'MRP' && x.item_id === id && x.day === day)
      if (same) same.qty = Math.round((same.qty + o.qty) * 1000) / 1000
      else out.push({ item_id: id, name: rec.item.name, uom: rec.item.uom, supplier_id: rec.item.supplierId, supplier_name: rec.item.supplierName ?? '', qty: o.qty, day, source: 'MRP' })
    }
  }
  out.sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name))
  return { data: out, isLoading: rop.isLoading || mrp.isLoading, error: rop.error ?? mrp.error }
}

export function PurchasingPage() {
  const [tab, setTab] = useState('open')
  const [open, setOpen] = useState<number | null>(useLinkedId())
  const [creating, setCreating] = useState(false)
  const [view, setView] = useState<View>('calendar')
  const [day, setDay] = useState(today())
  const [draft, setDraft] = useState<PoDraft | null>(null)
  const suggestions = useSuggestions()
  const out = useOutOfStock()
  const pos = usePurchaseOrders()
  const match = TABS.find((t) => t.key === tab)!.match
  const rows = (pos.data ?? []).filter((p) => match(p.status))

  const columns: Column<Po>[] = [
    { key: 'id', header: 'PO', render: (p) => <span className="font-medium">{docNo('purchase_order', p.id)}</span> },
    { key: 'supplier', header: 'Supplier', value: (p) => p.suppliers.name, render: (p) => p.suppliers.name },
    { key: 'location', header: 'Receive at', value: (p) => p.locations.name, render: (p) => p.locations.name },
    { key: 'sent_at', header: 'Sent', render: (p) => (p.sent_at ? date(localDay(p.sent_at)) : <span className="text-zinc-500">—</span>) },
    { key: 'expected_date', header: 'Expected', render: (p) => date(p.expected_date) },
    { key: 'received', header: 'Received', value: (p) => firstReceipt(p), render: (p) => (firstReceipt(p) ? date(firstReceipt(p)) : <span className="text-zinc-500">—</span>) },
    { key: 'timely', header: 'On time?', value: (p) => (firstReceipt(p) && p.expected_date ? daysBetween(p.expected_date, firstReceipt(p)!) : null), render: (p) => <Timeliness po={p} /> },
    { key: 'total', header: 'Total', align: 'right', value: poTotal, render: (p) => money(poTotal(p)) },
    { key: 'status', header: 'Status', render: (p) => <Badge tone={PO_STATUS[p.status].tone}>{PO_STATUS[p.status].label}</Badge> },
  ]

  return (
    <>
      <PageHeader title="Purchase orders"
        description="Every PO in one place: what to order, what's on the way, what arrived. Order sent → Received → Closed; expected date = date sent + the supplier's quoted lead time."
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus className="size-4" />New purchase order</Button>} />
      <ErrorNote error={pos.error ?? suggestions.error} />
      <OutOfStockCard items={out.data ?? []} pos={pos.data ?? []} suggestions={suggestions.data} onCreatePo={setDraft} onOpenPo={setOpen} />
      <Suggested suggestions={suggestions.data} onCreatePo={setDraft} />
      <div className="mb-3 flex items-end gap-1 border-b border-zinc-200">
        {view === 'list' && TABS.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === t.key ? 'border-gold-500 font-medium text-zinc-900' : 'border-transparent text-zinc-600 hover:text-zinc-800')}>
            {t.label} <span className="text-xs text-zinc-500">{(pos.data ?? []).filter((p) => t.match(p.status)).length}</span>
          </button>
        ))}
        <div role="group" aria-label="View" className="mb-1.5 ml-auto inline-flex rounded-md bg-zinc-100 p-0.5 text-sm">
          {([['calendar', 'Calendar'], ['list', 'List']] as [View, string][]).map(([v, label]) => (
            <button key={v} onClick={() => setView(v)} aria-pressed={view === v} className={cx('whitespace-nowrap rounded px-3 py-1.5', segment(view === v))}>{label}</button>
          ))}
        </div>
      </div>
      {pos.isLoading ? <Spinner /> : view === 'calendar' ? (
        <PoCalendar pos={pos.data ?? []} suggestions={suggestions.data} day={day} onDay={setDay} onOpenPo={setOpen} onCreatePo={setDraft} />
      ) : (
        <DataTable rows={rows} columns={columns} rowKey={(p) => p.id} onRowClick={(p) => setOpen(p.id)} search dense searchPlaceholder="Search POs, suppliers…" />
      )}
      {open != null && <PoDrawer po={pos.data?.find((p) => p.id === open)} onClose={() => setOpen(null)} />}
      <NewPoModal open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setTab('open'); setOpen(id) }} />
      {draft && <NewPoModal key={draft.supplierId} open initial={draft} onClose={() => setDraft(null)} onCreated={(id) => { setDraft(null); setView('list'); setTab('open'); setOpen(id) }} />}
    </>
  )
}

// Suggested POs due today: resale items at their reorder point (EOQ) and ingredients/packaging MRP says
// to order now, one PO per supplier. Later ones are on the calendar.
// Out of stock, split three ways (see useOutOfStock), worst first:
//   PO late (red):         Open PO to chase it, or Close short & reorder (the late PO closes, a new PO opens), or Order more now
//   nothing on order (red): Order N now (MRP's next planned quantity for ingredients/packaging, the EOQ for resale)
//   on order, on time (amber): Open PO only; we just wait
function OutOfStockCard({ items, pos, suggestions, onCreatePo, onOpenPo }: { items: OutOfStock[]; pos: Po[]; suggestions: Suggestion[]; onCreatePo: (d: PoDraft) => void; onOpenPo: (id: number) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [confirming, setConfirming] = useState<number | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  if (!items.length) return null
  // Close the late PO(s) short with the existing functions (partly received → close; nothing received → cancel), then open the new PO.
  async function closeAndReorder(i: OutOfStock, n: number) {
    setBusy(i.item_id)
    try {
      for (const o of i.open) await rpc(o.status === 'partial' ? 'close_purchase_order' : 'cancel_purchase_order', { p_po_id: o.po_id })
      await qc.invalidateQueries()
      toast(`${i.open.map((o) => docNo('purchase_order', o.po_id)).join(', ')} closed short`)
      if (i.supplier_id && n > 0) onCreatePo({ supplierId: i.supplier_id, lines: [{ item_id: i.item_id, qty: n }] })
    } catch (e) { toast(e instanceof Error ? e.message : 'That didn\'t work', 'error') } finally { setBusy(null); setConfirming(null) }
  }
  return (
    <Card className="mb-4 border-red-300 ring-1 ring-red-200"
      title={<span className="flex items-center gap-2 text-red-700"><AlertTriangle className="size-4" />Out of stock</span>}
      actions={<span className="text-xs text-zinc-600">Late POs first, then nothing on order, then on order</span>}>
      <ul className="divide-y divide-zinc-100 text-sm">
        {items.map((i) => {
          const n = suggestions.find((s) => s.item_id === i.item_id)?.qty ?? Number(i.eoq ?? 0)
          const where = i.kind === 'component' ? 'at the warehouse' : 'at every location'
          const order = (label: string, small = false) => i.supplier_id && n > 0 && (
            <Button size="sm" variant={small ? 'ghost' : 'primary'} className="shrink-0 whitespace-nowrap" onClick={() => onCreatePo({ supplierId: i.supplier_id!, lines: [{ item_id: i.item_id, qty: n }] })}>
              {!small && <ShoppingCart className="size-3.5" />}{label}
            </Button>
          )
          const openPo = (id: number) => <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => onOpenPo(id)}>Open {docNo('purchase_order', id)}</Button>
          const other = (o: OutOfStock['open'][number]) => pos.find((p) => p.id === o.po_id)?.po_lines.some((l) => l.item_id !== i.item_id)
          return (
            <li key={i.item_id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
              <span className="flex min-w-0 items-start gap-2">
                <span className={cx('mt-1.5 size-2 shrink-0 rounded-full', i.state === 'on_order' ? 'bg-gold-500' : 'bg-red-600')} />
                <span className="min-w-0">
                  <span className="font-medium">{i.name}</span> <span className="text-zinc-600">· 0 {i.uom === 'lb' ? 'lb ' : ''}{where} · {i.supplier_name ?? 'no supplier'}</span>
                  <span className={cx('block text-xs', i.state === 'on_order' ? 'text-gold-800' : 'text-red-700')}>
                    Out of stock · {i.state === 'none' ? 'nothing on order'
                      : i.state === 'on_order' ? i.open.filter((o) => !o.late).map((o) => `on order: ${qty(o.left, i.uom)} on ${docNo('purchase_order', o.po_id)}, due ${date(o.expected_date!).replace(/, \d{4}$/, '')}`).join(' · ') + '. Nothing to do but wait.'
                      : i.open.map((o) => `${docNo('purchase_order', o.po_id)} is ${o.late} days late (${qty(o.left, i.uom)} still open)`).join(' · ') + '. Chase it, or close it short and reorder.'}
                  </span>
                  {confirming === i.item_id && (
                    <span className="block text-xs text-zinc-700">
                      Closes {i.open.map((o) => docNo('purchase_order', o.po_id)).join(', ')} short{i.open.some(other) ? ' (its other lines stop too)' : ''}; what's still open won't come. Then a new PO for {qty(n, i.uom)} opens.
                    </span>
                  )}
                </span>
              </span>
              <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                {i.state === 'none' && order(`Order ${qty(n, i.uom)} now`)}
                {i.state === 'on_order' && openPo(i.open.find((o) => !o.late)!.po_id)}
                {i.state === 'late' && <>
                  {openPo(i.open[0].po_id)}
                  {confirming === i.item_id
                    ? <><Button size="sm" variant="primary" busy={busy === i.item_id} onClick={() => closeAndReorder(i, n)}>Yes, close short &amp; reorder</Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button></>
                    : <Button size="sm" variant="primary" className="whitespace-nowrap" onClick={() => setConfirming(i.item_id)}>Close short &amp; reorder</Button>}
                  {order('Order more now', true)}
                </>}
              </span>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

function Suggested({ suggestions, onCreatePo }: { suggestions: Suggestion[]; onCreatePo: (d: PoDraft) => void }) {
  const t = today()
  const due = suggestions.filter((r) => r.day <= t)
  const bySupplier = new Map<number, Suggestion[]>()
  for (const r of due) bySupplier.set(r.supplier_id, [...(bySupplier.get(r.supplier_id) ?? []), r])
  const next = suggestions.find((r) => r.day > t)
  return (
    <Card className="mb-4" title="Suggested POs"
      actions={<span className="flex gap-3 text-xs font-medium"><Link to="/replenishment" className="text-gold-800 hover:underline">Reorder point math</Link><Link to="/mrp" className="text-gold-800 hover:underline">MRP</Link></span>}>
      {bySupplier.size === 0 ? (
        <p className="text-sm text-zinc-600">Nothing to order today.{next && ` Next: ${next.supplier_name} on ${date(next.day)} (see the calendar).`}</p>
      ) : (
        <>
          <p className="mb-3 text-xs text-zinc-600">Resale items at their reorder point (order the EOQ) and ingredients or packaging MRP needs ordered now.</p>
          <ul className="grid gap-x-6 gap-y-3 text-sm md:grid-cols-2">
            {[...bySupplier].map(([sid, list]) => (
              <li key={sid} className="flex items-center justify-between gap-2">
                <span className="min-w-0"><span className="font-medium">{list[0].supplier_name}</span><span className="block truncate text-xs text-zinc-600">{list.map((r) => `${qty(r.qty, r.uom)} ${r.name} (${r.source === 'ROP' ? 'EOQ' : 'MRP'})`).join(', ')}</span></span>
                <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => onCreatePo({ supplierId: sid, lines: list.map((r) => ({ item_id: r.item_id, qty: r.qty })) })}><ShoppingCart className="size-3.5" />Create PO</Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  )
}

function PoDrawer({ po, onClose }: { po: Po | undefined; onClose: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { profile } = useAuth()
  const { data: locations } = useLocations()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [receiving, setReceiving] = useState(false)
  const [doc, setDoc] = useState(false)
  if (!po) return null

  async function act(key: string, fn: string, args: Record<string, unknown>, done: string) {
    setBusy(key); setError(null)
    try { await rpc(fn, args); await qc.invalidateQueries(); toast(done) } catch (e) { setError(e) } finally { setBusy(null) }
  }
  const steps = ['sent', 'received', 'closed'] as const
  const reached = po.status === 'draft' ? -1 : po.status === 'sent' ? 0 : po.status === 'partial' || po.status === 'received' ? 1 : 2
  const got = firstReceipt(po)
  const nothingReceived = po.po_lines.every((l) => Number(l.qty_received) === 0)

  return (
    <Drawer open onClose={onClose} title={`${docNo('purchase_order', po.id)} · ${po.suppliers.name}`}
      subtitle={<>Receive at {po.locations.name} · created {dateTime(po.created_at)}</>}>
      <ol className="mb-5 flex items-center gap-2 text-xs">
        {po.status === 'cancelled' ? <Badge tone="gray">Cancelled {po.closed_at && dateTime(po.closed_at)}</Badge>
          : po.status === 'draft' ? <Badge tone="gray">Draft: not sent yet</Badge>
          : steps.map((s, i) => (
            <li key={s} className="flex items-center gap-2">
              <span className={cx('flex size-5 items-center justify-center rounded-full text-[10px] font-bold', i <= reached ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-600')}>{i + 1}</span>
              <span className={i <= reached ? 'font-medium' : 'text-zinc-600'}>{s === 'sent' ? 'Order sent' : s === 'received' ? (po.status === 'partial' ? 'Partly received' : 'Received') : 'Closed'}</span>
              {i < 2 && <span className="h-px w-6 bg-zinc-300" />}
            </li>
          ))}
      </ol>

      {po.sent_at && (
        <dl className="mb-5 grid grid-cols-3 gap-3 rounded-md bg-zinc-50 p-3 text-sm">
          <div><dt className="text-xs text-zinc-600">Sent</dt><dd className="font-medium">{date(localDay(po.sent_at))}</dd></div>
          <div><dt className="text-xs text-zinc-600">Expected (+{po.lead_time_quoted} days quoted)</dt><dd className="font-medium">{date(po.expected_date)}</dd></div>
          <div><dt className="text-xs text-zinc-600">First received</dt><dd className="flex flex-wrap items-center gap-1.5 font-medium">{got ? date(got) : '—'} <Timeliness po={po} /></dd></div>
        </dl>
      )}

      <table className="w-full text-sm">
        <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-600">
          <th className="py-1.5">Item</th><th className="text-right">Ordered</th><th className="text-right">Received</th><th className="text-right">Unit cost</th><th className="text-right">Total</th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-100">
          {po.po_lines.map((l) => (
            <tr key={l.id}>
              <td className="py-2">{l.items.name}<span className="block text-xs text-zinc-500">{l.items.sku}</span></td>
              <td className="num text-right">{qty(Number(l.qty_ordered), l.items.uom)}</td>
              <td className={cx('num text-right', Number(l.qty_received) < Number(l.qty_ordered) && po.status !== 'sent' && 'text-red-700')}>{qty(Number(l.qty_received), l.items.uom)}</td>
              <td className="num text-right">{money(Number(l.unit_cost))}</td>
              <td className="num text-right">{money(Number(l.qty_ordered) * Number(l.unit_cost))}</td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr className="border-t border-zinc-200 font-semibold"><td className="py-2" colSpan={4}>PO total</td><td className="num text-right">{money(poTotal(po))}</td></tr></tfoot>
      </table>

      {po.po_receipts.length > 0 && (
        <div className="mt-5">
          <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-600">Receipts</p>
          <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 text-sm">
            {po.po_receipts.map((r) => (
              <li key={r.id} className="flex justify-between px-3 py-1.5"><span>{dateTime(r.ts)}</span><span className="text-zinc-700">{locations?.find((l) => l.id === r.location_id)?.name}</span></li>
            ))}
          </ul>
        </div>
      )}

      {po.supplier_bills.length > 0 && (
        <div className="mt-5">
          <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-600">Supplier bills · {po.suppliers.payment_terms}</p>
          <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 text-sm">
            {po.supplier_bills.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="num font-medium">{money(Number(b.amount))}</span>
                <span className="text-zinc-700">billed {date(b.bill_date)} · due {date(b.due_date)}</span>
                {b.paid_at ? <Badge tone="green">Paid {date(localDay(b.paid_at))}</Badge>
                  : profile?.role === 'manager' ? (
                    <Button size="sm" busy={busy === `pay${b.id}`} onClick={() => act(`pay${b.id}`, 'pay_supplier_bill', { p_bill_id: b.id }, `Paid ${money(Number(b.amount))} to ${po.suppliers.name}`)}>
                      <Wallet className="size-3.5" />Pay{b.due_date < today() ? ' (overdue)' : ''}
                    </Button>
                  ) : <Badge tone={b.due_date < today() ? 'red' : 'yellow'}>{b.due_date < today() ? 'Overdue' : 'Unpaid'}</Badge>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-5 space-y-3">
        <ErrorNote error={error} />
        <div className="flex flex-wrap gap-2">
          {po.status === 'draft' && (
            <Button variant="primary" busy={busy === 'send'} onClick={() => act('send', 'send_purchase_order', { p_po_id: po.id }, `${docNo('purchase_order', po.id)} sent to ${po.suppliers.name}`)}>
              <Send className="size-4" />Send to supplier
            </Button>
          )}
          {(po.status === 'sent' || po.status === 'partial') && (
            <Button variant="primary" onClick={() => setReceiving(true)}><PackageCheck className="size-4" />Receive items</Button>
          )}
          {(po.status === 'partial' || po.status === 'received') && (
            <Button busy={busy === 'close'} onClick={() => act('close', 'close_purchase_order', { p_po_id: po.id }, `${docNo('purchase_order', po.id)} closed`)}>
              <Check className="size-4" />{po.status === 'partial' ? 'Close short' : 'Close PO'}
            </Button>
          )}
          {po.status !== 'draft' && <Button onClick={() => setDoc(true)}><FileText className="size-4" />PO document</Button>}
          {(po.status === 'draft' || (po.status === 'sent' && nothingReceived)) && (
            <Button variant="ghost" busy={busy === 'cancel'} onClick={() => act('cancel', 'cancel_purchase_order', { p_po_id: po.id }, 'PO cancelled')}><X className="size-4" />Cancel PO</Button>
          )}
        </div>
      </div>
      {receiving && <ReceiveModal po={po} onClose={() => setReceiving(false)} />}
      {doc && <PoDocument po={po} onClose={() => setDoc(false)} />}
    </Drawer>
  )
}

// Scan to receive: each scan of a label adds 1 to that line; quantities can also be typed.
function ReceiveModal({ po, onClose }: { po: Po; onClose: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: locations } = useLocations()
  const open = (l: PoLine) => Number(l.qty_ordered) - Number(l.qty_received)
  const [loc, setLoc] = useState(String(po.location_id))
  const [counts, setCounts] = useState<Record<number, string>>({})
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const openLines = po.po_lines.filter((l) => open(l) > 0)
  const lateBy = po.expected_date ? daysBetween(po.expected_date, today()) : 0

  const qtyPrompt = useQtyPrompt((code) => onScan(code))
  // Scan → how many of this item are in front of you (up to what's still open) → counted in.
  function onScan(code: string) {
    const line = findByCode(openLines.map((l) => ({ ...l.items, line: l })), code)?.line
    if (!line) { setMsg({ ok: false, text: `${code} is not on this PO` }); return }
    const counted = Number(counts[line.id] || 0)
    const left = open(line) - counted
    if (left <= 0) { setMsg({ ok: false, text: `${line.items.name}: all ${qty(open(line))} already counted` }); return }
    qtyPrompt.ask({
      title: line.items.name, detail: `${qty(counted)} counted so far · ${qty(left, line.items.uom)} still open`, max: left, confirm: 'Count in',
      onConfirm: (n) => {
        setCounts((c) => ({ ...c, [line.id]: String(Math.min(open(line), Number(c[line.id] || 0) + n)) }))
        setMsg({ ok: true, text: `${line.items.name}: counted ${qty(n)} more` })
      },
    })
  }
  async function save() {
    setBusy(true); setError(null)
    try {
      const lines = openLines.filter((l) => Number(counts[l.id]) > 0).map((l) => ({ po_line_id: l.id, qty: Number(counts[l.id]) }))
      await rpc('receive_purchase_order', { p_po_id: po.id, p_lines: lines, p_location_id: Number(loc) })
      await qc.invalidateQueries()
      toast(`Received into ${locations?.find((l) => l.id === Number(loc))?.name}: stock, average cost and the supplier bill updated`)
      onClose()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }
  const any = openLines.some((l) => Number(counts[l.id]) > 0)

  return (
    <Modal open onClose={onClose} title={`Receive ${docNo('purchase_order', po.id)}`} wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!any} onClick={save}><PackageCheck className="size-4" />Receive</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Receive into">
          <Select value={loc} onChange={(e) => setLoc(e.target.value)}>
            {(locations ?? []).filter((l) => l.kind !== 'hold').map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
        <Field label="Arrival vs expected">
          <p className={cx('flex h-9 items-center text-sm font-medium', lateBy > 0 ? 'text-red-700' : 'text-green-700')}>
            Expected {date(po.expected_date)} · today is {lateBy > 0 ? `${lateBy} day${lateBy === 1 ? '' : 's'} late` : 'on time'}
          </p>
        </Field>
        <div className="sm:col-span-2">
          <ScanInput onScan={onScan} autoFocus continuous placeholder="Scan an item label to count it in" />
          {msg && <p className={cx('mt-1.5 text-sm', msg.ok ? 'text-green-700' : 'text-red-700')}>{msg.text}</p>}
        </div>
      </div>
      <table className="mt-4 w-full text-sm">
        <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-600"><th className="py-1.5">Item</th><th className="text-right">Ordered</th><th className="text-right">Already in</th><th className="text-right">Still open</th><th className="w-28 pl-3">Receiving now</th></tr></thead>
        <tbody className="divide-y divide-zinc-100">
          {openLines.map((l) => (
            <tr key={l.id}>
              <td className="py-2">{l.items.name}<span className="block text-xs text-zinc-500">{l.items.sku}</span></td>
              <td className="num text-right">{qty(Number(l.qty_ordered))}</td>
              <td className="num text-right">{qty(Number(l.qty_received))}</td>
              <td className="num text-right">{qty(open(l))}</td>
              <td className="pl-3"><Input type="number" min="0" max={open(l)} step="any" value={counts[l.id] ?? ''} placeholder="0" onChange={(e) => setCounts((c) => ({ ...c, [l.id]: e.target.value }))} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex items-center justify-between">
        <Button size="sm" variant="ghost" onClick={() => setCounts(Object.fromEntries(openLines.map((l) => [l.id, String(open(l))])))}>Fill in everything still open</Button>
        <span className="text-xs text-zinc-600">Receiving less than ordered leaves the PO partly received.</span>
      </div>
      <div className="mt-3"><ErrorNote error={error} /></div>
      {qtyPrompt.prompt}
    </Modal>
  )
}

// The PO as the supplier sees it: print it, or send it as an email.
function PoDocument({ po, onClose }: { po: Po; onClose: () => void }) {
  const no = docNo('purchase_order', po.id)
  const body = [
    `Hello ${po.suppliers.contact_name ?? ''},`.trim(), '',
    `Please supply the following on purchase order ${no}:`, '',
    ...po.po_lines.map((l) => `• ${qty(Number(l.qty_ordered), l.items.uom)} × ${l.items.name} (${l.items.sku}) @ ${money(Number(l.unit_cost))}`), '',
    `Total: ${money(poTotal(po))}`, `Deliver to: ${po.locations.name}${po.locations.address ? `, ${po.locations.address}` : ''}`,
    `Expected by: ${date(po.expected_date)} · Terms: ${po.suppliers.payment_terms}`, '', 'Thank you,', 'The Snuggly Duckling',
  ].join('\n')
  const mailto = `mailto:${po.suppliers.email ?? ''}?subject=${encodeURIComponent(`Purchase order ${no} from The Snuggly Duckling`)}&body=${encodeURIComponent(body)}`
  return (
    <Modal open onClose={onClose} title={`Purchase order ${no}`} wide
      footer={<><Button onClick={printArea}><Printer className="size-4" />Print</Button><a href={mailto}><Button variant="primary" tabIndex={-1}><Mail className="size-4" />Email {po.suppliers.email}</Button></a></>}>
      <div className="print-area space-y-4 bg-white p-2 text-sm">
        <div className="flex justify-between">
          <div><p className="text-lg font-bold">The Snuggly Duckling</p><p className="text-zinc-700">Snacks · Provo & Orem</p></div>
          <div className="text-right"><p className="text-lg font-bold">PURCHASE ORDER</p><p className="font-mono">{no}</p></div>
        </div>
        <div className="grid grid-cols-3 gap-4">
          <div><p className="text-xs text-zinc-600">Supplier</p><p className="font-medium">{po.suppliers.name}</p><p className="text-zinc-700">{po.suppliers.contact_name}<br />{po.suppliers.address}<br />{po.suppliers.email}</p></div>
          <div><p className="text-xs text-zinc-600">Ship to</p><p className="font-medium">{po.locations.name}</p><p className="text-zinc-700">{po.locations.address}</p></div>
          <div><p className="text-xs text-zinc-600">Dates & terms</p><p>Ordered {po.sent_at ? date(localDay(po.sent_at)) : '—'}</p><p>Expected {date(po.expected_date)}</p><p>Terms {po.suppliers.payment_terms}</p></div>
        </div>
        <table className="w-full">
          <thead><tr className="border-b border-zinc-300 text-left text-xs text-zinc-600"><th className="py-1">SKU</th><th>Item</th><th className="text-right">Qty</th><th className="text-right">Unit cost</th><th className="text-right">Amount</th></tr></thead>
          <tbody>{po.po_lines.map((l) => (
            <tr key={l.id} className="border-b border-zinc-100"><td className="py-1 font-mono text-xs">{l.items.sku}</td><td>{l.items.name}</td><td className="num text-right">{qty(Number(l.qty_ordered), l.items.uom)}</td><td className="num text-right">{money(Number(l.unit_cost))}</td><td className="num text-right">{money(Number(l.qty_ordered) * Number(l.unit_cost))}</td></tr>
          ))}</tbody>
          <tfoot><tr className="font-semibold"><td className="py-1.5" colSpan={4}>Total</td><td className="num text-right">{money(poTotal(po))}</td></tr></tfoot>
        </table>
      </div>
    </Modal>
  )
}

type DraftLine = { item_id: string; qty: string }

// Also opened from a suggested PO with the supplier and lines filled in.
export function NewPoModal({ open, onClose, onCreated, initial }: {
  open: boolean; onClose: () => void; onCreated: (id: number) => void
  initial?: { supplierId: number; lines: { item_id: number; qty: number }[] }
}) {
  const { data: suppliers } = useSuppliers()
  const { data: locations } = useLocations()
  const { data: items } = useItems()
  const qc = useQueryClient()
  const toast = useToast()
  const warehouse = locations?.find((l) => l.kind === 'warehouse')?.id
  const [supplier, setSupplier] = useState(initial ? String(initial.supplierId) : '')
  const [location, setLocation] = useState('')
  const [lines, setLines] = useState<DraftLine[]>(initial ? initial.lines.map((l) => ({ item_id: String(l.item_id), qty: String(l.qty) })) : [{ item_id: '', qty: '' }])
  const [busy, setBusy] = useState<'draft' | 'send' | null>(null)
  const [error, setError] = useState<unknown>(null)
  const sup = suppliers?.find((s) => s.id === Number(supplier))
  // Only the items this supplier supplies can go on its PO (the database enforces it too).
  const fromSupplier = (items ?? []).filter((i) => i.active && (i.kind === 'resale' || i.kind === 'component') && i.supplier_id === Number(supplier))
  const valid = lines.filter((l) => l.item_id && Number(l.qty) > 0)
  const set = (i: number, k: keyof DraftLine, v: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)))
  const loc = location || String(warehouse ?? '')

  async function save(send: boolean) {
    setBusy(send ? 'send' : 'draft'); setError(null)
    try {
      const id = await rpc<number>('create_purchase_order', {
        p_supplier_id: Number(supplier), p_location_id: Number(loc), p_send: send,
        p_lines: valid.map((l) => ({ item_id: Number(l.item_id), qty: Number(l.qty) })),
      })
      await qc.invalidateQueries()
      toast(send ? `${docNo('purchase_order', id)} sent to ${sup?.name}` : `${docNo('purchase_order', id)} saved as a draft`)
      setLines([{ item_id: '', qty: '' }]); setSupplier('')
      onCreated(id)
    } catch (e) { setError(e) } finally { setBusy(null) }
  }

  return (
    <Modal open={open} onClose={onClose} title="New purchase order" wide
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button busy={busy === 'draft'} disabled={!supplier || !valid.length} onClick={() => save(false)}>Save draft</Button>
        <Button variant="primary" busy={busy === 'send'} disabled={!supplier || !valid.length} onClick={() => save(true)}><Send className="size-4" />Send PO</Button>
      </>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Supplier">
          <Select value={supplier} onChange={(e) => {
            const next = (items ?? []).filter((i) => i.supplier_id === Number(e.target.value)).map((i) => String(i.id))
            setSupplier(e.target.value)
            setLines((ls) => { const kept = ls.filter((l) => next.includes(l.item_id)); return kept.length ? kept : [{ item_id: '', qty: '' }] })
          }}>
            <option value="">Choose…</option>
            {(suppliers ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <Field label="Receive at">
          <Select value={loc} onChange={(e) => setLocation(e.target.value)}>
            {(locations ?? []).filter((l) => l.kind !== 'hold').map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
        <Field label="Expected if sent today">
          <p className="flex h-9 items-center text-sm font-medium">{sup ? `${date(addDays(today(), sup.lead_time_days))} (+${sup.lead_time_days} days)` : '—'}</p>
        </Field>
      </div>
      <table className="mt-4 w-full text-sm">
        <thead><tr className="text-left text-xs text-zinc-600"><th className="pb-1">Item</th><th className="w-28 pb-1">Qty</th><th className="pb-1 text-right">Est. cost</th><th className="pb-1 pl-3 text-right">On hand</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => {
            const item = fromSupplier.find((x) => x.id === Number(l.item_id))
            return (
              <tr key={i}>
                <td className="py-1 pr-2">
                  <Select value={l.item_id} disabled={!supplier} onChange={(e) => set(i, 'item_id', e.target.value)}>
                    <option value="">{supplier ? `Choose a ${sup?.name} item…` : 'Choose a supplier first'}</option>
                    {fromSupplier.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </Select>
                </td>
                <td className="py-1"><Input type="number" min="0" step="any" value={l.qty} onChange={(e) => set(i, 'qty', e.target.value)} /></td>
                <td className="num py-1 text-right">{item && Number(l.qty) > 0 ? money(Number(item.avg_cost) * Number(l.qty)) : ''}</td>
                <td className="num py-1 pl-3 text-right text-zinc-700">{item ? qty(item.on_hand, item.uom) : ''}</td>
                <td className="py-1 pl-2">{lines.length > 1 && <button onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} className="text-zinc-500 hover:text-red-600" aria-label="Remove line"><X className="size-4" /></button>}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="mt-2 flex items-center justify-between">
        <Button size="sm" variant="ghost" onClick={() => setLines((ls) => [...ls, { item_id: '', qty: '' }])}><Plus className="size-3.5" />Add line</Button>
        <span className="text-xs text-zinc-600">Priced at the last price paid.</span>
      </div>
      <div className="mt-3"><ErrorNote error={error} /></div>
    </Modal>
  )
}
