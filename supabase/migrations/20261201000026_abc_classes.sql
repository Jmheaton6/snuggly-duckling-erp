-- ABC classes set the service level. Items are ranked by yearly dollar usage (annual demand × average cost):
-- the items making up the top 80% are A, the next 15% are B, the last 5% are C. Each class has its own z, so
-- A items carry the most safety stock. z flows into the reorder point and the order-up-to level; EOQ is
-- unchanged (it only weighs ordering cost against holding cost).
insert into settings (key, value, label, help) values
  ('abc_a_share',       0.80, 'ABC: class A cutoff',       'Items making up the top 80% of yearly dollar usage are class A'),
  ('abc_b_share',       0.95, 'ABC: class B cutoff',       'The next items, up to 95% of dollar usage, are B; the rest are C'),
  ('service_level_z_a', 2.33, 'Service level z, class A',  '2.33 ≈ 99% in stock during lead time (the items that matter most)'),
  ('service_level_z_c', 1.28, 'Service level z, class C',  '1.28 ≈ 90% in stock during lead time')
on conflict (key) do nothing;
update settings set label = 'Service level z, class B', help = '1.65 ≈ 95% in stock during lead time' where key = 'service_level_z';

-- Reset demo restores settings from the snapshot, so the new rows go there too.
do $$ begin
  if to_regclass('seed.settings') is not null then
    insert into seed.settings select s.* from settings s
    where s.key in ('abc_a_share', 'abc_b_share', 'service_level_z_a', 'service_level_z_c')
      and not exists (select 1 from seed.settings x where x.key = s.key);
    update seed.settings set label = 'Service level z, class B', help = '1.65 ≈ 95% in stock during lead time' where key = 'service_level_z';
  end if;
end $$;

create or replace view v_replenishment with (security_invoker = true) as
with cfg as (
  select setting('demand_window_days')::int as window_days,
         setting('ordering_cost') as s, setting('holding_cost_pct') as h_pct, setting('review_period_days')::int as r,
         setting('abc_a_share') as a_share, setting('abc_b_share') as b_share,
         setting('service_level_z_a') as z_a, setting('service_level_z') as z_b, setting('service_level_z_c') as z_c,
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
ranked as (
  -- Dollar usage per year, and the share of the total held by the items ranked above this one.
  select st.item_id, st.d_bar * 365 * i.avg_cost as usage_value,
         coalesce((sum(st.d_bar * 365 * i.avg_cost) over (order by st.d_bar * 365 * i.avg_cost desc, st.item_id
                    rows between unbounded preceding and 1 preceding)), 0)
           / nullif(sum(st.d_bar * 365 * i.avg_cost) over (), 0) as share_before
  from stats st join items i on i.id = st.item_id
),
base as (
  select i.id as item_id, i.sku, i.name, i.kind, i.uom, i.supplier_id, sp.name as supplier_name, i.avg_cost,
         coalesce(i.lead_time_days, sp.lead_time_days, 1) as lead_days,
         st.d_bar, st.sigma, st.n_days, su.on_hand, su.on_order, su.committed, su.on_hand + su.on_order - su.committed as position,
         c.abc_class, rk.usage_value,
         case c.abc_class when 'A' then cfg.z_a when 'B' then cfg.z_b else cfg.z_c end as z,
         cfg.s, cfg.h_pct, cfg.r, cfg.today
  from items i
  join stats st on st.item_id = i.id
  join supply su on su.item_id = i.id
  join ranked rk on rk.item_id = i.id
  left join suppliers sp on sp.id = i.supplier_id
  cross join cfg
  cross join lateral (select case when coalesce(rk.share_before, 0) < cfg.a_share then 'A'
                                  when rk.share_before < cfg.b_share then 'B' else 'C' end as abc_class) c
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
       committed,
       abc_class, round(usage_value, 2) as usage_value
from calc;

notify pgrst, 'reload schema';
