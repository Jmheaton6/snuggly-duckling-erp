-- Master production schedule forecast for items we make or pack (made items and gift boxes):
-- units SOLD over the demand window (Settings) ÷ open days in it (stores are closed Sundays).
-- MRP multiplies it by each week's open days. Only direct sales count: popcorn used inside a box
-- comes through the box's plan (dependent demand), so it isn't counted twice.
create view v_mps_rate with (security_invoker = true) as
with cfg as (select setting('demand_window_days')::int as w, local_date(now()) as today),
od as (
  select count(*)::numeric as n
  from cfg, generate_series(cfg.today - cfg.w, cfg.today - 1, interval '1 day') d
  where extract(dow from d) <> 0
),
sold as (
  select sl.item_id, sum(sl.qty) as units
  from sale_lines sl join sales s on s.id = sl.sale_id, cfg
  where s.ts >= (cfg.today - cfg.w)::timestamp at time zone 'America/Denver'
    and s.ts < cfg.today::timestamp at time zone 'America/Denver'
  group by sl.item_id
)
select i.id as item_id, coalesce(sold.units, 0) as units_sold, od.n::int as open_days, cfg.w as window_days,
       round(coalesce(sold.units, 0) / nullif(od.n, 0), 3) as per_open_day
from items i cross join cfg cross join od
left join sold on sold.item_id = i.id
where i.active and i.kind in ('made', 'kit');

notify pgrst, 'reload schema';
