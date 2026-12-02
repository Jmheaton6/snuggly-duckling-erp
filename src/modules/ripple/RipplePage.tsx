import { useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowRight, BookOpen, CircleCheck, FileText, Package, Radio, Waves } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { addDays, date, dateTime, docNo, money, qty, today } from '../../lib/format'
import { Badge, Card, ErrorNote, Input, PageHeader, Select, Spinner, cx } from '../../components/ui'
import { mondayOf } from '../mrp/engine'

// One row per transaction (from find_activity) and what it wrote (from ripple).
type Activity = { ref_type: string; ref_id: number; ts: string; lines: number; kinds: string }
type Ledger = {
  id: number; item_id: number; item: string; sku: string; uom: string; location: string; location_kind: string
  qty: number; qty_after: number | null; unit_cost: number; txn_type: string; reason: string | null; avg_before: number | null; avg_after: number | null
}
type Journal = { account: string; name: string; type: string; debit: number; credit: number; memo: string }
type Rep = { item_id: number; name: string; uom: string; on_hand: number; on_order: number; position: number; rop: number; eoq: number | null; below_rop: boolean; order_by: string | null; kind: string }

const LABEL: Record<string, string> = {
  sale: 'Sale', return: 'Return', transfer: 'Transfer', adjustment: 'Stock adjustment', po_receipt: 'PO receipt',
  production: 'Production', bill_payment: 'Supplier payment', expense: 'Expense', sales_order: 'Sales order placed', purchase_order: 'Purchase order sent',
}
const docOf = (a: Pick<Activity, 'ref_type' | 'ref_id' | 'kinds'>) => {
  switch (a.ref_type) {
    case 'sale': return docNo('sale', a.ref_id)
    case 'return': return docNo('return', a.ref_id)
    case 'transfer': return docNo('transfer', a.ref_id)
    case 'production': return docNo('production', a.ref_id)
    case 'sales_order': return docNo('sales_order', a.ref_id)
    case 'purchase_order': return docNo('purchase_order', a.ref_id)
    default: return `#${a.ref_id}`
  }
}
const title = (a: Activity) => a.ref_type === 'production' ? (a.kinds.includes('prod_receipt') ? 'Production completed' : 'Production started') : LABEL[a.ref_type] ?? a.ref_type
// Which screens show something different afterwards (same map as the System Map).
// Each one links to its page. (Customer Shop is the customers' own login, so it isn't a link.)
const P: Record<string, string> = {
  Inventory: '/inventory', Dashboard: '/', MRP: '/mrp', Replenishment: '/replenishment', Financials: '/financials', Reports: '/reports', Returns: '/returns',
  'Purchase Orders': '/purchasing', 'Items (avg cost)': '/items', 'Suppliers (scorecard)': '/suppliers', 'Suppliers (owed)': '/suppliers', Production: '/production',
  'Sales Orders': '/sales-orders', 'Sales Orders (backorders)': '/sales-orders', 'Sales Orders (est. available dates)': '/sales-orders',
  'Inventory (committed / backordered)': '/inventory', 'Inventory (on order)': '/inventory', 'MRP (gross requirements)': '/mrp', 'MRP (scheduled receipts)': '/mrp',
}
const screens = (...names: string[]): [string, string][] => names.filter((n) => P[n]).map((n) => [n, P[n]])
const SCREENS: Record<string, [string, string][]> = {
  sale: screens('Inventory', 'Dashboard', 'MRP', 'Replenishment', 'Financials', 'Reports'),
  return: screens('Returns', 'Inventory', 'MRP', 'Financials', 'Reports'),
  transfer: screens('Inventory', 'Sales Orders (backorders)'),
  adjustment: screens('Inventory', 'MRP', 'Replenishment', 'Financials'),
  po_receipt: screens('Purchase Orders', 'Inventory', 'Items (avg cost)', 'Suppliers (scorecard)', 'MRP', 'Replenishment', 'Financials'),
  production: screens('Production', 'Inventory', 'MRP', 'Financials', 'Reports'),
  bill_payment: screens('Purchase Orders', 'Suppliers (owed)', 'Financials', 'Dashboard'),
  expense: screens('Financials'),
  sales_order: screens('Sales Orders', 'Inventory (committed / backordered)', 'MRP (gross requirements)'),
  purchase_order: screens('Purchase Orders', 'Inventory (on order)', 'Sales Orders (est. available dates)', 'MRP (scheduled receipts)', 'Replenishment'),
}
// Find a transaction by its document number: S-17164 (sale), SO-, PO- (and its receipts), WO-, R-, TR-; a bare number matches any type.
const DOC_SEARCH: [RegExp, string | null][] = [[/^SO-?0*(\d+)$/i, 'sales_order'], [/^PO-?0*(\d+)$/i, 'purchase_order'], [/^WO-?0*(\d+)$/i, 'production'],
  [/^TR-?0*(\d+)$/i, 'transfer'], [/^R-?0*(\d+)$/i, 'return'], [/^S-?0*(\d+)$/i, 'sale'], [/^#?0*(\d+)$/, null]]
function parseDoc(text: string): { type: string | null; id: number } | null {
  for (const [re, type] of DOC_SEARCH) { const m = text.trim().match(re); if (m) return { type, id: Number(m[1]) } }
  return null
}
const TYPES: [string, string][] = [['', 'All types'], ['sale', 'Sales'], ['return', 'Returns'], ['sales_order', 'Sales orders placed'], ['purchase_order', 'Purchase orders sent'],
  ['po_receipt', 'PO receipts'], ['production', 'Production'], ['transfer', 'Transfers'], ['adjustment', 'Stock adjustments'], ['bill_payment', 'Supplier payments'], ['expense', 'Expenses']]
const PERIODS: [string, string][] = [['1', 'Today'], ['7', 'Last 7 days'], ['45', 'Last 45 days'], ['365', 'Last 365 days'], ['', 'All time']]
const LIMIT = 100

const mrpWeek = (d: string) => Math.max(1, Math.floor((Date.parse(d) - Date.parse(mondayOf(today()))) / (7 * 864e5)) + 1)
const signed = (n: number, f: (n: number) => string) => (n > 0 ? '+' : n < 0 ? '−' : '') + f(Math.abs(n))

export function RipplePage() {
  const [params, setParams] = useSearchParams()
  const [follow, setFollow] = useState(!params.get('type'))
  const wanted = params.get('type') ? { ref_type: params.get('type')!, ref_id: Number(params.get('id')) } : null
  // A document number searches all of history; otherwise filter by type and period.
  const [search, setSearch] = useState(wanted ? docOf({ ...wanted, kinds: '' }) : '')
  const [type, setType] = useState('')
  const [period, setPeriod] = useState('45')
  const doc = parseDoc(search)
  const args = doc ? { p_type: doc.type, p_id: doc.id, p_limit: LIMIT }
    : { p_type: type || null, p_from: period ? addDays(today(), -(Number(period) - 1)) : null, p_to: period ? today() : null, p_limit: LIMIT }
  const feed = useQuery({ queryKey: ['inventory_txns', 'journal_lines', 'activity', args], queryFn: () => rpc<Activity[]>('find_activity', args) })
  const [picked, setPicked] = useState<Activity | null>(null)

  // Follow live: always show the newest transaction. A deep link (from a receipt) picks that one.
  const list = feed.data ?? []
  const fromLink = wanted ? list.find((a) => a.ref_type === wanted.ref_type && a.ref_id === wanted.ref_id) : undefined
  const current = follow ? list[0] : picked ?? fromLink ?? list[0]
  function choose(a: Activity) { setFollow(false); setPicked(a); if (wanted) setParams({}) }
  // Changing the search or filters starts from the newest match.
  const refine = (f: () => void) => { f(); setPicked(null); setFollow(false); if (wanted) setParams({}) }

  return (
    <>
      <PageHeader title="Ripple view"
        description="Every action in the system is one database step that writes the document, the stock ledger and the books together, and everything downstream recalculates. Pick a transaction, or leave Follow live on and make a sale anywhere." />
      <ErrorNote error={feed.error} />
      <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <Card padded={false} className="lg:sticky lg:top-4 lg:self-start"
          title="Activity"
          actions={<button onClick={() => setFollow((f) => !f)} className={cx('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset', follow ? 'bg-green-100 text-green-700 ring-green-200' : 'text-zinc-700 ring-zinc-300 hover:bg-zinc-50')}>
            <Radio className={cx('size-3.5', follow && 'animate-pulse')} />{follow ? 'Following live' : 'Follow live'}
          </button>}>
          <div className="space-y-2 border-b border-zinc-100 px-4 py-3">
            <Input value={search} onChange={(e) => refine(() => setSearch(e.target.value))} placeholder="Find S-17164, PO-00202, WO-00168…" aria-label="Find a document number" />
            {!doc && (
              <div className="grid grid-cols-2 gap-2">
                <Select value={type} onChange={(e) => refine(() => setType(e.target.value))} aria-label="Type" className="h-8 text-xs">{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
                <Select value={period} onChange={(e) => refine(() => setPeriod(e.target.value))} aria-label="Period" className="h-8 text-xs">{PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
              </div>
            )}
            {search && !doc && <p className="text-xs text-zinc-600">Type a document number like S-17164 or PO-202.</p>}
          </div>
          {feed.isLoading ? <Spinner /> : list.length === 0 ? <p className="px-4 py-6 text-sm text-zinc-600">Nothing found.</p> : (
            <ul className="max-h-[60vh] divide-y divide-zinc-100 overflow-y-auto text-sm">
              {list.map((a) => {
                const on = current && a.ref_type === current.ref_type && a.ref_id === current.ref_id && a.ts === current.ts
                return (
                  <li key={`${a.ref_type}-${a.ref_id}-${a.ts}`}>
                    <button onClick={() => choose(a)} className={cx('flex w-full items-start justify-between gap-2 px-4 py-2 text-left', on ? 'bg-gold-50' : 'hover:bg-zinc-50')}>
                      <span className="min-w-0"><span className={cx('block', on && 'font-semibold')}>{title(a)}</span><span className="block text-xs text-zinc-600">{dateTime(a.ts)}</span></span>
                      <span className="shrink-0 font-mono text-xs text-zinc-600">{docOf(a)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {list.length === LIMIT && <p className="border-t border-zinc-100 px-4 py-2 text-xs text-zinc-600">Showing the newest {LIMIT}. Pick a type or a shorter period, or search a number.</p>}
        </Card>
        <div className="min-w-0">{current ? <Ripple key={`${current.ref_type}-${current.ref_id}-${current.ts}`} a={current} /> : !feed.isLoading && <Card><p className="text-sm text-zinc-600">No matching transactions.</p></Card>}</div>
      </div>
    </>
  )
}

function Ripple({ a }: { a: Activity }) {
  const r = useQuery({ queryKey: ['inventory_txns', 'journal_lines', 'ripple', a.ref_type, a.ref_id, a.ts], queryFn: () => rpc<{ ledger: Ledger[]; journal: Journal[] }>('ripple', { p_ref_type: a.ref_type, p_ref_id: a.ref_id, p_ts: a.ts }) })
  const doc = useDocument(a)
  const ledger = r.data?.ledger ?? []
  const journal = r.data?.journal ?? []
  const itemIds = [...new Set([...ledger.map((l) => l.item_id), ...(doc.data?.itemIds ?? [])])]
  const rep = useQuery({
    enabled: itemIds.length > 0,
    queryKey: ['stock', 'replenishment', 'ripple', itemIds.join(',')],
    queryFn: () => must(supabase.from('v_replenishment').select('item_id, name, uom, kind, on_hand, on_order, position, rop, eoq, below_rop, order_by').in('item_id', itemIds)) as Promise<Rep[]>,
  })
  const bo = useQuery({
    enabled: itemIds.length > 0,
    queryKey: ['sales_orders', 'backorders', 'ripple', itemIds.join(',')],
    queryFn: () => must(supabase.from('v_backorders').select('*').in('item_id', itemIds)) as Promise<{ item_id: number; backordered: number; est_available_date: string; orders: number }[]>,
  })
  if (r.isLoading || doc.isLoading) return <Spinner />

  const debits = journal.reduce((s, j) => s + Number(j.debit), 0)
  const credits = journal.reduce((s, j) => s + Number(j.credit), 0)
  const acct = (code: string) => journal.filter((j) => j.account === code).reduce((s, j) => s + Number(j.debit) - Number(j.credit), 0)
  const profit = journal.reduce((s, j) => s + (['revenue', 'contra_revenue'].includes(j.type) ? Number(j.credit) - Number(j.debit) : ['cogs', 'expense'].includes(j.type) ? -(Number(j.debit) - Number(j.credit)) : 0), 0)

  // What happens next, in three plain groups. Resale items follow the reorder point; everything we make,
  // pack or use as an ingredient is planned by MRP, so it never gets an EOQ suggestion here.
  const items = rep.data ?? []
  const reorder = items.filter((x) => x.kind === 'resale' && x.below_rop)
  const fine = items.filter((x) => x.kind === 'resale' && !x.below_rop)
  const byMrp = items.filter((x) => x.kind !== 'resale')
  const backorders = bo.data ?? []
  const effects = doc.data?.effects ?? []
  const next = (reorder.length ? 1 : 0) + (byMrp.length ? 1 : 0) + (backorders.length ? 1 : 0) + effects.length
  const nameOf = (id: number) => items.find((x) => x.item_id === id)?.name ?? ledger.find((l) => l.item_id === id)?.item ?? 'Item'

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">{title(a)} <span className="font-mono text-base text-zinc-600">{docOf(a)}</span></h2>
        <span className="text-sm text-zinc-600">{dateTime(a.ts)}</span>
      </div>
      {doc.data?.summary && <p className="rounded-lg border border-gold-300 bg-gold-50 px-4 py-3 text-[15px] leading-relaxed text-zinc-900">{doc.data.summary(moved(ledger, a))}</p>}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Step icon={FileText} label="Document" n={1} />
        <ArrowRight className="size-3.5 text-zinc-500" />
        <Step icon={Package} label={`${ledger.length} stock move${ledger.length === 1 ? '' : 's'}`} n={ledger.length} />
        <ArrowRight className="size-3.5 text-zinc-500" />
        <Step icon={BookOpen} label={`${journal.length} journal line${journal.length === 1 ? '' : 's'}`} n={journal.length} />
        <ArrowRight className="size-3.5 text-zinc-500" />
        <Step icon={Waves} label="What happens next" n={next} />
      </div>

      <Section n={1} title="Document" see={doc.data?.open}>
        {doc.error ? <ErrorNote error={doc.error} /> : (
          <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
            {(doc.data?.facts ?? []).map(([k, v]) => <div key={k} className="flex justify-between gap-3"><dt className="text-zinc-600">{k}</dt><dd className="text-right font-medium">{v}</dd></div>)}
          </dl>
        )}
      </Section>
      <Down />
      <Section n={2} title="Stock ledger">
        {ledger.length === 0 ? <p className="text-sm text-zinc-600">{doc.data?.noStock ?? 'No stock moved.'}</p> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-600"><th className="py-1.5">Item</th><th>Location</th><th className="text-right">Change</th><th className="text-right">On hand there</th><th className="text-right">Cost</th><th className="text-right">Average cost</th><th className="pl-4 text-right">See it on</th></tr></thead>
              <tbody className="divide-y divide-zinc-100">
                {ledger.map((l) => {
                  const after = l.qty_after == null ? null : Number(l.qty_after)
                  const moved = l.avg_before != null && l.avg_after != null && Number(l.avg_before) !== Number(l.avg_after)
                  return (
                    <tr key={l.id}>
                      <td className="py-1.5">{l.item}{l.txn_type === 'sale_kit' && <span className="block text-xs text-zinc-600">used in a gift box</span>}{l.txn_type === 'prod_issue' && <span className="block text-xs text-zinc-600">{a.ref_type === 'transfer' ? 'packed into gift boxes here' : 'issued to production'}</span>}{l.txn_type === 'prod_receipt' && a.ref_type === 'transfer' && <span className="block text-xs text-zinc-600">packed here from components</span>}</td>
                      <td>{l.location}{l.location_kind === 'hold' && <span className="ml-1"><Badge tone="red">Hold</Badge></span>}</td>
                      <td className={cx('num text-right font-semibold', Number(l.qty) < 0 ? 'text-red-700' : 'text-green-700')}>{signed(Number(l.qty), (n) => qty(n, l.uom))}</td>
                      <td className="num text-right">{after == null ? '—' : <>{qty(after - Number(l.qty))} → <b>{qty(after)}</b></>}</td>
                      <td className="num text-right">{money(Number(l.unit_cost))}</td>
                      <td className="num text-right">{moved ? <>{money(Number(l.avg_before))} → <b>{money(Number(l.avg_after))}</b></> : <span className="text-zinc-500">{l.avg_after != null ? 'unchanged' : '—'}</span>}</td>
                      <td className="pl-4 text-right"><See to={`/inventory?open=${l.item_id}`} label="Inventory" /></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Down />
      <Section n={3} title="Books (journal)" see={journal.length ? ['Financials', '/financials'] : undefined}>
        {journal.length === 0 ? <p className="text-sm text-zinc-600">{doc.data?.noBooks ?? 'No journal entry.'}</p> : <>
          <table className="w-full text-sm">
            <thead><tr className="border-b border-zinc-200 text-left text-xs text-zinc-600"><th className="py-1.5">Account</th><th className="text-right">Debit</th><th className="text-right">Credit</th><th className="pl-6">In plain words</th></tr></thead>
            <tbody className="divide-y divide-zinc-100">
              {journal.map((j, i) => (
                <tr key={i}><td className={cx('py-1.5', Number(j.credit) > 0 && 'pl-6')}>{j.name} <span className="text-xs text-zinc-500">{j.account}</span></td>
                  <td className="num text-right">{Number(j.debit) ? money(Number(j.debit)) : ''}</td><td className="num text-right">{Number(j.credit) ? money(Number(j.credit)) : ''}</td>
                  <td className="pl-6 text-zinc-700">{plainWords(j)}</td></tr>
              ))}
            </tbody>
            <tfoot><tr className="border-t border-zinc-200 font-semibold"><td className="py-1.5"><span className="inline-flex items-center gap-1.5">{Math.abs(debits - credits) < 0.005 ? <><CircleCheck className="size-4 text-green-700" />Balanced</> : 'Out of balance'}</span></td><td className="num text-right">{money(debits)}</td><td className="num text-right">{money(credits)}</td><td className="pl-6 text-xs font-normal text-zinc-600">Debits always equal credits</td></tr></tfoot>
          </table>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-zinc-600">Effect on:</span>
            <Chip label="Profit" v={profit} />
            <Chip label="Cash" v={acct('1000')} />
            <Chip label="Inventory" v={acct('1200') + acct('1300')} />
            <Chip label="Owed to suppliers" v={-acct('2000')} />
            <Chip label="Sales tax owed" v={-acct('2100')} />
          </div>
        </>}
      </Section>
      <Down />
      <Section n={4} title={<>What happens next <span className="ml-1 text-xs font-normal text-zinc-600">status as of right now</span></>}>
        {next === 0 && fine.length === 0 ? <p className="text-sm text-zinc-600">Nothing downstream changed.</p> : (
          <ul className="divide-y divide-zinc-100 text-sm">
            {effects.map((e, i) => <Next key={i} see={e.see}>{e.text}</Next>)}
            {reorder.length > 0 && (
              <Next tag={<Badge tone="red">Below reorder point</Badge>} see={['Purchase Orders', '/purchasing']}>
                {reorder.map((x, i) => <span key={x.item_id}>{i > 0 && ' · '}<b>{x.name}</b>: inventory position {qty(Number(x.position), x.uom)} ≤ reorder point {qty(Number(x.rop), x.uom)}</span>)}
                <span className="block text-xs text-zinc-600">Each shows up as a suggested PO (order the EOQ). Inventory position = on hand + on order − committed.</span>
              </Next>
            )}
            {byMrp.length > 0 && (
              <Next tag={<Badge tone="blue">Planned by MRP</Badge>}>
                {byMrp.map((x, i) => <span key={x.item_id}>{i > 0 && ' · '}<Link to={`/mrp?open=${x.item_id}`} className="font-medium text-zinc-900 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-900">{x.name}</Link> {qty(Number(x.on_hand), x.uom)} on hand</span>)}
                <span className="block text-xs text-zinc-600">Things we make, pack or use as ingredients. Their new on hand is the Start of their MRP record; click one to open it.</span>
              </Next>
            )}
            {backorders.length > 0 && (
              <Next tag={<Badge tone="yellow">Backordered</Badge>} see={['Sales Orders', '/sales-orders']}>
                {backorders.map((b, i) => <span key={b.item_id}>{i > 0 && ' · '}<b>{nameOf(b.item_id)}</b>: {qty(Number(b.backordered))} on {b.orders} order{b.orders === 1 ? '' : 's'}, est. {date(b.est_available_date)}</span>)}
              </Next>
            )}
            {fine.length > 0 && (
              <Next tag={<Badge tone="green">Fine</Badge>} see={['Replenishment', '/replenishment']}>
                <span className="text-zinc-700">{fine.length === 1 ? `${fine[0].name} is` : `${fine.length} other items are`} above the reorder point; nothing to order.</span>
              </Next>
            )}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-3 text-xs">
          <span className="text-zinc-600">Screens that updated for everyone:</span>
          {(SCREENS[a.ref_type] ?? []).map(([s, to]) => <Link key={s} to={to} className="rounded-full bg-zinc-100 px-2 py-0.5 text-zinc-700 hover:bg-zinc-200">{s}</Link>)}
        </div>
      </Section>
    </div>
  )
}

// The items a transaction is about (not the components a box or work order pulled), as "50 × Movie Night Box".
function moved(ledger: Ledger[], a: Activity) {
  const main: Record<string, string[]> = { sale: ['sale'], return: ['return'], po_receipt: ['po_receipt'], production: a.kinds.includes('prod_receipt') ? ['prod_receipt'] : ['prod_issue'] }
  const types = main[a.ref_type] ?? []
  const sum = new Map<string, { n: number; uom: string }>()
  for (const l of ledger) if (types.includes(l.txn_type)) {
    const cur = sum.get(l.item) ?? { n: 0, uom: l.uom }
    sum.set(l.item, { n: cur.n + Math.abs(Number(l.qty)), uom: l.uom })
  }
  const parts = [...sum].map(([name, { n, uom }]) => `${qty(n, uom)}${uom === 'lb' ? '' : ' ×'} ${name}`)
  return parts.length <= 3 ? joinAnd(parts) : `${parts.slice(0, 3).join(', ')} and ${parts.length - 3} more`
}
const joinAnd = (p: string[]) => (p.length <= 1 ? p.join('') : `${p.slice(0, -1).join(', ')} and ${p[p.length - 1]}`)

// Each journal line in plain words, by account and side.
const PLAIN: Record<string, [string, string]> = {
  '1000': ['money came in', 'money went out'],
  '1200': ['stock value went up', 'stock value went down'],
  '1300': ['materials went into production', 'finished goods left production'],
  '2000': ['we paid down what we owe suppliers', 'we owe the supplier (bill to pay)'],
  '2100': ['less tax owed to the state', 'tax we collected and owe the state'],
  '4000': ['sales reversed', 'what we earned'],
  '4100': ['discount we gave (lowers revenue)', 'discount reversed'],
  '4200': ['refund for returned goods (lowers revenue)', 'return reversed'],
  '5000': ['what the goods cost us', 'cost of goods put back'],
  '5100': ['stock lost or written off', 'stock found'],
  '5200': ['cost of scrapped units', 'scrap reversed'],
}
function plainWords(j: Journal) {
  const side = Number(j.debit) > 0 ? 0 : 1
  return PLAIN[j.account]?.[side] ?? (j.type === 'expense' ? (side ? 'expense reversed' : 'a cost of running the business') : '')
}

function Step({ icon: Icon, label, n }: { icon: typeof Waves; label: string; n: number }) {
  return <span className={cx('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ring-1 ring-inset', n ? 'bg-gold-50 text-gold-800 ring-gold-300' : 'text-zinc-500 ring-zinc-200')}><Icon className="size-3.5" />{label}</span>
}
function Section({ n, title, see, children }: { n: number; title: ReactNode; see?: [string, string]; children: ReactNode }) {
  return (
    <Card title={<span className="flex items-center gap-2"><span className="flex size-5 items-center justify-center rounded-full bg-zinc-900 text-[11px] font-bold text-white">{n}</span>{title}</span>}
      actions={see && <See to={see[1]} label={see[0]} />}>
      {children}
    </Card>
  )
}
// "See it on" link: opens the screen (and, with ?open=, the exact item or document) where this shows.
function See({ to, label }: { to: string; label: string }) {
  return <Link to={to} className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-gold-800 hover:underline">{label}<ArrowRight className="size-3" /></Link>
}
function Next({ tag, see, children }: { tag?: ReactNode; see?: [string, string]; children: ReactNode }) {
  return (
    <li className="flex items-start justify-between gap-4 py-2">
      <span className="min-w-0">{tag && <span className="mr-2">{tag}</span>}{children}</span>
      {see && <span className="shrink-0 pt-0.5"><See to={see[1]} label={see[0]} /></span>}
    </li>
  )
}
const Down = () => <div className="flex justify-center"><ArrowDown className="size-4 text-zinc-500" /></div>
function Chip({ label, v }: { label: string; v: number }) {
  if (Math.abs(v) < 0.005) return null
  return <span className={cx('rounded-full px-2.5 py-1 font-medium ring-1 ring-inset', v > 0 ? 'bg-green-100 text-green-700 ring-green-200' : 'bg-red-50 text-red-700 ring-red-200')}>{label} {signed(v, money)}</span>
}

// The source document for each kind of transaction, plus effects that only it knows about.
// summary: one plain sentence, given the main items moved ("50 × Movie Night Box"). open: the page that holds the document.
type Effect = { text: ReactNode; see?: [string, string] }
type Doc = { facts: [string, ReactNode][]; summary?: (moved: string) => ReactNode; open?: [string, string]; effects?: Effect[]; itemIds?: number[]; noStock?: string; noBooks?: string }
function useDocument(a: Activity) {
  return useQuery({
    queryKey: [a.ref_type === 'sales_order' ? 'sales_orders' : a.ref_type === 'purchase_order' ? 'purchase_orders' : 'documents', 'ripple-doc', a.ref_type, a.ref_id],
    queryFn: async (): Promise<Doc> => {
      const one = async <T,>(q: PromiseLike<{ data: T | null; error: { message: string } | null }>) => must(q) as Promise<T>
      switch (a.ref_type) {
        case 'sale': {
          const s = await one<{ subtotal: number; discount_total: number; tax: number; total: number; cogs: number; sales_order_id: number | null; tender: string; note: string | null; locations: { name: string }; customers: { name: string } | null; sale_lines: { qty: number; items: { name: string; uom: string } }[] }>(
            supabase.from('sales').select('subtotal, discount_total, tax, total, cogs, sales_order_id, tender, note, locations(name), customers(name), sale_lines(qty, items(name, uom))').eq('id', a.ref_id).single())
          // The rest of a short register line: pickup orders made for it (and the warehouse transfers that fill them).
          const rest = await must(supabase.from('sales_orders').select('id, requested_date, status, locations(name), sales_order_lines(qty, items(name))').eq('rest_of_sale_id', a.ref_id)) as unknown as
            { id: number; requested_date: string; status: string; locations: { name: string }; sales_order_lines: { qty: number; items: { name: string } }[] }[]
          const moves = rest.length ? await must(supabase.from('transfers').select('id, qty, packed, note, items(name), from:locations!transfers_from_location_id_fkey(name), to:locations!transfers_to_location_id_fkey(name)')
              .or(rest.map((o) => `note.like.For ${docNo('sales_order', o.id)}*`).join(','))) as unknown as
            { id: number; qty: number; packed: number; note: string; items: { name: string }; from: { name: string }; to: { name: string } }[] : []
          const sentTo = (s.note ?? '').split('; ').filter((x) => x.includes('customer sent there'))
          // What was sold, from the receipt lines (a box packed at the counter only shows its components in the ledger).
          const sold = s.sale_lines.map((l) => `${qty(Number(l.qty), l.items.uom)}${l.items.uom === 'lb' ? '' : ' ×'} ${l.items.name}`)
          const m = sold.length <= 3 ? joinAnd(sold) : `${sold.slice(0, 3).join(', ')} and ${sold.length - 3} more`
          return {
            facts: [['Store', s.locations.name], ['Customer', s.customers?.name ?? 'Walk-in'], ['Subtotal', money(s.subtotal)], ['Discounts', money(s.discount_total)], ['Tax', money(s.tax)], ['Total paid', `${money(s.total)} (${s.tender})`], ['Cost of goods', money(s.cogs)], ...(s.sales_order_id ? [['Fulfilled', docNo('sales_order', s.sales_order_id)] as [string, ReactNode]] : [])],
            summary: () => <><b>{s.customers?.name ?? 'A walk-in customer'}</b> {s.sales_order_id ? <>picked up {docNo('sales_order', s.sales_order_id)}</> : 'bought'} at {s.locations.name}: {m}, <b>{money(s.total)}</b> paid by {s.tender}. Our cost for the goods was {money(s.cogs)}.
              {rest.map((o) => {
                const tr = moves.find((t) => t.note.startsWith(`For ${docNo('sales_order', o.id)}`))
                return <span key={o.id}> The rest ({o.sales_order_lines.map((l) => `${qty(Number(l.qty))} × ${l.items.name}`).join(', ')}) is on pickup order <b>{docNo('sales_order', o.id)}</b> at {o.locations.name} for {date(o.requested_date)}{tr ? <>, {Number(tr.packed) ? `${qty(Number(tr.packed))} packed and ` : ''}moved from the {tr.from.name} ({docNo('transfer', tr.id)})</> : ''}.</span>
              })}
              {sentTo.map((x) => <span key={x}> The customer was sent elsewhere for the rest: {x.replace(' (customer sent there)', '')}.</span>)}</>,
            open: s.sales_order_id ? ['Sales Orders', `/sales-orders?open=${s.sales_order_id}`] : undefined,
            // Where the rest comes from: shown first in What happens next, each with its link.
            effects: [
              ...rest.map((o) => {
                const tr = moves.find((t) => t.note.startsWith(`For ${docNo('sales_order', o.id)}`))
                return { text: <><Badge tone="blue">Rest of this sale</Badge><span className="ml-2">{o.sales_order_lines.map((l) => `${qty(Number(l.qty))} × ${l.items.name}`).join(', ')} on <b>{docNo('sales_order', o.id)}</b>, pickup at {o.locations.name} {date(o.requested_date)}{tr ? <> · {Number(tr.packed) ? `${qty(Number(tr.packed))} packed at ${tr.from.name}, ` : ''}stock moved {tr.from.name} → {tr.to.name} on {docNo('transfer', tr.id)}</> : ' · waiting for the next delivery'} · {o.status}</span></>, see: ['Sales Orders', `/sales-orders?open=${o.id}`] as [string, string] }
              }),
              ...sentTo.map((x) => ({ text: <><Badge tone="gray">Rest of this sale</Badge><span className="ml-2">{x.replace(' (customer sent there)', '')}: the cashier sent the customer there (nothing held).</span></> })),
            ],
          }
        }
        case 'return': {
          const x = await one<{ kind: string; sale_id: number; refund_total: number; cogs_reversed: number; exchange_sale_id: number | null; override_reason: string | null; locations: { name: string }; return_lines: { qty: number; items: { name: string }; locations: { kind: string } }[] }>(
            supabase.from('returns').select('kind, sale_id, refund_total, cogs_reversed, exchange_sale_id, override_reason, locations(name), return_lines(qty, items(name), locations!return_lines_to_location_id_fkey(kind))').eq('id', a.ref_id).single())
          const held = x.return_lines.filter((l) => l.locations?.kind === 'hold')
          return {
            facts: [['Original receipt', docNo('sale', x.sale_id)], ['Store', x.locations.name], ['Refund', money(x.refund_total)], ['Cost put back', money(x.cogs_reversed)], ...(x.exchange_sale_id ? [['Exchanged for', docNo('sale', x.exchange_sale_id)] as [string, ReactNode]] : []),
              ...(x.override_reason ? [['Past return window', `Manager exception: ${x.override_reason}`] as [string, ReactNode]] : [])],
            summary: (m) => <>{x.locations.name} took back {m} from receipt {docNo('sale', x.sale_id)}{x.exchange_sale_id ? <> as an exchange ({docNo('sale', x.exchange_sale_id)})</> : <> and refunded <b>{money(x.refund_total)}</b></>}.
              {x.override_reason && <> The receipt was past the return window, so a manager approved it: <i>{x.override_reason}</i>.</>}</>,
            open: ['Returns', '/returns'],
            // Quality returns wait in Returns Hold until someone inspects them: scrap (write-off) or back to the shelf.
            effects: [
              ...(x.override_reason ? [{ text: <><Badge tone="yellow">Policy exception</Badge><span className="ml-2">Past the return window, approved by a manager: {x.override_reason}</span></> }] : []),
              ...(held.length ? [{ text: <><Badge tone="red">Returns Hold</Badge><span className="ml-2">{held.map((l) => `${qty(Number(l.qty))} × ${l.items.name}`).join(', ')} waiting for inspection: scrap it (written off to Inventory Shrink) or put it back on a shelf.</span></>, see: ['Returns', '/returns'] as [string, string] }] : []),
            ],
          }
        }
        case 'transfer': {
          const x = await one<{ qty: number; packed: number; note: string | null; items: { name: string }; from: { name: string }; to: { name: string } }>(
            supabase.from('transfers').select('qty, packed, note, items(name), from:locations!transfers_from_location_id_fkey(name), to:locations!transfers_to_location_id_fkey(name)').eq('id', a.ref_id).single())
          return {
            facts: [['Item', x.items.name], ['Quantity', qty(x.qty)], ['From', x.from.name], ['To', x.to.name], ...(Number(x.packed) ? [['Packed first', `${qty(Number(x.packed))} at ${x.from.name}, from components`] as [string, ReactNode]] : []), ...(x.note ? [['Note', x.note] as [string, ReactNode]] : [])],
            // Gift boxes the sending location didn't have packed yet are packed there first (components → boxes, same cost).
            summary: () => Number(x.packed)
              ? <>Packed <b>{qty(Number(x.packed))} × {x.items.name}</b> at {x.from.name} from its components, then moved <b>{qty(x.qty)}</b> to {x.to.name}. Components became boxes at the same cost and the company owns the same stock, so the books don't change.</>
              : <>Moved <b>{qty(x.qty)} × {x.items.name}</b> from {x.from.name} to {x.to.name}. The company owns the same stock, so the books don't change.</>,
            open: ['Transfers & Counts', '/moves'],
            noBooks: 'No journal entry: the company owns the same stock, just in a different place.',
          }
        }
        case 'adjustment': {
          const x = await one<{ qty_before: number; qty_after: number; delta: number; reason_code: string; items: { name: string }; locations: { name: string }; reason_codes: { label: string } }>(
            supabase.from('adjustments').select('qty_before, qty_after, delta, reason_code, items(name), locations(name), reason_codes(label)').eq('id', a.ref_id).single())
          return {
            facts: [['Item', x.items.name], ['Location', x.locations.name], ['Reason', x.reason_codes.label], ['Counted', `${qty(x.qty_before)} → ${qty(x.qty_after)}`]],
            summary: () => <><b>{x.items.name}</b> at {x.locations.name} went from {qty(x.qty_before)} to {qty(x.qty_after)} ({x.reason_codes.label.toLowerCase()}).</>,
            open: ['Transfers & Counts', '/moves'],
          }
        }
        case 'po_receipt': {
          const x = await one<{ po_id: number; locations: { name: string }; purchase_orders: { expected_date: string; status: string; suppliers: { name: string; payment_terms: string } }; supplier_bills: { amount: number; due_date: string }[] }>(
            supabase.from('po_receipts').select('po_id, locations(name), purchase_orders(expected_date, status, suppliers(name, payment_terms)), supplier_bills(amount, due_date)').eq('id', a.ref_id).single())
          const got = new Date(a.ts).toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
          const late = Math.round((Date.parse(got) - Date.parse(x.purchase_orders.expected_date)) / 864e5)
          const bill = x.supplier_bills[0]
          return {
            facts: [['Purchase order', docNo('purchase_order', x.po_id)], ['Supplier', x.purchase_orders.suppliers.name], ['Received at', x.locations.name], ['Expected', date(x.purchase_orders.expected_date)], ['PO status now', x.purchase_orders.status]],
            summary: (m) => <><b>{x.purchase_orders.suppliers.name}</b> delivered {m} to {x.locations.name} on {docNo('purchase_order', x.po_id)}, {late <= 0 ? 'on time' : `${late} day${late === 1 ? '' : 's'} late`}.{bill ? <> We now owe them <b>{money(bill.amount)}</b>, due {date(bill.due_date)}.</> : ''}</>,
            open: ['Purchase Orders', `/purchasing?open=${x.po_id}`],
            effects: [
              ...(bill ? [{ text: <><Badge tone="gray">Supplier bill</Badge> <span className="ml-2"><b>{money(bill.amount)}</b> owed to {x.purchase_orders.suppliers.name}, due {date(bill.due_date)} ({x.purchase_orders.suppliers.payment_terms}).</span></>, see: ['Purchase Orders', `/purchasing?open=${x.po_id}`] as [string, string] }] : []),
              { text: <><Badge tone="gray">Scorecard</Badge> <span className="ml-2">Arrived {late <= 0 ? <Badge tone="green">on time</Badge> : <Badge tone="red">{late} days late</Badge>} against the expected date.</span></>, see: ['Suppliers', '/suppliers'] },
            ],
          }
        }
        case 'production': {
          const x = await one<{ item_id: number; status: string; qty_planned: number; qty_started: number | null; qty_good: number | null; qty_scrapped: number | null; material_cost: number | null; unit_cost: number | null; items: { name: string }; locations: { name: string } }>(
            supabase.from('production_orders').select('item_id, status, qty_planned, qty_started, qty_good, qty_scrapped, material_cost, unit_cost, items(name), locations(name)').eq('id', a.ref_id).single())
          const done = a.kinds.includes('prod_receipt')
          return {
            facts: [['Item', x.items.name], ['Location', x.locations.name], ['Started', qty(Number(x.qty_started ?? 0))], ['Good / scrapped', x.qty_good == null ? '—' : `${qty(x.qty_good)} / ${qty(Number(x.qty_scrapped))}`], ['Material cost', money(x.material_cost)], ['Unit cost', x.unit_cost == null ? '—' : money(x.unit_cost)], ['Status now', x.status]],
            summary: (m) => done
              ? <>{docNo('production', a.ref_id)} finished at {x.locations.name}: <b>{qty(Number(x.qty_good))} × {x.items.name}</b> made{Number(x.qty_scrapped) > 0 ? `, ${qty(Number(x.qty_scrapped))} scrapped` : ''}, at {money(x.unit_cost)} each.</>
              : <>{docNo('production', a.ref_id)} started at {x.locations.name} to make <b>{qty(Number(x.qty_started ?? 0))} × {x.items.name}</b>: it took {m} off the shelf.</>,
            open: ['Production', `/production?open=${a.ref_id}`],
          }
        }
        case 'bill_payment': {
          const x = await one<{ amount: number; due_date: string; po_id: number; suppliers: { name: string } }>(supabase.from('supplier_bills').select('amount, due_date, po_id, suppliers(name)').eq('id', a.ref_id).single())
          return {
            facts: [['Supplier', x.suppliers.name], ['Amount', money(x.amount)], ['Was due', date(x.due_date)], ['For', docNo('purchase_order', x.po_id)]],
            summary: () => <>We paid <b>{x.suppliers.name} {money(x.amount)}</b> for {docNo('purchase_order', x.po_id)}. Cash went down and so did what we owe them; profit doesn't change.</>,
            open: ['Purchase Orders', `/purchasing?open=${x.po_id}`],
            noStock: 'No stock moved: paying a bill only settles what is owed.',
          }
        }
        case 'expense': {
          const x = await one<{ amount: number; memo: string | null; accounts: { name: string } }>(supabase.from('expenses').select('amount, memo, accounts(name)').eq('id', a.ref_id).single())
          return {
            facts: [['Account', x.accounts.name], ['Amount', money(x.amount)], ['Memo', x.memo ?? '—']],
            summary: () => <>We recorded <b>{money(x.amount)}</b> of {x.accounts.name.toLowerCase()}{x.memo ? ` (${x.memo})` : ''}. It lowers profit and cash.</>,
            open: ['Financials', '/financials'],
            noStock: 'No stock moved.',
          }
        }
        case 'sales_order': {
          const lines = await one<{ item_id: number; item_name: string; qty: number; backordered: number; est_available_date: string | null; eta_why: string | null; requested_date: string; status: string }[]>(
            supabase.from('v_sales_order_lines').select('item_id, item_name, qty, backordered, est_available_date, eta_why, requested_date, status').eq('sales_order_id', a.ref_id))
          const o = await one<{ requested_date: string; status: string; source: string; rest_of_sale_id: number | null; customers: { name: string }; locations: { name: string } }>(
            supabase.from('sales_orders').select('requested_date, status, source, rest_of_sale_id, customers(name), locations(name)').eq('id', a.ref_id).single())
          const wk = mrpWeek(o.requested_date)
          return {
            facts: [['Customer', o.customers.name], ['Pickup', `${o.locations.name}, ${date(o.requested_date)}`], ['Placed', o.rest_of_sale_id ? `At the register: the rest of ${docNo('sale', o.rest_of_sale_id)}` : o.source === 'portal' ? 'Online (customer)' : 'By staff'], ['Status now', o.status]],
            summary: () => <><b>{o.customers.name}</b> {o.source === 'portal' ? 'ordered online' : 'ordered through staff'}: {joinAnd(lines.map((l) => `${qty(Number(l.qty))} × ${l.item_name}`))}, for pickup at {o.locations.name} on {date(o.requested_date)}. Nothing moves or gets booked until it's handed over.</>,
            open: ['Sales Orders', `/sales-orders?open=${a.ref_id}`],
            itemIds: [],
            effects: o.status === 'placed' ? lines.map((l) => ({
              text: <>{Number(l.backordered) > 0 ? <Badge tone="yellow">{qty(Number(l.backordered))} backordered</Badge> : <Badge tone="green">Stock reserved</Badge>}<span className="ml-2"><b>{qty(Number(l.qty))} {l.item_name}</b> added to MRP gross requirements, week {wk}{wk === 1 && o.requested_date < addDays(today(), 0) ? ' (overdue)' : ''}{Number(l.backordered) > 0 ? `; est. available ${date(l.est_available_date)}${l.eta_why ? ` (${l.eta_why})` : ''}` : ''}.</span></>,
              see: ['MRP', `/mrp?open=${l.item_id}`] as [string, string],
            })) : [{ text: <>This order is now {o.status}, so it no longer counts as demand.</> }],
            noStock: 'No stock moved: a placed order is demand. It claims stock in pickup-date order and shows up in MRP.',
            noBooks: 'No journal entry until the order is fulfilled (then it posts as a sale).',
          }
        }
        case 'purchase_order': {
          const p = await one<{ expected_date: string; status: string; suppliers: { name: string }; po_lines: { item_id: number; qty_ordered: number; qty_received: number; items: { name: string; uom: string } }[] }>(
            supabase.from('purchase_orders').select('expected_date, status, suppliers(name), po_lines(item_id, qty_ordered, qty_received, items(name, uom))').eq('id', a.ref_id).single())
          const wk = mrpWeek(p.expected_date)
          return {
            facts: [['Supplier', p.suppliers.name], ['Expected', date(p.expected_date)], ['Status now', p.status], ['Lines', String(p.po_lines.length)]],
            summary: () => <>We sent {docNo('purchase_order', a.ref_id)} to <b>{p.suppliers.name}</b> for {joinAnd(p.po_lines.map((l) => `${qty(Number(l.qty_ordered), l.items.uom)}${l.items.uom === 'lb' ? '' : ' ×'} ${l.items.name}`))}, expected {date(p.expected_date)}. Nothing is booked until it arrives.</>,
            open: ['Purchase Orders', `/purchasing?open=${a.ref_id}`],
            itemIds: p.po_lines.map((l) => l.item_id),
            effects: p.po_lines.map((l) => ({
              text: <><Badge tone="gray">On order</Badge><span className="ml-2"><b>{qty(Number(l.qty_ordered), l.items.uom)} {l.items.name}</b>: a scheduled receipt in MRP week {wk}, counts as on order for the reorder point, and sets backorder dates.</span></>,
              see: ['MRP', `/mrp?open=${l.item_id}`] as [string, string],
            })),
            noStock: 'No stock moved yet: it arrives when the PO is received.',
            noBooks: 'No journal entry until the goods arrive (then Dr Inventory / Cr Accounts Payable).',
          }
        }
        default: return { facts: [] }
      }
    },
  })
}
