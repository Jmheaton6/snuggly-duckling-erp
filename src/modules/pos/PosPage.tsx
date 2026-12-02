import { useMemo, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ClipboardList, Minus, Plus, Trash2 } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/auth'
import { findByCode, useAvailability, useBoms, useCustomers, useEta, useItems, useLocations, useSettings } from '../../lib/queries'
import { addDays, date, docNo, money, nextOpenDay, qty as fmtQty, today } from '../../lib/format'
import { useToast } from '../../lib/toast'
import type { ItemOverview, Location } from '../../lib/types'
import { ScanInput } from '../../components/ScanInput'
import { useQtyPrompt } from '../../components/QtyPrompt'
import { ReceiptModal } from '../../components/Receipt'
import { Badge, Button, Card, ErrorNote, Field, Input, PageHeader, Select, Spinner, cx } from '../../components/ui'

// rest: what happens to the units this store doesn't have (carried out by rest_of_sale right after the charge).
type Rest = { qty: number; plan: 'other_store' | 'warehouse' | 'later'; location: number; date?: string; label: string; needsCustomer: boolean }
type Line = { item_id: number; qty: number; discount: number; rest?: Rest }
const round2 = (n: number) => Math.round(n * 100) / 100

export function PosPage() {
  const { profile } = useAuth()
  const { data: items, isLoading } = useItems()
  const { data: locations } = useLocations()
  const { data: customers } = useCustomers()
  const availability = useAvailability()
  const { data: boms } = useBoms()
  const settings = useSettings()
  const qc = useQueryClient()
  const toast = useToast()

  const stores = (locations ?? []).filter((l) => l.kind === 'store')
  const [locationId, setLocationId] = useState<number | null>(null)
  const store = locationId ?? (stores.find((s) => s.id === profile?.home_location_id) ?? stores[0])?.id
  const [cart, setCart] = useState<Line[]>([])
  const [category, setCategory] = useState('')
  const [search, setSearch] = useState('')
  const [discMode, setDiscMode] = useState<'%' | '$'>('%')
  const [discValue, setDiscValue] = useState('')
  const [customerId, setCustomerId] = useState('')
  const [tender, setTender] = useState<'card' | 'cash'>('card')
  const [cashGiven, setCashGiven] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [receipt, setReceipt] = useState<number | null>(null)

  const sellable = useMemo(() => (items ?? []).filter((i) => i.kind !== 'component' && i.active), [items])
  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items])
  const categories = [...new Set(sellable.map((i) => i.category))]
  const shown = sellable.filter((i) => (!category || i.category === category) && (!search || i.name.toLowerCase().includes(search.toLowerCase())))
  const avail = (id: number) => (store ? availability.at(id, store)?.available ?? 0 : 0)
  const inCart = (id: number) => cart.find((l) => l.item_id === id)?.qty ?? 0
  const storeLoc = (locations ?? []).find((l) => l.id === store)
  const onHandHere = (id: number) => Number(byId.get(id)?.by_location[storeLoc?.code ?? ''] ?? 0)

  const qtyPrompt = useQtyPrompt((code) => onScan(code))
  function add(item: ItemOverview, n = 1) {
    if (item.kind === 'component') { toast(`${item.name} is a component and isn't sold on its own`, 'error'); return }
    // More than this store has is fine: the line shows its options (another store, a pickup order, or fewer).
    setCart((c) => {
      const line = c.find((l) => l.item_id === item.id)
      return line ? c.map((l) => (l.item_id === item.id ? { ...l, qty: l.qty + (l.rest?.qty ?? 0) + n, rest: undefined } : l)) : [...c, { item_id: item.id, qty: n, discount: 0 }]
    })
  }
  // A line discount can't be more than the line itself (the database refuses it too).
  const lineGross = (id: number, q: number) => round2(q * (byId.get(id)?.price ?? 0))
  const setQty = (id: number, q: number) => setCart((c) => (q <= 0 ? c.filter((l) => l.item_id !== id)
    : c.map((l) => (l.item_id === id ? { ...l, qty: q, rest: undefined, discount: Math.min(l.discount, lineGross(id, q)) } : l))))
  // None here: "send them to another store" or "don't order it" just takes the line off; a pickup order stays as a $0 line.
  function choosePlan(id: number, here: number, rest?: Rest) {
    if (here <= 0 && rest?.plan !== 'warehouse' && rest?.plan !== 'later') {
      if (rest) toast(`Tell the customer: ${rest.label.replace('customer sent to ', '')} has ${byId.get(id)?.name}`)
      setQty(id, 0); return
    }
    setCart((c) => c.map((l) => (l.item_id === id ? { ...l, qty: here, rest, discount: Math.min(l.discount, lineGross(id, here)) } : l)))
  }
  const setLineDisc = (id: number, d: number) => setCart((c) => c.map((l) => (l.item_id === id ? { ...l, discount: Math.min(Math.max(0, d), lineGross(id, l.qty)) } : l)))

  // Scan → a quantity window (starts at 1, Enter confirms) → added to the sale.
  function onScan(code: string) {
    const item = findByCode(items, code)
    if (!item) toast(`No item has barcode ${code}`, 'error')
    else if (item.kind === 'component') toast(`${item.name} is a component and isn't sold on its own`, 'error')
    else qtyPrompt.ask({ title: item.name, detail: `${money(item.price)} each · ${Math.max(0, avail(item.id) - inCart(item.id))} available here`, confirm: 'Add to sale', onConfirm: (n) => add(item, n) })
  }

  // Same arithmetic the database uses in post_sale, so the preview matches the receipt.
  const rate = settings.get('tax_rate') ?? 0
  const subtotal = round2(cart.reduce((s, l) => s + round2(l.qty * (byId.get(l.item_id)?.price ?? 0)), 0))
  const lineDisc = round2(cart.reduce((s, l) => s + round2(l.discount), 0))
  const base = subtotal - lineDisc
  const dv = Number(discValue) || 0
  const orderDisc = Math.min(round2(discMode === '%' ? (base * dv) / 100 : dv), Math.max(base, 0))
  const discount = round2(lineDisc + orderDisc)
  const tax = round2((subtotal - discount) * rate)
  const total = round2(subtotal - discount + tax)
  const change = tender === 'cash' && cashGiven ? round2(Number(cashGiven) - total) : null

  // Before Charge: is every line here? A line asking for more than this store has shows its options.
  // Lines can also compete for the same stock (a box packed at the counter uses Colas, and so does a Cola line),
  // so parts are added up across lines the way post_sale uses them: packed boxes first, then components.
  const shortLines = cart.filter((l) => l.qty > avail(l.item_id))
  const need = new Map<number, number>()
  for (const l of cart) {
    const it = byId.get(l.item_id)
    if (!it) continue
    if (it.kind !== 'kit') { need.set(it.id, (need.get(it.id) ?? 0) + l.qty); continue }
    const packed = Math.min(l.qty, onHandHere(it.id))
    need.set(it.id, (need.get(it.id) ?? 0) + packed)
    for (const b of (boms ?? []).filter((b) => b.parent_id === it.id)) need.set(b.component_id, (need.get(b.component_id) ?? 0) + (l.qty - packed) * Number(b.qty_per))
  }
  const shared = shortLines.length ? [] : [...need].filter(([id, n]) => n > onHandHere(id) + 1e-9).map(([id, n]) => ({ item: byId.get(id)!, n, have: onHandHere(id) }))
  const needsCustomer = cart.some((l) => l.rest?.needsCustomer) && !customerId
  const blocked = shortLines.length > 0 || shared.length > 0 || needsCustomer
  // Only pickup orders (nothing in stock here for any line): no sale, no payment now; they pay at pickup.
  const sold = cart.filter((l) => l.qty > 0)

  async function charge() {
    if (!store || !cart.length) return
    setBusy(true); setError(null)
    try {
      const id = sold.length ? await rpc<number>('post_sale', {
        p_location_id: store,
        p_lines: sold.map((l) => ({ item_id: l.item_id, qty: l.qty, discount: l.discount })),
        p_order_discount: orderDisc,
        p_customer_id: customerId ? Number(customerId) : null,
        p_tender: tender,
      }) : null
      // Then the rest of each short line: a pickup order (+ warehouse transfer), or a note that they were sent elsewhere.
      const after: string[] = []
      for (const l of cart.filter((x) => x.rest)) {
        try {
          const so = await rpc<number | null>('rest_of_sale', { p_sale_id: id, p_item_id: l.item_id, p_qty: l.rest!.qty, p_plan: l.rest!.plan, p_location_id: l.rest!.location, p_date: l.rest!.date ?? null,
            p_customer_id: customerId ? Number(customerId) : null, p_store_id: store })
          after.push(so ? `${docNo('sales_order', so)} for ${l.qty ? 'the other ' : ''}${fmtQty(l.rest!.qty)} ${byId.get(l.item_id)?.name}` : `the other ${fmtQty(l.rest!.qty)} at ${l.rest!.label}`)
        } catch (e) { toast(`Sale done, but the rest of ${byId.get(l.item_id)?.name} wasn't ordered: ${e instanceof Error ? e.message : ''}`, 'error') }
      }
      if (id) setReceipt(id)
      setCart([]); setDiscValue(''); setCustomerId(''); setCashGiven(''); setTender('card')
      await qc.invalidateQueries()
      toast(id ? `Sale complete: ${money(total)}${after.length ? ` · ${after.join(' · ')}` : ''}` : `Pickup order placed: ${after.join(' · ')} (paid at pickup)`)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }

  if (isLoading) return <Spinner />
  return (
    <>
      <PageHeader title="Point of Sale"
        description="Scan a label (USB scanner or camera) or tap a product. Completing the sale lowers stock at this store and posts revenue, tax and cost of goods sold."
        actions={
          <Select value={store ?? ''} onChange={(e) => { setLocationId(Number(e.target.value)); setCart([]) }} className="w-52">
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        } />
      <div className="grid gap-4 xl:grid-cols-[1fr_400px]">
        <div className="min-w-0 space-y-3">
          <ScanInput onScan={onScan} autoFocus continuous placeholder="Scan a barcode, or type one and press Enter" />
          <div className="flex flex-wrap items-center gap-2">
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search products…" className="h-8 w-56" />
            {['', ...categories].map((c) => (
              <button key={c || 'all'} onClick={() => setCategory(c)}
                className={cx('rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset', category === c ? 'bg-zinc-900 text-white ring-zinc-900' : 'bg-white text-zinc-700 ring-zinc-300 hover:bg-zinc-50')}>
                {c || 'All'}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {shown.map((i) => {
              const a = avail(i.id) - inCart(i.id)
              return (
                <button key={i.id} onClick={() => add(i)} title={a <= 0 ? 'None here: tap to see where to get it or take a pickup order' : undefined}
                  className={cx('flex min-h-24 flex-col justify-between rounded-lg border border-zinc-200 bg-white p-3 text-left shadow-xs transition hover:border-gold-600 hover:bg-gold-50', a <= 0 && 'bg-zinc-50 text-zinc-600')}>
                  <span className="text-sm font-medium leading-snug">{i.name}</span>
                  <span className="mt-2 flex items-end justify-between">
                    <span className="num font-semibold">{money(i.price)}</span>
                    <span className={cx('text-[11px]', a <= 0 ? 'text-red-600' : a < 5 ? 'text-gold-800' : 'text-zinc-600')}>{a <= 0 ? 'Out here · options' : `${a} here`}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        <Card title={`Current sale · ${cart.reduce((s, l) => s + l.qty, 0)} items`} className="h-fit xl:sticky xl:top-0"
          actions={cart.length > 0 && <Button size="sm" variant="ghost" onClick={() => setCart([])}>Clear</Button>}>
          {cart.length === 0 ? <p className="py-8 text-center text-sm text-zinc-600">Scan or tap a product to start a sale.</p> : (
            <ul className="-mx-1 mb-3 max-h-[42vh] divide-y divide-zinc-100 overflow-y-auto">
              {cart.map((l) => {
                const it = byId.get(l.item_id)!
                return (
                  <li key={l.item_id} className="px-1 py-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{it.name}</p>
                        <p className="text-xs text-zinc-600">{money(it.price)} each{it.kind === 'kit' && <> · <Badge tone="purple">packed at counter</Badge></>}</p>
                      </div>
                      <p className="num text-sm font-semibold">{money(round2(l.qty * it.price) - l.discount)}</p>
                    </div>
                    <div className="mt-1.5 flex items-center gap-2">
                      <div className="flex items-center rounded-md border border-zinc-300">
                        <button onClick={() => setQty(l.item_id, l.qty - 1)} className="px-2 py-1 text-zinc-600 hover:text-zinc-900" aria-label="Less"><Minus className="size-3.5" /></button>
                        <input type="number" min="1" inputMode="numeric" value={l.qty} aria-label={`Quantity of ${it.name}`} onFocus={(e) => e.target.select()}
                          onChange={(e) => setQty(l.item_id, Math.floor(Number(e.target.value) || 0))} className="num w-12 border-x border-zinc-300 py-1 text-center text-sm [appearance:textfield] focus:outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
                        <button onClick={() => setQty(l.item_id, l.qty + 1)} className="px-2 py-1 text-zinc-600 hover:text-zinc-900" aria-label="More"><Plus className="size-3.5" /></button>
                      </div>
                      <label className="flex items-center gap-1 text-xs text-zinc-600">
                        Line discount $
                        <input type="number" min="0" step="0.01" value={l.discount || ''} onChange={(e) => setLineDisc(l.item_id, Number(e.target.value))}
                          className="h-7 w-16 rounded border border-zinc-300 px-1.5 text-right text-xs" />
                      </label>
                      <button onClick={() => setQty(l.item_id, 0)} className="ml-auto text-zinc-500 hover:text-red-600" aria-label="Remove"><Trash2 className="size-4" /></button>
                    </div>
                    {l.qty > avail(l.item_id) && store && (
                      <ShortOptions item={it} want={l.qty} here={Math.max(0, avail(l.item_id))} store={store} locations={locations ?? []} at={availability.at} customerId={customerId}
                        customers={customers ?? []} onCustomer={setCustomerId} onChoose={(rest) => choosePlan(l.item_id, Math.max(0, avail(l.item_id)), rest)} />
                    )}
                    {l.rest && (
                      <p className="mt-1.5 flex items-start justify-between gap-2 rounded-md bg-green-50 px-2.5 py-1.5 text-xs text-green-900">
                        <span><b className="font-medium">{l.qty ? 'The other' : 'All'} {fmtQty(l.rest.qty)}:</b> {l.rest.label}{l.rest.plan !== 'other_store' && ' (made when you charge)'}</span>
                        <button onClick={() => setQty(l.item_id, l.qty + l.rest!.qty)} className="shrink-0 font-medium text-green-800 hover:underline">Change</button>
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          <div className="space-y-3 border-t border-zinc-100 pt-3">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Order discount">
                <div className="flex">
                  <Input type="number" min="0" step="0.01" value={discValue} onChange={(e) => setDiscValue(e.target.value)} className="rounded-r-none" placeholder="0" />
                  <button onClick={() => setDiscMode(discMode === '%' ? '$' : '%')} className="h-9 rounded-r-md border border-l-0 border-zinc-300 bg-zinc-50 px-2.5 text-sm font-medium" title="Switch between percent and dollars">{discMode}</button>
                </div>
              </Field>
              <Field label="Customer (optional)">
                <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                  <option value="">Walk-in</option>
                  {(customers ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              </Field>
            </div>
            <dl className="num space-y-1 text-sm">
              <div className="flex justify-between"><dt className="text-zinc-700">Subtotal</dt><dd>{money(subtotal)}</dd></div>
              {discount > 0 && <div className="flex justify-between text-green-700"><dt>Discounts</dt><dd>−{money(discount)}</dd></div>}
              <div className="flex justify-between"><dt className="text-zinc-700">Sales tax ({(rate * 100).toFixed(2)}%)</dt><dd>{money(tax)}</dd></div>
              <div className="flex justify-between border-t border-zinc-100 pt-1 text-lg font-semibold"><dt>Total</dt><dd>{money(total)}</dd></div>
            </dl>
            <div className="grid grid-cols-2 gap-2">
              {(['card', 'cash'] as const).map((t) => (
                <button key={t} onClick={() => setTender(t)}
                  className={cx('h-9 rounded-md text-sm font-medium ring-1 ring-inset', tender === t ? 'bg-gold-50 ring-gold-700' : 'ring-zinc-300 hover:bg-zinc-50')}>
                  {t === 'card' ? 'Card' : 'Cash'}
                </button>
              ))}
            </div>
            {tender === 'cash' && (
              <Field label="Cash received">
                <Input type="number" min="0" step="0.01" value={cashGiven} onChange={(e) => setCashGiven(e.target.value)} placeholder={total.toFixed(2)} />
                {change != null && <p className={cx('mt-1 text-sm font-medium', change < 0 ? 'text-red-600' : 'text-green-700')}>{change < 0 ? `Short ${money(-change)}` : `Change due ${money(change)}`}</p>}
              </Field>
            )}
            <ErrorNote error={error} />
            {shared.map(({ item, n, have }) => (
              <p key={item.id} className="flex gap-1.5 rounded-md bg-gold-50 px-2.5 py-2 text-xs text-gold-900"><AlertTriangle className="mt-px size-3.5 shrink-0" />
                <span>These lines need {fmtQty(n)} {item.name} between them (boxes are packed from it too), and this store has {fmtQty(have)}. Lower a quantity first.</span></p>
            ))}
            <Button variant="primary" className="h-11 w-full text-base" busy={busy} disabled={!cart.length || blocked || (change != null && change < 0)} onClick={charge}>
              {shortLines.length ? 'Pick an option for the short lines first' : needsCustomer ? 'Pick the customer for the pickup order' : sold.length ? `Charge ${money(total)}` : 'Place pickup order (paid at pickup)'}
            </Button>
          </div>
        </Card>
      </div>
      <ReceiptModal saleId={receipt} onClose={() => setReceipt(null)} />
      {qtyPrompt.prompt}
    </>
  )
}

// What the customer can do when they want more than this store has. They buy what's here (maybe none), and the rest:
// 1. at another store that has it (the cashier tells them; noted on the sale), or
// 2. here tomorrow from the warehouse (pickup order + the warehouse → store transfer, made when you charge), or
// 3. not at all: just buy what's here.
const WAREHOUSE_DAYS = 1   // warehouse → store: overnight
function ShortOptions({ item, want, here, store, locations, at, customerId, customers, onCustomer, onChoose }: {
  item: ItemOverview; want: number; here: number; store: number; locations: Location[]
  at: (itemId: number, locationId: number) => { available: number; eta: string } | undefined; customerId: string
  customers: { id: number; name: string }[]; onCustomer: (id: string) => void; onChoose: (rest?: Rest) => void
}) {
  const toast = useToast()
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  // A walk-in who orders the rest just gives a name (phone optional): they're added as a customer so the
  // pickup order is in their name, and the sale is attached to them too.
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const rest = want - here
  const day = (d: string) => date(d).replace(/, \d{4}$/, '')   // "Dec 2": the year only makes the line wrap
  const has = (l: Location) => Math.max(0, Number(at(item.id, l.id)?.available ?? 0))
  const stores = locations.filter((l) => l.kind === 'store' && l.id !== store && has(l) > 0).sort((a, b) => has(b) - has(a))
  const other = stores.find((l) => has(l) >= rest)
  const warehouse = locations.find((l) => l.kind === 'warehouse')
  const fromWarehouse = warehouse ? has(warehouse) : 0
  const tomorrow = nextOpenDay(addDays(today(), WAREHOUSE_DAYS))
  const ships = !!warehouse && fromWarehouse >= rest
  // Not enough at the warehouse: the same date the pickup order will show (deliveries on the way, or for boxes and
  // made items, when their ingredients arrive + a day to make).
  const eta = useEta(item.id, ships ? 0 : rest, store)
  const ready = ships ? tomorrow : nextOpenDay(eta.data && eta.data.date > tomorrow ? eta.data.date : tomorrow)
  async function orderRest() {
    setBusy(true)
    try {
      if (!customerId) {
        const known = customers.find((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase())
        const cid = known?.id ?? (await must(supabase.from('customers').insert({ name: name.trim(), phone: phone.trim() || null, kind: 'individual' }).select('id').single()) as { id: number }).id
        await qc.invalidateQueries({ queryKey: ['customers'] })
        onCustomer(String(cid))
      }
      onChoose(ships
        ? { qty: rest, plan: 'warehouse', location: warehouse!.id, date: tomorrow, needsCustomer: true, label: `pickup order here for ${day(tomorrow)}, shipped from the warehouse` }
        : { qty: rest, plan: 'later', location: store, date: ready, needsCustomer: true, label: `pickup order here for ${day(ready)}` })
    } catch (e) { toast(e instanceof Error ? e.message : 'That didn\'t work', 'error') } finally { setBusy(false) }
  }
  const input = 'h-8 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-2 text-xs focus:border-gold-700 focus:outline-none'
  return (
    <div className="mt-2 rounded-md border border-gold-300 bg-gold-50 p-2.5 text-xs text-zinc-800">
      <p className="font-semibold text-gold-900">{here ? `Only ${fmtQty(here)} here` : 'None here'} · customer wants {fmtQty(want)}</p>
      <div className="mt-2 space-y-2.5">
        <Option n={1} title={here ? `Buy ${fmtQty(here)} here, get the other ${fmtQty(rest)} at another store` : `Get all ${fmtQty(rest)} at another store`}>
          {other ? <>{other.name} has {fmtQty(has(other))}. Tell the customer to pick {here ? 'the rest' : 'them'} up there.</>
            : stores.length ? <>Not enough at another store ({stores.map((l) => `${l.name} has ${fmtQty(has(l))}`).join(' · ')}).</> : 'No other store has it.'}
          {other && <Button size="sm" className="mt-1.5 w-full justify-center" onClick={() => onChoose({ qty: rest, plan: 'other_store', location: other.id, needsCustomer: false, label: `customer sent to ${other.name}` })}>
            {here ? `Sell ${fmtQty(here)} here, send them to ${other.name.replace(' Store', '')}` : `Send them to ${other.name.replace(' Store', '')}`}</Button>}
        </Option>
        <Option n={2} title={here ? `Buy ${fmtQty(here)} here, get the other ${fmtQty(rest)} here ${ships ? 'tomorrow' : 'later'}` : `Pickup order for all ${fmtQty(rest)} here ${ships ? 'tomorrow' : 'later'}`}>
          {ships ? <>The warehouse has {fmtQty(fromWarehouse)}; it ships tonight and is ready here {day(tomorrow)}.</>
            : <>The warehouse has only {fmtQty(fromWarehouse)}; {here ? 'the rest' : 'they'} should be here by {eta.data ? day(ready) : '…'}.{eta.data && <span className="block text-zinc-600">Because: {eta.data.why}</span>}</>}
          {!here && <> Nothing is charged now; they pay at pickup.</>}
          {!customerId && (
            <div className="mt-1.5 grid grid-cols-[1fr_7.5rem] gap-1.5">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Customer name" aria-label="Customer name for the pickup order" className={input} />
              <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Phone (optional)" aria-label="Customer phone" className={input} />
            </div>
          )}
          <Button size="sm" className="mt-1.5 w-full justify-center" disabled={(!customerId && !name.trim()) || (!ships && !eta.data)} busy={busy} onClick={orderRest}>
            <ClipboardList className="size-3.5" />{here ? `Sell ${fmtQty(here)} now + order ${fmtQty(rest)} for ${day(ready)}` : `Order ${fmtQty(rest)} for pickup ${day(ready)}`}
          </Button>
        </Option>
        <Option n={3} title={here ? `Just buy the ${fmtQty(here)} here` : 'Don\'t order it'}>
          <Button size="sm" className="mt-1 w-full justify-center" onClick={() => onChoose(undefined)}>{here ? `Sell ${fmtQty(here)} only` : 'Take it off the sale'}</Button>
        </Option>
      </div>
    </div>
  )
}

function Option({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-2">
      <span className="mt-px grid size-4 shrink-0 place-items-center rounded-full bg-gold-500 text-[10px] font-bold text-zinc-900">{n}</span>
      <div className="min-w-0 flex-1"><p className="font-medium text-zinc-900">{title}</p><div className="text-zinc-700">{children}</div></div>
    </div>
  )
}
