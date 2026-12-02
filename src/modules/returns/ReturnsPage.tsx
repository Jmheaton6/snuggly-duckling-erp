import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ArrowLeftRight, PackageX, RotateCcw, Search, Trash2, Undo2, X } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { findByCode, useCustomers, useItems, useLocations, useSettings } from '../../lib/queries'
import { addDays, date, dateTime, docNo, money, qty, today } from '../../lib/format'
import { useToast } from '../../lib/toast'
import { useAuth } from '../../lib/auth'
import { ScanInput } from '../../components/ScanInput'
import { useQtyPrompt } from '../../components/QtyPrompt'
import { DataTable, type Column } from '../../components/DataTable'
import { Badge, Button, Card, ErrorNote, Input, PageHeader, Select, Spinner, cx } from '../../components/ui'

type Reason = { code: string; label: string; is_quality: boolean }
type SaleLine = { id: number; item_id: number; qty: number; unit_price: number; net_amount: number; returned_qty: number; items: { name: string; sku: string; kind: string } }
type Sale = {
  id: number; ts: string; location_id: number; total: number; tax_rate: number; customer_id: number | null
  locations: { name: string }; customers: { name: string } | null; sale_lines: SaleLine[]
}
type ReturnRow = {
  id: number; ts: string; kind: 'return' | 'exchange'; sale_id: number; refund_total: number; exchange_sale_id: number | null
  return_lines: { qty: number; reason_code: string; to_location_id: number; items: { name: string } }[]
}
type Pick = { qty: string; reason: string }

const round2 = (n: number) => Math.round(n * 100) / 100
// Receipt barcodes read "S-17164"; people may also type just the number.
const parseReceipt = (code: string) => Number(code.trim().toUpperCase().replace(/^S-?/, '')) || null

export function ReturnsPage() {
  const [saleId, setSaleId] = useState<number | null>(null)
  const [notFound, setNotFound] = useState<string | null>(null)
  const recent = useQuery({
    queryKey: ['sales', 'recent'],
    queryFn: () => must(supabase.from('sales').select('id, ts, total, locations(name)').order('id', { ascending: false }).limit(8)) as unknown as Promise<{ id: number; ts: string; total: number; locations: { name: string } }[]>,
  })
  function lookup(code: string) {
    const id = parseReceipt(code)
    setNotFound(id ? null : `"${code}" isn't a receipt number`)
    setSaleId(id)
  }

  return (
    <>
      <PageHeader title="Returns & exchanges"
        description="Find the receipt, pick what's coming back and why. Good items go back on the store shelf; quality problems go to Returns Hold (still inventory, but not sellable). Revenue, tax and cost of goods sold reverse automatically." />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-4">
          <Card title="Find the receipt">
            <ScanInput onScan={lookup} autoFocus placeholder="Scan the receipt barcode or type its number (S-17164)" />
            {notFound && <p className="mt-2 text-sm text-red-700">{notFound}</p>}
            {(recent.data ?? []).length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-zinc-600">Latest receipts:</span>
                {recent.data!.map((s) => (
                  <button key={s.id} onClick={() => lookup(String(s.id))} className={cx('rounded-full px-2.5 py-1 ring-1 ring-inset', saleId === s.id ? 'bg-zinc-900 text-white ring-zinc-900' : 'ring-zinc-300 hover:bg-zinc-50')}>
                    {docNo('sale', s.id)} · {money(s.total)}
                  </button>
                ))}
              </div>
            )}
            <FindReceipt onPick={(id) => lookup(String(id))} />
          </Card>
          {saleId != null && <ReceiptReturn key={saleId} saleId={saleId} onDone={() => setSaleId((cur) => (cur === saleId ? null : cur))} />}
        </div>
        <div className="space-y-4">
          <ReturnsHold />
          <RecentReturns />
        </div>
      </div>
    </>
  )
}

function useReturnReasons() {
  return useQuery({ queryKey: ['reason_codes', 'return'], queryFn: () => must(supabase.from('reason_codes').select('code, label, is_quality').eq('applies_to', 'return').order('is_quality').order('label')) as Promise<Reason[]>, staleTime: 60_000 })
}

function ReceiptReturn({ saleId, onDone }: { saleId: number; onDone: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const settings = useSettings()
  const { profile } = useAuth()
  const reasons = useReturnReasons()
  const { data: items } = useItems()
  const sale = useQuery({
    queryKey: ['sales', 'for-return', saleId],
    queryFn: () => must(supabase.from('sales').select('id, ts, location_id, total, tax_rate, customer_id, locations(name), customers(name), sale_lines(id, item_id, qty, unit_price, net_amount, returned_qty, items(name, sku, kind))').eq('id', saleId).maybeSingle()) as unknown as Promise<Sale | null>,
  })
  // Rows per receipt line: split a line to return units for different reasons (or exchange one, return another).
  const [picks, setPicks] = useState<Record<number, Pick[]>>({})
  const [mode, setMode] = useState<'return' | 'exchange'>('return')
  const [newLines, setNewLines] = useState<{ item_id: number; qty: number }[]>([])
  const [scanMsg, setScanMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [override, setOverride] = useState('')
  const qtyPrompt = useQtyPrompt((code) => addNew(code))

  if (sale.isLoading) return <Spinner />
  if (!sale.data) return <Card><p className="text-sm text-red-700">Receipt {docNo('sale', saleId)} wasn't found.</p></Card>
  const s = sale.data
  const reasonOf = (code: string) => reasons.data?.find((r) => r.code === code)
  const left = (l: SaleLine) => Number(l.qty) - Number(l.returned_qty)
  const blank: Pick = { qty: '', reason: '' }
  const rowsOf = (id: number) => picks[id] ?? [blank]
  const set = (id: number, k: number, patch: Partial<Pick>) => setPicks((p) => ({ ...p, [id]: rowsOf(id).map((r, j) => (j === k ? { ...r, ...patch } : r)) }))
  const split = (id: number) => setPicks((p) => ({ ...p, [id]: [...rowsOf(id), blank] }))
  const unsplit = (id: number, k: number) => setPicks((p) => ({ ...p, [id]: rowsOf(id).filter((_, j) => j !== k) }))
  const chosen = s.sale_lines.flatMap((l) => rowsOf(l.id).filter((r) => Number(r.qty) > 0).map((r) => ({ l, qty: Number(r.qty), reason: r.reason })))
  const picked = (l: SaleLine) => rowsOf(l.id).reduce((sum, r) => sum + (Number(r.qty) || 0), 0)

  // Same arithmetic the database uses: refund = net paid per unit × qty; tax at the receipt's rate.
  const refundNet = round2(chosen.reduce((sum, c) => sum + round2(Number(c.l.net_amount) * c.qty / Number(c.l.qty)), 0))
  const refundTax = round2(refundNet * Number(s.tax_rate))
  const refundTotal = round2(refundNet + refundTax)
  const rate = Number(settings.get('tax_rate') ?? 0)
  const newSub = round2(newLines.reduce((sum, l) => sum + round2(l.qty * Number(items?.find((i) => i.id === l.item_id)?.price ?? 0)), 0))
  const newTotal = round2(newSub + round2(newSub * rate))
  const diff = round2(newTotal - refundTotal)
  // Return window (Settings), counted in calendar days the way process_return counts them. Past it, only a manager
  // can take the return, with a reason for the exception; a cashier sees why and the button stays off.
  const windowDays = Number(settings.get('return_window_days') ?? 30)
  const days = Math.floor((Date.parse(today()) - Date.parse(new Date(s.ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' }))) / 864e5)
  const late = days > windowDays
  const manager = profile?.role === 'manager'
  const valid = chosen.length > 0 && chosen.every((c) => c.reason) && s.sale_lines.every((l) => picked(l) <= left(l)) && (mode === 'return' || newLines.length > 0)
    && (!late || (manager && override.trim() !== ''))

  function addNew(code: string) {
    const item = findByCode(items?.filter((i) => i.kind !== 'component'), code)
    if (!item) { setScanMsg(`${code} isn't a product we sell`); return }
    qtyPrompt.ask({
      title: item.name, detail: `${money(item.price)} each · going out in the exchange`, confirm: 'Add',
      onConfirm: (n) => {
        setNewLines((ls) => ls.some((l) => l.item_id === item.id) ? ls.map((l) => (l.item_id === item.id ? { ...l, qty: l.qty + n } : l)) : [...ls, { item_id: item.id, qty: n }])
        setScanMsg(`Added ${n} × ${item.name}`)
      },
    })
  }
  async function save() {
    setBusy(true); setError(null)
    const lines = chosen.map((c) => ({ sale_line_id: c.l.id, qty: c.qty, reason_code: c.reason }))
    try {
      if (mode === 'return') {
        const id = await rpc<number>('process_return', { p_sale_id: s.id, p_lines: lines, p_override_reason: late ? override.trim() : null })
        toast(`${docNo('return', id)}: refunded ${money(refundTotal)}`)
        onDone()
      } else {
        const r = await rpc<{ return_id: number; sale_id: number; customer_pays: number }>('process_exchange', { p_sale_id: s.id, p_return_lines: lines, p_new_lines: newLines, p_override_reason: late ? override.trim() : null })
        toast(`Exchange ${docNo('return', r.return_id)} + ${docNo('sale', r.sale_id)}: ${r.customer_pays >= 0 ? `customer pays ${money(r.customer_pays)}` : `refund ${money(-r.customer_pays)}`}`)
        onDone()
      }
      // Close the receipt first, then refresh, so a receipt scanned meanwhile isn't closed.
      await qc.invalidateQueries()
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Card title={<span>{docNo('sale', s.id)} <span className="font-normal text-zinc-600">· {dateTime(s.ts)} · {s.locations.name}{s.customers ? ` · ${s.customers.name}` : ''}</span></span>}
      actions={<div className="inline-flex rounded-md border border-zinc-300 p-0.5 text-sm">
        {([['return', 'Return'], ['exchange', 'Exchange']] as const).map(([m, label]) => (
          <button key={m} onClick={() => setMode(m)} className={cx('rounded px-3 py-1', mode === m ? 'bg-zinc-900 font-medium text-white' : 'text-zinc-700')}>{label}</button>
        ))}
      </div>}>
      {late && (manager ? (
        <div className="mb-3 rounded-md bg-gold-50 px-3 py-2 text-sm text-gold-900">
          <p className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" />Sold {days} days ago, past the {windowDays}-day return policy. As a manager you can still accept it; the reason is saved on the return.</p>
          <label className="mt-2 block text-xs font-medium text-zinc-800">Reason for exception (required)
            <textarea value={override} onChange={(e) => setOverride(e.target.value)} rows={2} placeholder="e.g. Unopened, long-time business customer"
              className="mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 focus:border-gold-700 focus:outline-none" />
          </label>
        </div>
      ) : (
        <p className="mb-3 flex items-start gap-2 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800"><AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>Sold {days} days ago. <b className="font-semibold">Past the {windowDays}-day return policy. A manager must approve this return.</b></span></p>
      ))}
      <table className="w-full text-sm">
        <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-600">
          <th className="py-1.5">Item</th><th className="text-right">Bought</th><th className="text-right">Paid each</th><th className="w-24 pl-3">Return</th><th className="pl-3">Reason</th><th className="pl-3">Goes to</th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-100">
          {s.sale_lines.flatMap((l) => {
            const over = picked(l) > left(l)
            return rowsOf(l.id).map((p, k) => {
              const r = p.reason ? reasonOf(p.reason) : undefined
              return (
                <tr key={`${l.id}-${k}`} className={cx('align-top', k > 0 && 'border-t-0')}>
                  {k === 0 ? <>
                    <td className="py-2">{l.items.name}<span className="block text-xs text-zinc-500">{l.items.sku}{Number(l.returned_qty) > 0 && <span className="text-red-700"> · {qty(Number(l.returned_qty))} already returned</span>}</span></td>
                    <td className="num py-2 text-right">{qty(Number(l.qty))}</td>
                    <td className="num py-2 text-right">{money(Number(l.net_amount) / Number(l.qty))}</td>
                  </> : <td colSpan={3} className="py-2 pl-4 text-xs text-zinc-600">↳ more {l.items.name}, another reason</td>}
                  <td className="py-1 pl-3">
                    {left(l) > 0 ? <>
                      <Input type="number" min="0" max={left(l)} value={p.qty} placeholder="0" onChange={(e) => set(l.id, k, { qty: e.target.value })} className={over ? 'border-red-500' : ''} />
                      {k === rowsOf(l.id).length - 1 && left(l) > 1 && picked(l) < left(l) && (
                        <button onClick={() => split(l.id)} className="mt-1 text-xs font-medium text-gold-800 hover:underline" title="Return some units for a different reason">+ Split</button>
                      )}
                    </> : <span className="text-xs text-zinc-500">All returned</span>}
                  </td>
                  <td className="py-1 pl-3">
                    {left(l) > 0 && (
                      <div className="flex items-center gap-1">
                        <Select value={p.reason} onChange={(e) => set(l.id, k, { reason: e.target.value })}>
                          <option value="">Choose…</option>
                          <optgroup label="Back on the shelf">{(reasons.data ?? []).filter((x) => !x.is_quality).map((x) => <option key={x.code} value={x.code}>{x.label}</option>)}</optgroup>
                          <optgroup label="Quality problem → Returns Hold">{(reasons.data ?? []).filter((x) => x.is_quality).map((x) => <option key={x.code} value={x.code}>{x.label}</option>)}</optgroup>
                        </Select>
                        {k > 0 && <button onClick={() => unsplit(l.id, k)} className="px-1 text-zinc-500 hover:text-red-600" aria-label="Remove this row">×</button>}
                      </div>
                    )}
                    {over && k === rowsOf(l.id).length - 1 && <p className="mt-1 text-xs text-red-700">Only {qty(left(l))} can still be returned</p>}
                  </td>
                  <td className="py-2 pl-3 text-xs">{r ? (r.is_quality ? <Badge tone="red">Returns Hold</Badge> : <Badge tone="green">{s.locations.name} shelf</Badge>) : ''}</td>
                </tr>
              )
            })
          })}
        </tbody>
      </table>

      {mode === 'exchange' && (
        <div className="mt-4 rounded-md border border-zinc-200 p-3">
          <p className="mb-2 text-sm font-medium">New items going out</p>
          <ScanInput onScan={addNew} continuous placeholder="Scan or type the new item" />
          {scanMsg && <p className="mt-1.5 text-xs text-zinc-700">{scanMsg}</p>}
          {qtyPrompt.prompt}
          {newLines.length > 0 && (
            <ul className="mt-2 divide-y divide-zinc-100 text-sm">
              {newLines.map((l) => {
                const it = items?.find((i) => i.id === l.item_id)
                return (
                  <li key={l.item_id} className="flex items-center justify-between gap-2 py-1.5">
                    <span>{it?.name}</span>
                    <span className="flex items-center gap-2">
                      <Input type="number" min="1" className="w-20" value={l.qty} onChange={(e) => setNewLines((ls) => ls.map((x) => (x.item_id === l.item_id ? { ...x, qty: Math.max(1, Number(e.target.value)) } : x)))} />
                      <span className="num w-16 text-right">{money(round2(l.qty * Number(it?.price ?? 0)))}</span>
                      <button onClick={() => setNewLines((ls) => ls.filter((x) => x.item_id !== l.item_id))} className="text-zinc-500 hover:text-red-600" aria-label="Remove"><X className="size-4" /></button>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      <dl className="mt-4 grid gap-x-6 gap-y-1 rounded-md bg-zinc-50 p-3 text-sm sm:grid-cols-2">
        <div className="flex justify-between"><dt className="text-zinc-700">Refund before tax</dt><dd className="num">{money(refundNet)}</dd></div>
        <div className="flex justify-between"><dt className="text-zinc-700">Tax refunded ({(Number(s.tax_rate) * 100).toFixed(2)}%)</dt><dd className="num">{money(refundTax)}</dd></div>
        <div className="flex justify-between font-semibold"><dt>Refund total</dt><dd className="num">{money(refundTotal)}</dd></div>
        {mode === 'exchange' && <>
          <div className="flex justify-between"><dt className="text-zinc-700">New items incl. tax</dt><dd className="num">{money(newTotal)}</dd></div>
          <div className="flex justify-between font-semibold sm:col-span-2"><dt>{diff >= 0 ? 'Customer pays' : 'Refund to customer'}</dt><dd className="num">{money(Math.abs(diff))}</dd></div>
        </>}
      </dl>
      <p className="mt-2 text-xs text-zinc-600">Books: Dr Sales Returns + Dr Sales Tax Payable / Cr Cash for the refund, and Dr Inventory / Cr Cost of Goods Sold at the cost the item sold at.{mode === 'exchange' ? ' The new items post as a normal sale.' : ''}</p>
      <div className="mt-3 space-y-2">
        <ErrorNote error={error} />
        <Button variant="primary" busy={busy} disabled={!valid} onClick={save}>
          {mode === 'return' ? <><Undo2 className="size-4" />Refund {money(refundTotal)}</> : <><ArrowLeftRight className="size-4" />Complete exchange</>}
        </Button>
      </div>
    </Card>
  )
}

// Stock quarantined by quality returns: inspect it, then restock it or scrap it.
function ReturnsHold() {
  const qc = useQueryClient()
  const toast = useToast()
  const { data: locations } = useLocations()
  const { data: items } = useItems()
  const held = useQuery({
    queryKey: ['stock', 'hold'],
    queryFn: () => must(supabase.from('v_stock_by_location').select('item_id, location_id, qty, value').eq('location_kind', 'hold').gt('qty', 0)) as Promise<{ item_id: number; location_id: number; qty: number; value: number }[]>,
  })
  const stores = (locations ?? []).filter((l) => l.kind === 'store')
  const [to, setTo] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  async function act(key: string, fn: string, args: Record<string, unknown>, done: string) {
    setBusy(key)
    try { await rpc(fn, args); await qc.invalidateQueries(); toast(done) } catch (e) { toast(e instanceof Error ? e.message : 'That didn\'t work', 'error') } finally { setBusy(null) }
  }
  return (
    <Card title={<span className="flex items-center gap-2"><PackageX className="size-4 text-red-600" />Returns Hold</span>}>
      {held.isLoading ? <Spinner /> : !(held.data ?? []).length ? <p className="text-sm text-zinc-600">Nothing on hold.</p> : (
        <ul className="space-y-3 text-sm">
          {held.data!.map((row) => ({ ...row, items: { name: items?.find((i) => i.id === row.item_id)?.name ?? '…' } })).map((h) => (
            <li key={h.item_id} className="space-y-1.5">
              <div className="flex justify-between"><span className="font-medium">{h.items.name}</span><span className="num text-zinc-700">{qty(Number(h.qty))} · {money(Number(h.value))}</span></div>
              <div className="flex flex-wrap gap-1.5">
                <Select className="w-36" value={to[h.item_id] ?? String(stores[0]?.id ?? '')} onChange={(e) => setTo((t) => ({ ...t, [h.item_id]: e.target.value }))}>
                  {stores.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </Select>
                <Button size="sm" busy={busy === `r${h.item_id}`} onClick={() => act(`r${h.item_id}`, 'transfer_stock', { p_item_id: h.item_id, p_from_location_id: h.location_id, p_to_location_id: Number(to[h.item_id] ?? stores[0]?.id), p_qty: Number(h.qty), p_note: 'Passed inspection' }, `${h.items.name} restocked`)}>
                  <RotateCcw className="size-3.5" />Restock
                </Button>
                <Button size="sm" variant="ghost" busy={busy === `s${h.item_id}`} onClick={() => act(`s${h.item_id}`, 'adjust_stock', { p_item_id: h.item_id, p_location_id: h.location_id, p_reason_code: 'HOLD_SCRAP', p_new_qty: 0 }, `${h.items.name} scrapped: ${money(Number(h.value))} written off`)}>
                  <Trash2 className="size-3.5" />Scrap
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-zinc-600">Restock moves it to a store shelf at the same cost. Scrap writes its cost off to Inventory Shrink & Write-offs.</p>
    </Card>
  )
}

function RecentReturns() {
  const { data: locations } = useLocations()
  const reasons = useReturnReasons()
  const q = useQuery({
    queryKey: ['returns', 'recent'],
    queryFn: () => must(supabase.from('returns').select('id, ts, kind, sale_id, refund_total, exchange_sale_id, return_lines(qty, reason_code, to_location_id, items(name))').order('id', { ascending: false }).limit(40)) as unknown as Promise<ReturnRow[]>,
  })
  const columns: Column<ReturnRow>[] = [
    { key: 'id', header: 'Return', render: (r) => <span className="font-medium">{docNo('return', r.id)}<span className="block text-xs font-normal text-zinc-600">{dateTime(r.ts)}</span></span> },
    { key: 'items', header: 'Items', value: (r) => r.return_lines.map((l) => l.items.name).join(', '),
      render: (r) => <span className="text-xs">{r.return_lines.map((l, i) => (
        <span key={i} className="block">{qty(Number(l.qty))} × {l.items.name} <span className="text-zinc-600">· {reasons.data?.find((x) => x.code === l.reason_code)?.label} → {locations?.find((x) => x.id === l.to_location_id)?.name}</span></span>
      ))}</span> },
    { key: 'refund_total', header: 'Refund', align: 'right', render: (r) => <span>{money(Number(r.refund_total))}{r.kind === 'exchange' && <span className="block"><Badge tone="purple">Exchange</Badge></span>}</span> },
  ]
  return (
    <Card title="Recent returns" padded={false}>
      {q.isLoading ? <Spinner /> : <DataTable rows={q.data ?? []} columns={columns} rowKey={(r) => r.id} dense />}
    </Card>
  )
}

// No receipt number? Find it by customer, item, store and date, newest first.
type Found = { id: number; ts: string; total: number; locations: { name: string }; customers: { name: string } | null; sale_lines: { qty: number; returned_qty: number; items: { name: string } }[] }
function FindReceipt({ onPick }: { onPick: (id: number) => void }) {
  const { data: customers } = useCustomers()
  const { data: items } = useItems()
  const { data: locations } = useLocations()
  const [open, setOpen] = useState(false)
  const [customer, setCustomer] = useState('')
  const [item, setItem] = useState('')
  const [store, setStore] = useState('')
  const [from, setFrom] = useState(addDays(today(), -120))
  const [to, setTo] = useState(today())
  const found = useQuery({
    enabled: open,
    queryKey: ['sales', 'find-receipt', customer, item, store, from, to],
    queryFn: () => {
      let q = supabase.from('sales').select(`id, ts, total, locations(name), customers(name), sale_lines${item ? '!inner' : ''}(qty, returned_qty, item_id, items(name))`)
        .gte('ts', `${from}T00:00:00-07:00`).lte('ts', `${to}T23:59:59-07:00`)
      if (customer) q = q.eq('customer_id', Number(customer))
      if (store) q = q.eq('location_id', Number(store))
      if (item) q = q.eq('sale_lines.item_id', Number(item))
      return must(q.order('total', { ascending: false }).order('id', { ascending: false }).limit(25)) as unknown as Promise<Found[]>
    },
  })
  if (!open) return <button onClick={() => setOpen(true)} className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-gold-800 hover:underline"><Search className="size-4" />No receipt number? Look it up by customer, item or date</button>
  return (
    <div className="mt-3 border-t border-zinc-100 pt-3">
      <div className="grid gap-2 sm:grid-cols-5">
        <Select value={customer} onChange={(e) => setCustomer(e.target.value)} aria-label="Customer"><option value="">Any customer</option>{(customers ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
        <Select value={item} onChange={(e) => setItem(e.target.value)} aria-label="Item"><option value="">Any item</option>{(items ?? []).filter((i) => i.kind !== 'component').map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</Select>
        <Select value={store} onChange={(e) => setStore(e.target.value)} aria-label="Where it was sold"><option value="">Any location</option>{(locations ?? []).filter((l) => l.kind !== 'hold').map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</Select>
        <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
        <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} aria-label="To" />
      </div>
      {found.isLoading ? <Spinner /> : (found.data ?? []).length === 0 ? <p className="mt-3 text-sm text-zinc-600">No receipts match.</p> : (
        <ul className="mt-2 max-h-80 divide-y divide-zinc-100 overflow-y-auto text-sm">
          {found.data!.map((r) => (
            <li key={r.id}>
              <button onClick={() => onPick(r.id)} className="flex w-full items-start justify-between gap-3 px-1 py-2 text-left hover:bg-zinc-50">
                <span className="min-w-0">
                  <span className="font-medium">{docNo('sale', r.id)}</span> <span className="text-zinc-600">· {date(new Date(r.ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' }))} · {r.locations.name} · {r.customers?.name ?? 'Walk-in'}</span>
                  <span className="block truncate text-xs text-zinc-600">{r.sale_lines.map((l) => `${qty(Number(l.qty))} × ${l.items.name}${Number(l.returned_qty) ? ` (${qty(Number(l.returned_qty))} returned)` : ''}`).join(', ')}</span>
                </span>
                <span className="num shrink-0 font-medium">{money(r.total)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-xs text-zinc-500">Biggest first, up to 25. Click one to open it.</p>
    </div>
  )
}
