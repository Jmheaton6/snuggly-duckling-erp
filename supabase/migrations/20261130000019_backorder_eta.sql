-- Backorder dates count quantity and work orders. The estimated available date is now the first
-- date when incoming supply (open PO lines by expected date + open work orders by due date) adds
-- up to what the order is short; if nothing incoming covers it, today + lead time (a new order).
-- Before, it took the earliest open PO however small, and ignored work orders entirely.
create function item_eta(p_item_id int, p_short numeric) returns date
language sql stable security definer set search_path = public as $$
  select greatest(local_date(now()) + 1, coalesce(
    (select c.d from (
       select s.d, sum(s.q) over (order by s.d) as cum from (
         select p.expected_date as d, l.qty_ordered - l.qty_received as q
           from po_lines l join purchase_orders p on p.id = l.po_id
          where l.item_id = p_item_id and p.status in ('sent', 'partial') and l.qty_received < l.qty_ordered and p.expected_date is not null
         union all
         select coalesce(w.due_date, local_date(now())), coalesce(w.qty_started, w.qty_planned)
           from production_orders w
          where w.item_id = p_item_id and w.status in ('planned', 'in_progress')
       ) s
     ) c where c.cum >= p_short order by c.d limit 1),
    local_date(now()) + coalesce(i.lead_time_days, su.lead_time_days, 1)))
  from items i left join suppliers su on su.id = i.supplier_id
  where i.id = p_item_id
$$;

-- One-argument form (shop availability): the first date anything arrives.
create or replace function item_eta(p_item_id int) returns date
language sql stable security definer set search_path = public as $$
  select item_eta(p_item_id, 0)
$$;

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
       case when x.status = 'placed' and x.claimed_through_line > a.available then item_eta(x.item_id, x.claimed_through_line - a.available) end as est_available_date,
       case when x.status = 'placed' then (select coalesce(sum(item_available(x.item_id, l2.id)), 0) from locations l2
                                           where l2.id <> x.location_id and l2.kind <> 'hold') end as available_elsewhere
from x
join items i on i.id = x.item_id
cross join lateral (select case when x.status = 'placed' then item_available(x.item_id, x.location_id) end as available) a
where is_staff() or x.customer_id = my_customer_id();

notify pgrst, 'reload schema';
