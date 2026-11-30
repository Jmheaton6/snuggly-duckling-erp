import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ClipboardCheck, PackageSearch } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { findByCode, useItems, useLocations } from '../../lib/queries'
import { dateTime, money, qty } from '../../lib/format'
import { useToast } from '../../lib/toast'
import type { ItemOverview } from '../../lib/types'
import { ScanInput } from '../../components/ScanInput'
import { Badge, Button, Card, ErrorNote, Field, Input, PageHeader, Select, cx } from '../../components/ui'

type Reason = { code: string; label: string; applies_to: string; is_quality: boolean }
type Transfer = { id: number; ts: string; item_id: number; from_location_id: number; to_location_id: number; qty: number; note: string | null }
type Adjustment = { id: number; ts: string; item_id: number; location_id: number; qty_before: number; qty_after: number; delta: number; unit_cost: number | null; reason_code: string; note: string | null }

export function MovesPage() {
  const { data: items } = useItems()
  const toast = useToast()
  const [itemId, setItemId] = useState<number | null>(null)
  const [job, setJob] = useState<'transfer' | 'adjust'>('transfer')
  const item = items?.find((i) => i.id === itemId)

  function onScan(code: string) {
    const found = findByCode(items, code)
    if (!found) toast(`No item has barcode ${code}`, 'error')
    else setItemId(found.id)
  }

  return (
    <>
      <PageHeader title="Transfers & counts"
        description="Move stock between locations, record cycle counts, and write off damaged or expired stock with a reason code. Every change is a ledger entry; write-offs also post to Inventory Shrink." />
      <Card className="mb-4">
        <div className="grid gap-3 md:grid-cols-[1fr_1fr]">
          <Field label="Scan a label to pick the item">
            <ScanInput onScan={onScan} autoFocus />
          </Field>
          <Field label="…or choose it">
            <Select value={itemId ?? ''} onChange={(e) => setItemId(e.target.value ? Number(e.target.value) : null)} className="h-10">
              <option value="">Choose an item…</option>
              {(items ?? []).map((i) => <option key={i.id} value={i.id}>{i.sku} · {i.name}</option>)}
            </Select>
          </Field>
        </div>
        {item && <StockStrip item={item} />}
      </Card>
      {/* One job at a time, so there is one primary button on screen. */}
      <div role="group" aria-label="Job" className="mb-3 inline-flex rounded-md bg-zinc-100 p-0.5 text-sm">
        {([['transfer', 'Transfer'], ['adjust', 'Count / adjust']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setJob(k)} aria-pressed={job === k}
            className={cx('whitespace-nowrap rounded px-3 py-1.5', job === k ? 'bg-white font-medium text-zinc-900 shadow-xs' : 'text-zinc-600 hover:text-zinc-900')}>{label}</button>
        ))}
      </div>
      <div className="max-w-3xl">{job === 'transfer' ? <TransferForm item={item} /> : <AdjustForm item={item} />}</div>
      <RecentActivity />
    </>
  )
}

function StockStrip({ item }: { item: ItemOverview }) {
  const { data: locations } = useLocations()
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md bg-zinc-50 px-3 py-2 text-sm">
      <PackageSearch className="size-4 text-zinc-500" />
      <span className="font-medium">{item.name}</span>
      <span className="text-zinc-500">·</span>
      {(locations ?? []).map((l) => (
        <span key={l.id} className="text-zinc-700">{l.name}: <b className="num text-zinc-900">{qty(item.by_location[l.code] ?? 0, item.uom)}</b></span>
      ))}
    </div>
  )
}

function TransferForm({ item }: { item: ItemOverview | undefined }) {
  const { data: locations } = useLocations()
  const qc = useQueryClient()
  const toast = useToast()
  const [from, setFrom] = useState('3')
  const [to, setTo] = useState('1')
  const [n, setN] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const code = (id: string) => locations?.find((l) => l.id === Number(id))?.code ?? ''
  // Returns Hold is managed on Returns & Exchanges (restock or scrap), not here.
  const places = (locations ?? []).filter((l) => l.kind !== 'hold')
  const have = item ? item.by_location[code(from)] ?? 0 : 0

  async function submit() {
    if (!item) return
    setBusy(true); setError(null)
    try {
      await rpc('transfer_stock', { p_item_id: item.id, p_from_location_id: Number(from), p_to_location_id: Number(to), p_qty: Number(n), p_note: note || null })
      await qc.invalidateQueries()
      toast(`Moved ${n} ${item.name}`)
      setN(''); setNote('')
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Card title={<span className="flex items-center gap-2"><ArrowRight className="size-4 text-zinc-500" />Transfer between locations</span>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From"><Select value={from} onChange={(e) => setFrom(e.target.value)}>{places.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</Select></Field>
        <Field label="To"><Select value={to} onChange={(e) => setTo(e.target.value)}>{places.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</Select></Field>
        <Field label="Quantity" hint={item ? `${qty(have, item.uom)} on hand at the source` : 'Pick an item first'}>
          <Input type="number" min="0" step="any" value={n} onChange={(e) => setN(e.target.value)} />
        </Field>
        <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Weekend restock" /></Field>
      </div>
      {from === to && <p className="mt-2 text-xs text-red-600">Pick two different locations.</p>}
      <div className="mt-3"><ErrorNote error={error} /></div>
      <Button className="mt-3" variant="primary" busy={busy} disabled={!item || !Number(n) || from === to} onClick={submit}>Transfer</Button>
    </Card>
  )
}

// The reason decides what you type: a cycle count takes the counted quantity; damaged, expired and theft
// take how many to remove; found stock takes how many were found. HOLD_SCRAP belongs to Returns & Exchanges.
function AdjustForm({ item }: { item: ItemOverview | undefined }) {
  const { data: locations } = useLocations()
  const qc = useQueryClient()
  const toast = useToast()
  const reasons = useReasons()
  const [loc, setLoc] = useState('1')
  const [value, setValue] = useState('')
  const [reason, setReason] = useState('COUNT')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const code = locations?.find((l) => l.id === Number(loc))?.code ?? ''
  const system = item ? item.by_location[code] ?? 0 : 0
  const isCount = reason === 'COUNT'
  const delta = value === '' ? null : isCount ? Number(value) - system : (reason === 'FOUND' ? 1 : -1) * Math.abs(Number(value))

  async function submit() {
    if (!item || delta == null) return
    setBusy(true); setError(null)
    try {
      await rpc('adjust_stock', {
        p_item_id: item.id, p_location_id: Number(loc), p_reason_code: reason, p_note: note || null,
        ...(isCount ? { p_new_qty: Number(value) } : { p_delta: delta }),
      })
      await qc.invalidateQueries()
      toast(delta === 0 ? `Count confirmed: ${item.name} matches the system` : `Adjusted ${item.name} by ${delta > 0 ? '+' : ''}${delta}`)
      setValue(''); setNote('')
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  return (
    <Card title={<span className="flex items-center gap-2"><ClipboardCheck className="size-4 text-zinc-500" />Cycle count / adjustment</span>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Location"><Select value={loc} onChange={(e) => setLoc(e.target.value)}>{(locations ?? []).filter((l) => l.kind !== 'hold').map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</Select></Field>
        <Field label="Reason code">
          <Select value={reason} onChange={(e) => { setReason(e.target.value); setValue('') }}>
            {(reasons.data ?? []).filter((r) => r.applies_to === 'adjust' && r.code !== 'OPENING' && r.code !== 'HOLD_SCRAP').map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
          </Select>
        </Field>
        <Field label={isCount ? 'Counted on the shelf' : reason === 'FOUND' ? 'How many found' : 'How many to remove'} hint={item ? `System says ${qty(system, item.uom)}` : 'Pick an item first'}>
          <Input type="number" min="0" step="any" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
      {item && delta != null && (
        <p className={cx('mt-3 text-sm', delta < 0 ? 'text-red-700' : delta > 0 ? 'text-green-700' : 'text-zinc-700')}>
          {delta === 0 ? 'No variance: this records a confirmed count.' : `Variance ${delta > 0 ? '+' : ''}${qty(delta)} → ${money(Math.abs(delta) * item.avg_cost)} ${delta < 0 ? 'written off to Inventory Shrink' : 'added back to inventory'} at average cost.`}
        </p>
      )}
      <div className="mt-3"><ErrorNote error={error} /></div>
      <Button className="mt-3" variant="primary" busy={busy} disabled={!item || delta == null} onClick={submit}>Record</Button>
    </Card>
  )
}

const useReasons = () => useQuery({ queryKey: ['reason_codes'], queryFn: () => must(supabase.from('reason_codes').select('*')) as Promise<Reason[]>, staleTime: Infinity })

function RecentActivity() {
  const { data: items } = useItems()
  const { data: locations } = useLocations()
  const q = useQuery({
    queryKey: ['transfers', 'adjustments', 'recent'],
    queryFn: async () => {
      const [t, a] = await Promise.all([
        must(supabase.from('transfers').select('*').order('id', { ascending: false }).limit(30)) as Promise<Transfer[]>,
        must(supabase.from('adjustments').select('*').order('id', { ascending: false }).limit(30)) as Promise<Adjustment[]>,
      ])
      return [...t.map((x) => ({ kind: 'transfer' as const, ts: x.ts, x })), ...a.map((x) => ({ kind: 'adjust' as const, ts: x.ts, x }))]
        .sort((p, r) => r.ts.localeCompare(p.ts)).slice(0, 40)
    },
  })
  const reasons = useReasons()
  const label = (code: string) => reasons.data?.find((r) => r.code === code)?.label ?? code
  const name = (id: number) => items?.find((i) => i.id === id)?.name ?? `#${id}`
  const loc = (id: number) => locations?.find((l) => l.id === id)?.name.replace(' Store', '').replace(' & Kitchen', '') ?? `#${id}`
  return (
    <Card title="Recent transfers and adjustments" className="mt-4" padded={false}>
      <ErrorNote error={q.error} />
      <table className="w-full text-sm">
        <thead><tr className="border-b border-zinc-200 bg-zinc-50/80 text-left text-xs text-zinc-700"><th className="px-4 py-2">When</th><th>Type</th><th>Item</th><th>Where</th><th className="pl-4 text-right">Qty</th><th className="pl-6 text-right" title="Adjustments only: change × unit cost, posted to Inventory Shrink">Cost</th><th className="px-4">Reason / note</th></tr></thead>
        <tbody className="divide-y divide-zinc-100">
          {(q.data ?? []).map((r) => (
            <tr key={r.kind + r.x.id}>
              <td className="px-4 py-2 whitespace-nowrap text-zinc-700">{dateTime(r.ts)}</td>
              <td className="pr-3">{r.kind === 'transfer' ? <Badge tone="blue">Transfer</Badge> : <Badge tone={r.x.delta < 0 ? 'red' : r.x.delta > 0 ? 'green' : 'gray'}>{r.x.delta === 0 ? 'Count OK' : 'Adjustment'}</Badge>}</td>
              <td>{name(r.x.item_id)}</td>
              <td className="text-zinc-700">{r.kind === 'transfer' ? `${loc(r.x.from_location_id)} → ${loc(r.x.to_location_id)}` : loc(r.x.location_id)}</td>
              <td className="num pl-4 text-right">{r.kind === 'transfer' ? qty(r.x.qty) : `${r.x.delta > 0 ? '+' : ''}${qty(r.x.delta)}`}</td>
              <td className={cx('num whitespace-nowrap pl-6 text-right', r.kind === 'adjust' && r.x.delta < 0 && 'text-red-700')}>{r.kind === 'adjust' && r.x.delta !== 0 && r.x.unit_cost != null ? `${r.x.delta < 0 ? '−' : '+'}${money(Math.abs(r.x.delta * r.x.unit_cost))}` : ''}</td>
              <td className="px-4 text-zinc-700">{r.kind === 'adjust' ? label(r.x.reason_code) : ''}{r.x.note ? `${r.kind === 'adjust' ? ' · ' : ''}${r.x.note}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}
