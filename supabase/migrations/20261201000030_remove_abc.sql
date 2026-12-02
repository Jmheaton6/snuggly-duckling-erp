-- ABC classes are taken back out (Joe, Dec 1): one service level z for every item again, as before migration 0026.
-- The view goes back to the 0021 definition (drop + create, since the abc_class and usage_value columns go away),
-- and the ABC settings rows are removed from settings and from the reset snapshot.
drop view if exists v_replenishment;

delete from settings where key in ('abc_a_share', 'abc_b_share', 'service_level_z_a', 'service_level_z_c');
update settings set label = 'Service level z', help = '1.65 ≈ 95% in-stock during lead time' where key = 'service_level_z';
do $$ begin
  if to_regclass('seed.settings') is not null then
    delete from seed.settings where key in ('abc_a_share', 'abc_b_share', 'service_level_z_a', 'service_level_z_c');
    update seed.settings set label = 'Service level z', help = '1.65 ≈ 95% in-stock during lead time' where key = 'service_level_z';
  end if;
end $$;

create view v_replenishment with (security_invoker = true) as
with cfg as (
  select setting('demand_window_days')::int as window_days, setting('service_level_z') as z,
         setting('ordering_cost') as s, setting('holding_cost_pct') as h_pct, setting('review_period_days')::int as r,
         local_date(now()) as today
),
days as (
  select generate_series(cfg.today - cfg.window_days, cfg.today - 1, interval '1 day')::date as d from cfg
),
usage as (
  select t.item_id, local_date(t.ts) as d, -sum(t.qty) as units
  from inventory_txns t, cfg
  where t.txn_type in ('sale', 'sale_kit', 'prod_issue')
    and t.ts >= (cfg.today - cfg.window_days)::timestamp at time zone 'America/Denver'
    and t.ts < cfg.today::timestamp at time zone 'America/Denver'
  group by 1, 2
),
daily as (
  select i.id as item_id, days.d, coalesce(u.units, 0) as units
  from items i cross join days left join usage u on u.item_id = i.id and u.d = days.d
  where i.active and i.kind <> 'kit'
),
stats as (
  select item_id, avg(units) as d_bar, stddev_pop(units) as sigma, count(*) as n_days from daily group by item_id
),
supply as (
  select i.id as item_id,
         coalesce((select sum(st.qty) from stock st join locations l on l.id = st.location_id where st.item_id = i.id and l.kind <> 'hold'), 0) as on_hand,
         coalesce((select sum(pl.qty_ordered - pl.qty_received) from po_lines pl join purchase_orders p on p.id = pl.po_id
                    where pl.item_id = i.id and p.status in ('sent', 'partial')), 0)
       + coalesce((select sum(coalesce(w.qty_started, w.qty_planned)) from production_orders w
                    where w.item_id = i.id and w.status in ('planned', 'in_progress')), 0) as on_order,
         coalesce((select sum(c.qty) from v_committed c where c.item_id = i.id), 0) as committed
  from items i
),
base as (
  select i.id as item_id, i.sku, i.name, i.kind, i.uom, i.supplier_id, sp.name as supplier_name, i.avg_cost,
         coalesce(i.lead_time_days, sp.lead_time_days, 1) as lead_days,
         st.d_bar, st.sigma, st.n_days, su.on_hand, su.on_order, su.committed, su.on_hand + su.on_order - su.committed as position,
         cfg.z, cfg.s, cfg.h_pct, cfg.r, cfg.today
  from items i
  join stats st on st.item_id = i.id
  join supply su on su.item_id = i.id
  left join suppliers sp on sp.id = i.supplier_id
  cross join cfg
),
calc as (
  select b.*,
         b.d_bar * 365 as annual_demand,
         b.h_pct * b.avg_cost as holding_cost,
         b.z * b.sigma * sqrt(b.lead_days)::numeric as safety_stock,
         b.d_bar * b.lead_days + b.z * b.sigma * sqrt(b.lead_days)::numeric as rop,
         case when b.d_bar > 0 and b.avg_cost > 0
              then sqrt(2 * b.d_bar * 365 * b.s / (b.h_pct * b.avg_cost))::numeric end as eoq,
         b.d_bar * (b.r + b.lead_days) + b.z * b.sigma * sqrt(b.r + b.lead_days)::numeric as order_up_to
  from base b
)
select item_id, sku, name, kind, uom, supplier_id, supplier_name, avg_cost, lead_days, n_days,
       round(d_bar, 3) as avg_daily, round(sigma, 3) as sd_daily,
       round(annual_demand, 1) as annual_demand, round(holding_cost, 4) as holding_cost,
       z, s as ordering_cost, h_pct, r as review_days,
       on_hand, on_order, position,
       round(safety_stock, 1) as safety_stock, round(rop, 1) as rop,
       ceil(eoq) as eoq,
       round(order_up_to, 1) as order_up_to,
       greatest(0, ceil(order_up_to - position)) as periodic_qty,
       position <= rop as below_rop,
       case when position <= rop then today
            when d_bar > 0 then today + ceil((position - rop) / d_bar)::int end as order_by,
       committed
from calc;

notify pgrst, 'reload schema';
