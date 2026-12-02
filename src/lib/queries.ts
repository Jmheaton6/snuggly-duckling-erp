import { useQuery } from '@tanstack/react-query'
import { must, rpc, supabase } from './supabase'
import { date, docNo, today } from './format'
import type { Availability, BomLine, Customer, ItemOverview, Location, Setting, Supplier } from './types'

// Shared lookups used across modules. Realtime invalidation keeps them fresh.

export const useLocations = () =>
  useQuery({ queryKey: ['locations'], queryFn: () => must(supabase.from('locations').select('*').order('id')) as Promise<Location[]>, staleTime: 60_000 })

export const useItems = () =>
  useQuery({ queryKey: ['items', 'overview'], queryFn: () => must(supabase.from('v_item_overview').select('*').order('sku')) as Promise<ItemOverview[]> })

export const useSuppliers = () =>
  useQuery({ queryKey: ['suppliers'], queryFn: () => must(supabase.from('suppliers').select('*').order('name')) as Promise<Supplier[]> })

export const useCustomers = () =>
  useQuery({ queryKey: ['customers'], queryFn: () => must(supabase.from('customers').select('*').order('name')) as Promise<Customer[]> })

export const useBoms = () =>
  useQuery({ queryKey: ['bom_lines'], queryFn: () => must(supabase.from('bom_lines').select('*')) as Promise<BomLine[]> })

export function useSettings() {
  const q = useQuery({ queryKey: ['settings'], queryFn: () => must(supabase.from('settings').select('*').order('key')) as Promise<Setting[]> })
  const get = (key: string) => q.data?.find((s) => s.key === key)?.value
  return { ...q, get }
}

// Sellable quantity by item and location (kits include what components can pack) and the
// estimated date more arrives. Computed in the database; see item_availability().
export function useAvailability() {
  const q = useQuery({ queryKey: ['stock', 'availability'], queryFn: () => rpc<Availability[]>('item_availability') })
  const at = (itemId: number, locationId: number) => q.data?.find((a) => a.item_id === itemId && a.location_id === locationId)
  return { ...q, at }
}

// When `short` more of an item can be ready at a location, and why (item_eta_plan: warehouse stock, open POs and work
// orders, then for made items and boxes, when their missing ingredients arrive + a day to make).
export type Eta = { date: string; why: string }
export function useEta(itemId: number | null | undefined, short: number, locationId: number | null | undefined) {
  return useQuery({
    enabled: !!itemId && short > 0,
    queryKey: ['stock', 'purchase_orders', 'production_orders', 'eta', itemId, short, locationId],
    queryFn: () => rpc<Eta>('item_eta_plan', { p_item_id: itemId, p_short: short, p_location_id: locationId ?? null }),
  })
}

// Barcode or SKU → item. Scanners sometimes report a UPC-A as 13-digit EAN with a leading 0.
export function findByCode<T extends { barcode: string; sku: string }>(items: T[] | undefined, raw: string): T | undefined {
  const code = raw.trim()
  const upc = /^0\d{12}$/.test(code) ? code.slice(1) : code
  return items?.find((i) => i.barcode === upc || i.barcode === code || i.sku.toLowerCase() === code.toLowerCase())
}

// Things we buy that have run out (resale items everywhere, ingredients and packaging at the warehouse), each with
// what's already on order. Three cases, worst first, worded the same on Purchase Orders, Focus now and the Dashboard:
//   late:     on order, but every open PO for it is past its expected date → chase it, or close it short and reorder
//   none:     nothing on order → order now
//   on_order: an open PO is still on time → just wait (ordering again would double-order)
// MRP trusts open POs, even late ones, so it won't double-order; this shows which empty shelves need a decision.
export type OpenPoLine = { po_id: number; status: string; left: number; expected_date: string | null; late: number }
export type OutOfStock = {
  item_id: number; name: string; uom: string; kind: string; supplier_id: number | null; supplier_name: string | null; eoq: number | null
  open: OpenPoLine[]; state: 'late' | 'none' | 'on_order'
}
const OUT_ORDER = { late: 0, none: 1, on_order: 2 }
export function useOutOfStock(enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['stock', 'replenishment', 'purchase_orders', 'out-of-stock'],
    queryFn: async () => {
      const t = today()
      const out = await must(supabase.from('v_replenishment').select('item_id, name, uom, kind, supplier_id, supplier_name, eoq').in('kind', ['resale', 'component']).lte('on_hand', 0).order('name')) as Omit<OutOfStock, 'open' | 'state'>[]
      if (!out.length) return [] as OutOfStock[]
      const lines = await must(supabase.from('po_lines').select('item_id, qty_ordered, qty_received, purchase_orders!inner(id, status, expected_date)')
        .in('purchase_orders.status', ['sent', 'partial']).in('item_id', out.map((i) => i.item_id))) as unknown as
        { item_id: number; qty_ordered: number; qty_received: number; purchase_orders: { id: number; status: string; expected_date: string | null } }[]
      return out.map((i): OutOfStock => {
        const open = lines.filter((l) => l.item_id === i.item_id && Number(l.qty_ordered) > Number(l.qty_received)).map((l) => ({
          po_id: l.purchase_orders.id, status: l.purchase_orders.status, left: Number(l.qty_ordered) - Number(l.qty_received), expected_date: l.purchase_orders.expected_date,
          late: l.purchase_orders.expected_date && l.purchase_orders.expected_date < t ? Math.round((Date.parse(t) - Date.parse(l.purchase_orders.expected_date)) / 864e5) : 0,
        })).sort((a, b) => (a.expected_date ?? '').localeCompare(b.expected_date ?? ''))
        return { ...i, open, state: !open.length ? 'none' : open.some((o) => !o.late) ? 'on_order' : 'late' }
      }).sort((a, b) => OUT_ORDER[a.state] - OUT_ORDER[b.state] || a.name.localeCompare(b.name))
    },
  })
}
// The short status for one out-of-stock item: "nothing on order" · "on order, due Dec 5" · "PO-00181 is 28 days late".
export function outOfStockStatus(i: OutOfStock) {
  if (i.state === 'none') return 'nothing on order'
  if (i.state === 'late') return `${docNo('purchase_order', i.open[0].po_id)} is ${i.open[0].late} days late`
  const next = i.open.find((o) => !o.late)!
  return `on order, due ${next.expected_date ? date(next.expected_date).replace(/, \d{4}$/, '') : 'soon'}`
}
