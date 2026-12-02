-- Follow-up to 0034. item_eta_plan also returns `make`: how many still have to be made after warehouse stock and open
-- POs and work orders (0 when those cover it), so the Sales Orders "Make N" button makes exactly what the date counted.
-- Work orders in the reason read "ready <date>" (their due date, or later if their own ingredients aren't ready).
create or replace function item_eta_plan(p_item_id int, p_short numeric, p_location_id int default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := local_date(now());
  v_wh int := (select id from locations where kind = 'warehouse' order by id limit 1);
  v_item items;
  v_left numeric := p_short;
  v_free numeric;
  v_got numeric := 0;
  v_last date;
  v_last_why text;
  v_why text := '';
  v_lead int;
  v_make jsonb;
  r record;
begin
  select * into v_item from items where id = p_item_id;
  if coalesce(p_short, 0) <= 0 then return jsonb_build_object('date', v_today + 1, 'why', 'in stock', 'make', 0); end if;

  -- 1. Finished stock at the warehouse, not promised to orders picked up there: moved overnight.
  if p_location_id is not null and p_location_id <> v_wh then
    v_free := greatest(0, stock_qty(p_item_id, v_wh) - coalesce((select sum(qty) from v_committed where item_id = p_item_id and location_id = v_wh), 0));
    if v_free >= v_left then
      return jsonb_build_object('date', v_today + 1, 'why', format('%s at the Warehouse & Kitchen, moved overnight', trim_scale(round(v_free, 2))), 'make', 0);
    end if;
    if v_free > 0 then
      v_left := v_left - v_free;
      v_why := format('%s from the Warehouse & Kitchen; ', trim_scale(round(v_free, 2)));
    end if;
  end if;
  -- A box picked up at the warehouse already counted what its components can pack there; making more uses them too.
  if p_location_id = v_wh and v_item.kind = 'kit' then v_left := v_left + kit_buildable(p_item_id, v_wh); end if;

  -- 2. Open POs and work orders, earliest first, until they cover what's left.
  for r in
    select d, q, doc from (
      select p.expected_date as d, l.qty_ordered - l.qty_received as q, 'PO-' || lpad(p.id::text, 5, '0') || ' due' as doc
        from po_lines l join purchase_orders p on p.id = l.po_id
       where l.item_id = p_item_id and p.status in ('sent', 'partial') and l.qty_received < l.qty_ordered and p.expected_date is not null
      union all
      select case when w.status = 'in_progress' then coalesce(w.due_date, v_today)
                  else greatest(coalesce(w.due_date, v_today), (item_make_plan(w.item_id, w.qty_planned)->>'date')::date) end,
             coalesce(w.qty_started, w.qty_planned), 'WO-' || lpad(w.id::text, 5, '0') || ' ready'
        from production_orders w
       where w.item_id = p_item_id and w.status in ('planned', 'in_progress')
    ) s order by d, doc
  loop
    v_got := v_got + r.q;
    v_last := r.d;
    v_last_why := format('%s %s', r.doc, to_char(r.d, 'Mon FMDD'));
    if v_got >= v_left then
      return jsonb_build_object('date', greatest(v_last, v_today + 1), 'why', v_why || v_last_why, 'make', 0);
    end if;
  end loop;
  if v_got > 0 then
    v_left := v_left - v_got;
    v_why := v_why || format('%s on order (last %s); ', trim_scale(round(v_got, 2)), v_last_why);
  end if;

  -- 3. Made items and boxes: when the ingredients for the rest are ready, + lead time.
  if exists (select 1 from bom_lines where parent_id = p_item_id) then
    v_make := item_make_plan(p_item_id, v_left);
    return jsonb_build_object('date', greatest((v_make->>'date')::date, coalesce(v_last, v_today), v_today + 1), 'why', v_why || (v_make->>'why'), 'make', v_left);
  end if;

  -- 4. Bought and not (fully) on order: order now, then the supplier's lead time.
  v_lead := coalesce(v_item.lead_time_days, (select lead_time_days from suppliers where id = v_item.supplier_id), 1);
  return jsonb_build_object('date', greatest(v_today + v_lead, coalesce(v_last, v_today), v_today + 1),
    'why', v_why || format('%s not on order yet: order now, %s-day lead time', trim_scale(round(v_left, 2)), v_lead), 'make', 0);
end $$;

create or replace view v_sales_order_lines as
with x as (
  select l.id, l.sales_order_id, l.item_id, l.qty, l.unit_price,
         o.location_id, o.status, o.requested_date, o.customer_id,
         sum(l.qty) over (partition by l.item_id, o.location_id, o.status = 'placed'
                          order by o.requested_date, o.id, l.id) as claimed_through_line
  from sales_order_lines l join sales_orders o on o.id = l.sales_order_id
)
select x.id, x.sales_order_id, x.item_id, x.qty, x.unit_price, round(x.qty * x.unit_price, 2) as line_total,
       x.location_id, x.status, x.requested_date, x.customer_id,
       i.sku, i.name as item_name, i.kind,
       a.available,
       case when x.status = 'placed' then greatest(0, least(x.qty, x.claimed_through_line - a.available)) else 0 end as backordered,
       (e.plan->>'date')::date as est_available_date,
       case when x.status = 'placed' then (select coalesce(sum(item_available(x.item_id, l2.id)), 0) from locations l2
                                           where l2.id <> x.location_id and l2.kind <> 'hold') end as available_elsewhere,
       case when x.status = 'placed' then greatest(0, x.claimed_through_line - a.available) else 0 end as short,
       e.plan->>'why' as eta_why,
       coalesce((e.plan->>'make')::numeric, 0) as to_make
from x
join items i on i.id = x.item_id
cross join lateral (select case when x.status = 'placed' then item_available(x.item_id, x.location_id) end as available) a
cross join lateral (select case when x.status = 'placed' and x.claimed_through_line > a.available
                                then item_eta_plan(x.item_id, x.claimed_through_line - a.available, x.location_id) end as plan) e
where is_staff() or x.customer_id = my_customer_id();

notify pgrst, 'reload schema';
