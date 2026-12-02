-- Estimated available dates that know about materials. Before, anything not already on a PO or work order was
-- "today + the item's lead time", and every box and made item has a 1-day lead time, so a 60-box order said
-- "tomorrow" even with no Cheddar Popcorn and only 29 gift boxes at the warehouse. Now, for the units a location
-- is short, in this order:
--   1. the Warehouse & Kitchen has them (finished, not promised to its own orders) → tomorrow, moved overnight
--   2. open POs and work orders cover the rest → when the last one needed is due (a planned work order counts
--      on its due date or when its own materials are ready, whichever is later)
--   3. it's made (has a BOM) → each component short at the warehouse is dated by these same rules; the item is
--      ready the latest component date + its lead time ("ready one day after its last missing ingredient arrives")
--   4. it's bought and not on order → today + the supplier's lead time
-- item_eta_plan returns the date and a short "why" so the screens can say where the date comes from.
-- Like the work order list, each order is checked on its own (MRP handles orders competing for the same stock).

-- Materials for making p_qty of an item at the warehouse: when the last short component is ready, + lead time.
create function item_make_plan(p_item_id int, p_qty numeric) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := local_date(now());
  v_wh int := (select id from locations where kind = 'warehouse' order by id limit 1);
  v_item items;
  v_lead int;
  v_date date := local_date(now());
  v_why text := 'ingredients on hand';
  v_comp record;
  v_short numeric;
  v_sub jsonb;
begin
  select * into v_item from items where id = p_item_id;
  v_lead := coalesce(v_item.lead_time_days, 1);
  for v_comp in select b.component_id, b.qty_per, i.name from bom_lines b join items i on i.id = b.component_id
                 where b.parent_id = p_item_id order by b.component_id loop
    v_short := p_qty * v_comp.qty_per - greatest(0, stock_qty(v_comp.component_id, v_wh));
    if v_short > 1e-9 then
      v_sub := item_eta_plan(v_comp.component_id, v_short, v_wh);
      if (v_sub->>'date')::date > v_date then
        v_date := (v_sub->>'date')::date;
        v_why := format('%s short %s: %s', v_comp.name, trim_scale(round(v_short, 2)), v_sub->>'why');
      end if;
    end if;
  end loop;
  return jsonb_build_object('date', greatest(v_date, v_today) + v_lead,
    'why', format('make %s (%s), then %s day%s to make', trim_scale(round(p_qty, 2)), v_why, v_lead, case when v_lead = 1 then '' else 's' end));
end $$;

create function item_eta_plan(p_item_id int, p_short numeric, p_location_id int default null) returns jsonb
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
  if coalesce(p_short, 0) <= 0 then return jsonb_build_object('date', v_today + 1, 'why', 'in stock'); end if;

  -- 1. Finished stock at the warehouse, not promised to orders picked up there: moved overnight.
  if p_location_id is not null and p_location_id <> v_wh then
    v_free := greatest(0, stock_qty(p_item_id, v_wh) - coalesce((select sum(qty) from v_committed where item_id = p_item_id and location_id = v_wh), 0));
    if v_free >= v_left then
      return jsonb_build_object('date', v_today + 1, 'why', format('%s at the Warehouse & Kitchen, moved overnight', trim_scale(round(v_free, 2))));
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
      select p.expected_date as d, l.qty_ordered - l.qty_received as q, 'PO-' || lpad(p.id::text, 5, '0') as doc
        from po_lines l join purchase_orders p on p.id = l.po_id
       where l.item_id = p_item_id and p.status in ('sent', 'partial') and l.qty_received < l.qty_ordered and p.expected_date is not null
      union all
      select case when w.status = 'in_progress' then coalesce(w.due_date, v_today)
                  else greatest(coalesce(w.due_date, v_today), (item_make_plan(w.item_id, w.qty_planned)->>'date')::date) end,
             coalesce(w.qty_started, w.qty_planned), 'WO-' || lpad(w.id::text, 5, '0')
        from production_orders w
       where w.item_id = p_item_id and w.status in ('planned', 'in_progress')
    ) s order by d, doc
  loop
    v_got := v_got + r.q;
    v_last := r.d;
    v_last_why := format('%s due %s', r.doc, to_char(r.d, 'Mon FMDD'));
    if v_got >= v_left then
      return jsonb_build_object('date', greatest(v_last, v_today + 1), 'why', v_why || v_last_why);
    end if;
  end loop;
  if v_got > 0 then
    v_left := v_left - v_got;
    v_why := v_why || format('%s on order (last %s); ', trim_scale(round(v_got, 2)), v_last_why);
  end if;

  -- 3. Made items and boxes: when the ingredients for the rest are ready, + lead time.
  if exists (select 1 from bom_lines where parent_id = p_item_id) then
    v_make := item_make_plan(p_item_id, v_left);
    return jsonb_build_object('date', greatest((v_make->>'date')::date, coalesce(v_last, v_today), v_today + 1), 'why', v_why || (v_make->>'why'));
  end if;

  -- 4. Bought and not (fully) on order: order now, then the supplier's lead time.
  v_lead := coalesce(v_item.lead_time_days, (select lead_time_days from suppliers where id = v_item.supplier_id), 1);
  return jsonb_build_object('date', greatest(v_today + v_lead, coalesce(v_last, v_today), v_today + 1),
    'why', v_why || format('%s not on order yet: order now, %s-day lead time', trim_scale(round(v_left, 2)), v_lead));
end $$;

-- Existing callers keep working: the two-argument form is the date for a shortage with no particular location.
create or replace function item_eta(p_item_id int, p_short numeric) returns date
language sql stable security definer set search_path = public as $$
  select (item_eta_plan(p_item_id, p_short, null)->>'date')::date
$$;

-- Sales order lines: the date (same column) and its reason (new column at the end), worked out once per line.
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
       e.plan->>'why' as eta_why
from x
join items i on i.id = x.item_id
cross join lateral (select case when x.status = 'placed' then item_available(x.item_id, x.location_id) end as available) a
cross join lateral (select case when x.status = 'placed' and x.claimed_through_line > a.available
                                then item_eta_plan(x.item_id, x.claimed_through_line - a.available, x.location_id) end as plan) e
where is_staff() or x.customer_id = my_customer_id();

-- Work orders for an order's shortage, made at the warehouse: first any made ingredient that's short there
-- (after counting work orders already open for it), then the item itself, each due on its real ready date.
-- Fixed order quantity items are rounded up to whole lots, as MRP does.
create function make_work_orders(p_item_id int, p_qty numeric, p_sales_order_id bigint default null, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_wh int := (select id from locations where kind = 'warehouse' order by id limit 1);
  v_item items;
  v_q numeric;
  v_out jsonb := '[]'::jsonb;
  v_comp record;
  v_short numeric;
  v_due date;
  v_id bigint;
begin
  perform require_role('manager', 'warehouse');
  select * into v_item from items where id = p_item_id;
  if not exists (select 1 from bom_lines where parent_id = p_item_id) then raise exception '% has no bill of materials', v_item.name; end if;
  if coalesce(p_qty, 0) <= 0 then raise exception 'Quantity must be positive'; end if;
  v_q := case when v_item.lot_rule = 'FOQ' then ceil(p_qty / v_item.lot_qty) * v_item.lot_qty else ceil(p_qty) end;

  for v_comp in select b.component_id, b.qty_per from bom_lines b
                 where b.parent_id = p_item_id and exists (select 1 from bom_lines c where c.parent_id = b.component_id)
                 order by b.component_id loop
    v_short := v_q * v_comp.qty_per - greatest(0, stock_qty(v_comp.component_id, v_wh))
             - coalesce((select sum(coalesce(w.qty_started, w.qty_planned)) from production_orders w
                          where w.item_id = v_comp.component_id and w.status in ('planned', 'in_progress')), 0);
    if v_short > 1e-9 then
      v_out := v_out || make_work_orders(v_comp.component_id, v_short, p_sales_order_id, 'Ingredient for ' || v_item.name);
    end if;
  end loop;

  v_due := (item_make_plan(p_item_id, v_q)->>'date')::date;
  v_id := create_production_order(p_item_id, v_q, v_wh, v_due, p_sales_order_id, null,
            coalesce(p_note, case when p_sales_order_id is not null then 'For SO-' || lpad(p_sales_order_id::text, 5, '0') end));
  return v_out || jsonb_build_array(jsonb_build_object('id', v_id, 'item', v_item.name, 'qty', v_q, 'due', v_due));
end $$;

-- Signed-in users only, as in the security migration.
revoke execute on function item_make_plan(int, numeric), item_eta_plan(int, numeric, int), make_work_orders(int, numeric, bigint, text) from public, anon;
grant execute on function item_make_plan(int, numeric), item_eta_plan(int, numeric, int), make_work_orders(int, numeric, bigint, text) to authenticated;

notify pgrst, 'reload schema';
