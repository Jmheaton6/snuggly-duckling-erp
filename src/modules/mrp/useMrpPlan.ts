import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { must, supabase } from '../../lib/supabase'
import { useBoms, useItems } from '../../lib/queries'
import { date, docNo, qty, today } from '../../lib/format'
import { addDays, mondayOf, runMrp, type MrpItem, type Peg } from './engine'

export const makes = (i: Pick<MrpItem, 'kind'>) => i.kind === 'made' || i.kind === 'kit'

export type MpsRate = { item_id: number; units_sold: number; open_days: number; window_days: number; per_open_day: number }
// Open days in [from, to] (stores are closed Sundays).
const openDays = (from: string, to: string) => { let n = 0; for (let d = from; d <= to; d = addDays(d, 1)) if (new Date(d + 'T12:00:00Z').getUTCDay() !== 0) n++; return n }

// Everything MRP reads: open sales orders (demand), the MPS forecast for items we make or pack,
// open POs and work orders (scheduled receipts), on-hand, BOMs, lead times and lot sizes.
// Realtime refreshes it on any change.
function useMrpInputs() {
  const items = useItems()
  const boms = useBoms()
  const lots = useQuery({
    queryKey: ['items', 'lots'],
    queryFn: () => must(supabase.from('items').select('id, lot_rule, lot_qty')) as Promise<{ id: number; lot_rule: 'L4L' | 'FOQ'; lot_qty: number | null }[]>,
  })
  const sos = useQuery({
    queryKey: ['sales_orders', 'mrp'],
    queryFn: () => must(supabase.from('sales_order_lines')
      .select('item_id, qty, sales_orders!inner(id, status, requested_date, customers(name))')
      .eq('sales_orders.status', 'placed')) as unknown as Promise<{ item_id: number; qty: number; sales_orders: { id: number; requested_date: string; customers: { name: string } | null } }[]>,
  })
  const pos = useQuery({
    queryKey: ['purchase_orders', 'mrp'],
    queryFn: () => must(supabase.from('po_lines')
      .select('item_id, qty_ordered, qty_received, purchase_orders!inner(id, status, expected_date, suppliers(name))')
      .in('purchase_orders.status', ['sent', 'partial'])) as unknown as Promise<{ item_id: number; qty_ordered: number; qty_received: number; purchase_orders: { id: number; expected_date: string | null; suppliers: { name: string } | null } }[]>,
  })
  const wos = useQuery({
    queryKey: ['production_orders', 'mrp'],
    queryFn: () => must(supabase.from('production_orders').select('id, item_id, qty_planned, qty_started, status, due_date')
      .in('status', ['planned', 'in_progress'])) as Promise<{ id: number; item_id: number; qty_planned: number; qty_started: number | null; status: string; due_date: string | null }[]>,
  })
  const mps = useQuery({ queryKey: ['sales', 'mps'], queryFn: () => must(supabase.from('v_mps_rate').select('*')) as Promise<MpsRate[]> })
  const all = [items, boms, lots, sos, pos, wos, mps]
  return { items, boms, lots, sos, pos, wos, mps, isLoading: all.some((q) => q.isLoading), error: all.find((q) => q.error)?.error }
}

// The whole MRP plan for a horizon. The MRP page shows it; Purchase Orders uses its planned buys
// of components (dependent demand).
export function useMrpPlan(weeks: number) {
  const inputs = useMrpInputs()
  const now = today()
  const plan = useMemo(() => {
    const { items, boms, lots, sos, pos, wos, mps } = inputs
    if (!items.data || !boms.data || !lots.data || !sos.data || !pos.data || !wos.data || !mps.data) return null
    const lot = new Map(lots.data.map((l) => [l.id, l]))
    const mrpItems: MrpItem[] = items.data.filter((i) => i.active).map((i) => ({
      id: i.id, sku: i.sku, name: i.name, kind: i.kind, uom: i.uom, onHand: Number(i.on_hand),
      leadDays: Number(i.effective_lead_time ?? 0),
      leadSource: makes(i) ? 'production' : i.lead_time_days != null ? 'item' : 'supplier',
      lotRule: lot.get(i.id)?.lot_rule ?? 'L4L', lotQty: lot.get(i.id)?.lot_qty != null ? Number(lot.get(i.id)!.lot_qty) : null,
      supplierId: i.supplier_id, supplierName: i.supplier_name,
    }))
    const byId = new Map(mrpItems.map((i) => [i.id, i]))
    const bomList = boms.data.map((b) => ({ ...b, qty_per: Number(b.qty_per) }))

    const demand: Peg[] = sos.data.map((l) => ({
      itemId: l.item_id, qty: Number(l.qty), date: l.sales_orders.requested_date,
      label: `${docNo('sales_order', l.sales_orders.id)} · ${l.sales_orders.customers?.name ?? 'Customer'}`,
      detail: `pickup ${date(l.sales_orders.requested_date)}`, late: l.sales_orders.requested_date < now, kind: 'order' as const,
    }))
    // MPS forecast: units sold per open day × open days left in each week (week 1 starts today).
    const first = mondayOf(now)
    const days = Array.from({ length: weeks }, (_, k) => { const start = addDays(first, 7 * k); return openDays(start < now ? now : start, addDays(start, 6)) })
    const rates = new Map(mps.data.map((r) => [r.item_id, { ...r, per_open_day: Number(r.per_open_day) }]))
    const forecast = new Map([...rates].filter(([, r]) => r.per_open_day > 0).map(([id, r]) => [id, days.map((d) => Math.round(r.per_open_day * d * 10) / 10)]))
    const receipts: Peg[] = []
    for (const l of pos.data) {
      const open = Number(l.qty_ordered) - Number(l.qty_received)
      const d = l.purchase_orders.expected_date ?? now
      if (open > 0) receipts.push({
        itemId: l.item_id, qty: open, date: d, late: d < now,
        label: `${docNo('purchase_order', l.purchase_orders.id)} · ${l.purchase_orders.suppliers?.name ?? 'Supplier'}`,
        detail: d < now ? `late, was due ${date(d)}` : `expected ${date(d)}`,
      })
    }
    for (const w of wos.data) {
      const item = byId.get(w.item_id)
      const due = w.due_date ?? now
      const q = Number(w.qty_started ?? w.qty_planned)
      receipts.push({ itemId: w.item_id, qty: q, date: due, late: due < now, label: `${docNo('production', w.id)} · work order (${w.status === 'planned' ? 'planned' : 'in progress'})`, detail: `due ${date(due)}` })
      // A planned work order hasn't issued its materials yet, so they are still required.
      if (w.status === 'planned' && item) for (const b of bomList.filter((b) => b.parent_id === w.item_id)) {
        const start = due < now ? now : due
        demand.push({ itemId: b.component_id, qty: Math.round(q * b.qty_per * 1000) / 1000, date: start,
          label: `${docNo('production', w.id)} · ${qty(q)} × ${item.name}`, detail: `${b.qty_per} per unit · materials not issued yet` })
      }
    }
    return { ...runMrp({ items: mrpItems, boms: bomList, demand, receipts, today: now, weeks, forecast }), byId, bomList, rates, openDays: days, soCount: new Set(sos.data.map((l) => l.sales_orders.id)).size }
  }, [inputs, weeks, now])
  return { plan, isLoading: inputs.isLoading, error: inputs.error }
}

export type Plan = NonNullable<ReturnType<typeof useMrpPlan>['plan']>
