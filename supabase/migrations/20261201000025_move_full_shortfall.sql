-- "Move N from warehouse" on a sales order moves enough for this line AND any earlier orders at the
-- same store that claim the stock first (pickup-date order). short = claimed through this line − available.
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
                                           where l2.id <> x.location_id and l2.kind <> 'hold') end as available_elsewhere,
       case when x.status = 'placed' then greatest(0, x.claimed_through_line - a.available) else 0 end as short
from x
join items i on i.id = x.item_id
cross join lateral (select case when x.status = 'placed' then item_available(x.item_id, x.location_id) end as available) a
where is_staff() or x.customer_id = my_customer_id();

notify pgrst, 'reload schema';
