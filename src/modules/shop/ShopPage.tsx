import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Camera, ChevronUp, LogOut, MapPin, Minus, Plus, Search, ShoppingBag, X } from 'lucide-react'
import { must, rpc, supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/auth'
import { findByCode, useEta, useLocations, useSettings } from '../../lib/queries'
import { addDays, date, docNo, isSunday, money, nextOpenDay, today } from '../../lib/format'
import { useRealtimeSync } from '../../lib/realtime'
import { useToast } from '../../lib/toast'
import type { Availability, Item, SalesOrderLineRow, SalesOrderRow } from '../../lib/types'
import { Badge, Button, Card, ErrorNote, Field, Input, Select, Spinner, cx } from '../../components/ui'
import { Logo } from '../../app/Shell'
import { CameraScanner } from '../../components/ScanInput'
import { useQtyPrompt } from '../../components/QtyPrompt'

const STATUS: Record<string, { label: string; tone: 'yellow' | 'blue' | 'green' | 'gray' }> = {
  placed: { label: 'Order placed', tone: 'yellow' }, fulfilled: { label: 'Ready for pickup', tone: 'blue' },
  closed: { label: 'Picked up', tone: 'green' }, cancelled: { label: 'Cancelled', tone: 'gray' },
}

// Customer-facing portal: live stock by location, ordering for pickup, and the customer's own orders.
export function ShopPage() {
  const { profile, session, signOut } = useAuth()
  const { data: locations } = useLocations()
  useRealtimeSync(session?.user.id, () => '')
  const qc = useQueryClient()
  const toast = useToast()
  const [term, setTerm] = useState('')
  const [cart, setCart] = useState<Record<number, number>>({})
  const [pickupAt, setPickupAt] = useState('1')
  const [pickupOn, setPickupOn] = useState(nextOpenDay(addDays(today(), 1)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [scanning, setScanning] = useState(false)
  const [scanMsg, setScanMsg] = useState<string | undefined>(undefined)
  const [lastScanned, setLastScanned] = useState<number | null>(null)
  const orderRef = useRef<HTMLDivElement>(null)

  const catalog = useQuery({
    queryKey: ['items', 'stock', 'shop'],
    queryFn: async () => {
      const [items, stock] = await Promise.all([
        must(supabase.from('items').select('*').neq('kind', 'component').eq('active', true).order('category').order('name')) as Promise<Item[]>,
        rpc<Availability[]>('item_availability'),
      ])
      return { items, stock }
    },
  })
  const orders = useQuery({
    queryKey: ['sales_orders', 'mine'],
    queryFn: async () => {
      const list = await must(supabase.from('v_sales_orders').select('*').order('id', { ascending: false }).limit(15)) as SalesOrderRow[]
      const lines = list.length ? await must(supabase.from('v_sales_order_lines').select('*').in('sales_order_id', list.map((o) => o.id))) as SalesOrderLineRow[] : []
      return list.map((o) => ({ ...o, items: lines.filter((l) => l.sales_order_id === o.id) }))
    },
  })

  // Stores for everyone; the Warehouse & Kitchen only for business customers with a large order (Settings).
  const me = useQuery({ queryKey: ['customers', 'me', profile?.customer_id], enabled: !!profile?.customer_id,
    queryFn: () => must(supabase.from('customers').select('kind').eq('id', profile!.customer_id!).single()) as Promise<{ kind: string }> })
  const minWarehouse = Number(useSettings().get('warehouse_pickup_min') ?? 250)
  const business = me.data?.kind === 'business'
  const pickup = (locations ?? []).filter((l) => l.kind === 'store' || (l.kind === 'warehouse' && business))
  const avail = (itemId: number, loc: number) => catalog.data?.stock.find((s) => s.item_id === itemId && s.location_id === loc)
  const items = (catalog.data?.items ?? []).filter((i) => !term || i.name.toLowerCase().includes(term.toLowerCase()))
  const byId = new Map((catalog.data?.items ?? []).map((i) => [i.id, i]))
  const cartLines = Object.entries(cart).filter(([, n]) => n > 0).map(([id, n]) => ({ item: byId.get(Number(id))!, n })).filter((l) => l.item)
  const subtotal = cartLines.reduce((s, l) => s + l.n * l.item.price, 0)
  const canPickupAt = (id: number) => (locations ?? []).find((l) => l.id === id)?.kind !== 'warehouse' || (business && subtotal >= minWarehouse)
  const warehouseTooSmall = !canPickupAt(Number(pickupAt))
  const setN = (id: number, n: number) => setCart((c) => ({ ...c, [id]: Math.max(0, n) }))

  const qtyPrompt = useQtyPrompt((code) => onScan(code))
  // Phone camera → product → how many → added to the order, showing where it's in stock.
  function onScan(code: string) {
    const item = findByCode(catalog.data?.items, code)
    if (!item) { setScanMsg(`No product has barcode ${code}`); toast(`No product has barcode ${code}`, 'error'); return }
    qtyPrompt.ask({
      title: item.name, detail: `${money(item.price)} each`, confirm: 'Add to order',
      onConfirm: (n) => {
        setCart((c) => ({ ...c, [item.id]: (c[item.id] ?? 0) + n }))
        setLastScanned(item.id)
        setScanMsg(`Added ${n} × ${item.name} (${money(item.price * n)})`)
      },
    })
  }

  async function placeOrder() {
    setBusy(true); setError(null)
    try {
      const id = await rpc<number>('create_sales_order', {
        p_customer_id: profile?.customer_id, p_location_id: Number(pickupAt), p_requested_date: pickupOn,
        p_lines: cartLines.map((l) => ({ item_id: l.item.id, qty: l.n })),
      })
      setCart({})
      await qc.invalidateQueries()
      toast(`Order ${docNo('sales_order', id)} placed. We'll have it ready ${date(pickupOn)}.`)
    } catch (e) { setError(e) } finally { setBusy(false) }
  }
  async function cancel(id: number) {
    try { await rpc('cancel_sales_order', { p_id: id }); await qc.invalidateQueries(); toast('Order cancelled') }
    catch (e) { toast((e as Error).message, 'error') }
  }

  return (
    <div className="min-h-full bg-zinc-50">
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
          <Logo />
          <div className="flex items-center gap-3 text-sm">
            <span className="text-zinc-700">Hi, {profile?.full_name}</span>
            <button onClick={signOut} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100" aria-label="Sign out"><LogOut className="size-4" /></button>
          </div>
        </div>
      </header>
      <main className="mx-auto grid max-w-6xl gap-6 px-4 py-6 lg:grid-cols-[1fr_340px]">
        <section>
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold">Order snacks for pickup</h1>
              <p className="text-sm text-zinc-600">Live stock at each location. Order today, pick up from tomorrow.</p>
            </div>
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-zinc-500" />
              <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search snacks…"
                className="h-9 w-full rounded-md border border-zinc-300 pl-8 pr-2 text-sm focus:border-gold-700 focus:outline-none focus:ring-2 focus:ring-gold-700/20" />
            </div>
          </div>
          <button onClick={() => { setScanMsg(undefined); setScanning(true) }}
            className="mb-4 flex w-full items-center justify-center gap-2 rounded-xl bg-gold-500 px-4 py-4 text-base font-semibold text-zinc-900 shadow-sm hover:bg-gold-400 active:bg-gold-600">
            <Camera className="size-5" />Scan a product
          </button>
          {lastScanned && byId.get(lastScanned) && (() => {
            const it = byId.get(lastScanned)!
            return (
              <div className="mb-4 rounded-lg border border-gold-300 bg-gold-50 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium text-gold-800">Just scanned</p>
                    <p className="font-semibold">{it.name}</p>
                  </div>
                  <p className="num font-semibold">{money(it.price)}</p>
                </div>
                <ul className="mt-2 space-y-0.5 text-xs">
                  {pickup.map((l) => {
                    const n = avail(it.id, l.id)?.available ?? 0
                    return <li key={l.id} className="flex justify-between gap-2"><span className="truncate text-zinc-700">{l.name}</span><span className={cx('shrink-0 font-medium', n <= 0 ? 'text-zinc-500' : 'text-green-700')}>{n <= 0 ? 'Out of stock' : `${n} available`}</span></li>
                  })}
                </ul>
                <p className="mt-2 text-xs text-zinc-700">{cart[it.id] ?? 0} in your order</p>
              </div>
            )
          })()}
          <ErrorNote error={catalog.error} />
          {catalog.isLoading ? <Spinner /> : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {items.map((i) => (
                <div key={i.id} className="flex flex-col rounded-lg border border-zinc-200 bg-white p-4 shadow-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-medium leading-snug">{i.name}</p>
                      <p className="text-xs text-zinc-600">{i.category}</p>
                    </div>
                    <p className="num font-semibold">{money(i.price)}</p>
                  </div>
                  <ul className="mt-3 flex-1 space-y-1 text-xs">
                    {pickup.map((l) => {
                      const n = avail(i.id, l.id)?.available ?? 0
                      return (
                        <li key={l.id} className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1 text-zinc-700"><MapPin className="size-3 shrink-0" /><span className="truncate">{l.name}</span></span>
                          <span className={cx('num shrink-0 whitespace-nowrap font-medium', n <= 0 ? 'text-zinc-500' : n < 5 ? 'text-gold-800' : 'text-green-700')}>
                            {n <= 0 ? 'Out of stock' : n < 5 ? `Only ${n} left` : `${n} available`}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    {cart[i.id] ? (
                      <div className="flex items-center rounded-md border border-zinc-300">
                        <button onClick={() => setN(i.id, (cart[i.id] ?? 0) - 1)} className="px-2 py-1 text-zinc-600" aria-label="Less"><Minus className="size-3.5" /></button>
                        <input type="number" min="0" inputMode="numeric" value={cart[i.id]} aria-label={`How many ${i.name}`} onFocus={(e) => e.target.select()}
                          onChange={(e) => setN(i.id, Math.floor(Number(e.target.value) || 0))} className="num w-12 border-x border-zinc-300 py-1 text-center text-sm [appearance:textfield] focus:outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
                        <button onClick={() => setN(i.id, (cart[i.id] ?? 0) + 1)} className="px-2 py-1 text-zinc-600" aria-label="More"><Plus className="size-3.5" /></button>
                      </div>
                    ) : <Button size="sm" onClick={() => setN(i.id, 1)}><Plus className="size-3.5" />Add</Button>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <aside className="space-y-4 pb-20 lg:pb-0">
          <div ref={orderRef} className="scroll-mt-4">
          <Card title={<span className="flex items-center gap-2"><ShoppingBag className="size-4" />Your order</span>}>
            {cartLines.length === 0 ? <p className="text-sm text-zinc-600">Add snacks to start a pickup order.</p> : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Pick up at">
                    <Select value={pickupAt} onChange={(e) => setPickupAt(e.target.value)}>
                      {pickup.map((l) => <option key={l.id} value={l.id}>{l.name}{l.kind === 'warehouse' ? ` (orders ${money(minWarehouse)}+)` : ''}</option>)}
                    </Select>
                  </Field>
                  <Field label="Pick up on" hint={isSunday(pickupOn) ? <span className="text-red-600">We're closed Sundays</span> : undefined}>
                    <Input type="date" min={addDays(today(), 1)} value={pickupOn} onChange={(e) => setPickupOn(e.target.value)} />
                  </Field>
                </div>
                <ul className="divide-y divide-zinc-100 text-sm">
                  {cartLines.map(({ item, n }) => {
                    const a = avail(item.id, Number(pickupAt))
                    const short = a && n > a.available
                    return (
                      <li key={item.id} className="py-2">
                        <div className="flex justify-between gap-2">
                          <span>{n}× {item.name}</span>
                          <span className="num">{money(n * item.price)}</span>
                        </div>
                        {short && (() => {
                          // Options when the pickup store is short: wait for the rest, or pick up where it's in stock now.
                          const others = pickup.filter((l) => l.id !== Number(pickupAt) && canPickupAt(l.id)).map((l) => ({ l, n: Math.max(0, avail(item.id, l.id)?.available ?? 0) })).filter((x) => x.n > 0)
                          const all = others.filter((x) => x.n >= n)
                          return (
                            <div className="mt-1 space-y-0.5 text-xs">
                              <p className="text-gold-800">{Math.max(0, a.available)} ready now at {pickup.find((l) => l.id === Number(pickupAt))?.name}; the rest should be in by <RestDate itemId={item.id} short={n - Math.max(0, a.available)} locationId={Number(pickupAt)} /></p>
                              {others.length > 0 && <p className="text-zinc-700">Ready today elsewhere: {others.map((x) => `${x.l.name} ${x.n}`).join(' · ')}</p>}
                              {all.map((x) => <button key={x.l.id} onClick={() => setPickupAt(String(x.l.id))} className="block font-medium text-gold-800 hover:underline">Pick up at {x.l.name} instead: all {n} ready now</button>)}
                            </div>
                          )
                        })()}
                        <button onClick={() => setN(item.id, 0)} className="text-xs text-zinc-500 hover:text-red-600">Remove</button>
                      </li>
                    )
                  })}
                </ul>
                <div className="flex justify-between border-t border-zinc-100 pt-2 font-semibold"><span>Subtotal</span><span className="num">{money(subtotal)}</span></div>
                <p className="text-xs text-zinc-600">Tax is added and you pay at pickup.</p>
                <ErrorNote error={error} />
                {warehouseTooSmall && <p className="text-xs text-red-700">Warehouse & Kitchen pickup is for business orders of {money(minWarehouse)} or more. Pick a store, or add to the order.</p>}
                <Button variant="primary" className="w-full" busy={busy} disabled={isSunday(pickupOn) || warehouseTooSmall} onClick={placeOrder}>Place pickup order</Button>
              </div>
            )}
          </Card>
          </div>

          <Card title="Your pickup orders">
            <ErrorNote error={orders.error} />
            {(orders.data ?? []).length === 0 && <p className="text-sm text-zinc-600">No orders yet.</p>}
            <ul className="divide-y divide-zinc-100">
              {(orders.data ?? []).map((o) => (
                <li key={o.id} className="py-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{docNo('sales_order', o.id)}</span>
                    <Badge tone={STATUS[o.status].tone}>{STATUS[o.status].label}</Badge>
                  </div>
                  <p className="text-xs text-zinc-600">Pickup {date(o.requested_date)} · {o.location_name} · {money(o.total)}</p>
                  <p className="mt-1 text-xs text-zinc-700">{o.items.map((l) => `${l.qty}× ${l.item_name}`).join(', ')}</p>
                  {o.status === 'placed' && o.backordered_lines > 0 && <p className="mt-1 text-xs text-gold-800">Some items are on the way, expected by {date(o.est_available_date)}.</p>}
                  {o.status === 'placed' && (
                    <button onClick={() => cancel(o.id)} className="mt-1 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-red-600"><X className="size-3" />Cancel order</button>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        </aside>
      </main>
      {cartLines.length > 0 && (
        <button onClick={() => orderRef.current?.scrollIntoView({ behavior: 'smooth' })}
          className="fixed inset-x-3 bottom-3 z-20 flex items-center justify-between rounded-xl bg-zinc-900 px-4 py-3.5 text-white shadow-lg lg:hidden">
          <span className="flex items-center gap-2 font-medium"><ShoppingBag className="size-4" />{(() => { const n = cartLines.reduce((s, l) => s + l.n, 0); return `${n} item${n === 1 ? '' : 's'}` })()} · {money(subtotal)}</span>
          <span className="flex items-center gap-1 text-sm">Review order<ChevronUp className="size-4" /></span>
        </button>
      )}
      {scanning && <CameraScanner continuous message={scanMsg} onResult={onScan} onClose={() => setScanning(false)} />}
      {qtyPrompt.prompt}
    </div>
  )
}

// When the rest can be ready at the pickup store: warehouse stock, deliveries on the way, or (for boxes and made items)
// when their ingredients arrive plus a day to make. Customers see the date only.
function RestDate({ itemId, short, locationId }: { itemId: number; short: number; locationId: number }) {
  const eta = useEta(itemId, short, locationId)
  return <>{eta.data ? date(eta.data.date) : '…'}</>
}
