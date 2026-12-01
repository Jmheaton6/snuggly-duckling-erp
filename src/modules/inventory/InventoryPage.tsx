import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { must, supabase } from '../../lib/supabase'
import { useItems, useLocations } from '../../lib/queries'
import { KIND_BADGE, KIND_TABS, date, money, qty } from '../../lib/format'
import type { ItemOverview } from '../../lib/types'
import { DataTable, type Column } from '../../components/DataTable'
import { Badge, ErrorNote, Kpi, PageHeader, Select, Spinner, cx } from '../../components/ui'
import { ItemDrawer } from '../items/ItemDrawer'
import { useLinkedId } from '../../lib/links'

export function InventoryPage() {
  const { data: items, isLoading, error } = useItems()
  const { data: locations } = useLocations()
  const [kind, setKind] = useState('')
  const [category, setCategory] = useState('')
  const [open, setOpen] = useState<number | null>(useLinkedId())
  // Units promised on open orders that stock can't cover yet, with the estimated date more arrives.
  const backorders = useQuery({
    queryKey: ['sales_orders', 'backorders'],
    queryFn: () => must(supabase.from('v_backorders').select('*')) as Promise<{ item_id: number; backordered: number; est_available_date: string; orders: number }[]>,
  })
  const bo = (id: number) => backorders.data?.find((b) => b.item_id === id)

  const rows = useMemo(() => (items ?? []).filter((i) => (!kind || i.kind === kind) && (!category || i.category === category)), [items, kind, category])
  const categories = [...new Set((items ?? []).map((i) => i.category))].sort()

  const columns: Column<ItemOverview>[] = [
    { key: 'name', header: 'Item', render: (i) => (
      <div>
        <span className="flex items-center gap-2"><span className="font-medium">{i.name}</span>{KIND_BADGE[i.kind] && <Badge tone={KIND_BADGE[i.kind]!.tone}>{KIND_BADGE[i.kind]!.label}</Badge>}</span>
        <span className="num block text-xs text-zinc-500">{i.sku}</span>
      </div>
    ) },
    ...(locations ?? []).map((l): Column<ItemOverview> => ({
      key: l.code, header: l.kind === 'hold' ? 'Hold' : l.name.replace(' Store', '').replace(' & Kitchen', ''), align: 'right',
      value: (i) => i.by_location[l.code] ?? 0,
      render: (i) => {
        const n = i.by_location[l.code] ?? 0
        return <span className={n === 0 ? 'text-zinc-500' : l.kind === 'hold' ? 'text-red-700' : ''}>{qty(n)}</span>
      },
    })),
    { key: 'on_hand', header: 'On hand', align: 'right', render: (i) => <span className="font-semibold">{qty(i.on_hand, i.uom)}</span> },
    { key: 'on_order', header: 'On order', align: 'right', render: (i) => (i.on_order ? qty(i.on_order) : <span className="text-zinc-500">0</span>) },
    { key: 'committed', header: 'On open orders', align: 'right', render: (i) => (i.committed ? qty(i.committed) : <span className="text-zinc-500">0</span>) },
    { key: 'backordered', header: 'Backordered', align: 'right', value: (i) => bo(i.id)?.backordered ?? 0,
      render: (i) => (bo(i.id)
        ? <span className="font-medium text-red-700">{qty(bo(i.id)!.backordered)}<span className="block whitespace-nowrap text-xs font-normal text-zinc-600">est. {date(bo(i.id)!.est_available_date)}</span></span>
        : <span className="text-zinc-500">0</span>) },
    { key: 'avg_cost', header: 'Avg cost', align: 'right', render: (i) => money(i.avg_cost) },
    { key: 'inventory_value', header: 'Value', align: 'right', render: (i) => money(i.inventory_value) },
    // Not drawn, but still searched, and SKU is the default sort.
    { key: 'sku', header: 'SKU', hidden: true },
    { key: 'barcode', header: 'Barcode', hidden: true },
  ]

  if (isLoading) return <Spinner />
  const total = rows.reduce((s, i) => s + i.inventory_value, 0)
  const held = (items ?? []).reduce((s, i) => s + i.on_hold, 0)

  return (
    <>
      <PageHeader title="Inventory" description="On-hand quantity by item and location, straight from the inventory ledger. Click a row for its locations, bill of materials and recent movements." />
      <ErrorNote error={error} />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Inventory value (shown rows)" value={money(total)} sub="On hand × weighted average cost" />
        <Kpi label="Items tracked" value={items?.length ?? 0} sub={`${(items ?? []).filter((i) => i.has_bom).length} have a bill of materials`} />
        <Kpi label="Units in Returns Hold" value={qty(held)} sub="Quality returns awaiting disposition" />
        <Kpi label="Items backordered" value={backorders.data?.length ?? 0} sub={backorders.data?.length ? `${qty(backorders.data.reduce((s, b) => s + b.backordered, 0))} units owed to open orders` : 'Every open order is covered'} />
      </div>
      <DataTable rows={rows} columns={columns} rowKey={(i) => i.id} onRowClick={(i) => setOpen(i.id)} search dense
        searchPlaceholder="Search SKU, name, barcode…" initialSort={{ key: 'sku', dir: 'asc' }}
        toolbar={<>
          <div role="group" aria-label="Item type" className="flex max-w-full overflow-x-auto rounded-md bg-zinc-100 p-0.5">
            {KIND_TABS.map((t) => (
              <button key={t.key} onClick={() => setKind(t.key)} aria-pressed={kind === t.key}
                className={cx('whitespace-nowrap rounded px-2.5 py-1 text-xs', kind === t.key ? 'bg-white font-medium text-zinc-900 shadow-xs' : 'text-zinc-600 hover:text-zinc-900')}>
                {t.label} <span className="num text-zinc-500">{(items ?? []).filter((i) => !t.key || i.kind === t.key).length}</span>
              </button>
            ))}
          </div>
          <Select value={category} onChange={(e) => setCategory(e.target.value)} className="h-8 w-44">
            <option value="">All categories</option>
            {categories.map((c) => <option key={c}>{c}</option>)}
          </Select>
        </>} />
      <ItemDrawer itemId={open} onClose={() => setOpen(null)} />
    </>
  )
}
