-- Ripple view lookup: find any transaction by type, document number and date, not just the
-- last 60. Same rows as recent_activity (one per transaction: ref_type, ref_id, ts). Searching a
-- PO number also finds its receipts; a sales order number also finds the sale that fulfilled it.
create function find_activity(p_type text default null, p_id bigint default null, p_from date default null, p_to date default null, p_limit int default 100)
returns table (ref_type text, ref_id bigint, ts timestamptz, lines bigint, kinds text)
language sql stable set search_path = public as $$
  with w as (
    select case when p_from is null then '-infinity'::timestamptz else p_from::timestamp at time zone 'America/Denver' end as a,
           case when p_to is null then 'infinity'::timestamptz else (p_to + 1)::timestamp at time zone 'America/Denver' end as b
  )
  select * from (
    select t.ref_type, t.ref_id, t.ts, count(*), string_agg(distinct t.txn_type, ',')
    from inventory_txns t, w
    where t.ref_type is not null and t.ts >= w.a and t.ts < w.b
      and (p_type is null or t.ref_type = p_type
           or (p_id is not null and p_type = 'purchase_order' and t.ref_type = 'po_receipt')
           or (p_id is not null and p_type = 'sales_order' and t.ref_type = 'sale'))
      and (p_id is null
           or (t.ref_type = coalesce(p_type, t.ref_type) and t.ref_id = p_id)
           or (p_type = 'purchase_order' and t.ref_type = 'po_receipt' and t.ref_id in (select r.id from po_receipts r where r.po_id = p_id))
           or (p_type = 'sales_order' and t.ref_type = 'sale' and t.ref_id in (select s.id from sales s where s.sales_order_id = p_id)))
    group by t.ref_type, t.ref_id, t.ts
    union all
    select j.ref_type, j.ref_id, j.ts, count(*), j.ref_type
    from journal_lines j, w
    where j.ref_type in ('bill_payment', 'expense') and j.ts >= w.a and j.ts < w.b
      and (p_type is null or j.ref_type = p_type) and (p_id is null or j.ref_id = p_id)
    group by j.ref_type, j.ref_id, j.ts
    union all
    select 'sales_order', o.id, o.order_date, 0::bigint, o.source
    from sales_orders o, w
    where o.order_date >= w.a and o.order_date < w.b
      and (p_type is null or p_type = 'sales_order') and (p_id is null or o.id = p_id)
    union all
    select 'purchase_order', p.id, p.sent_at, 0::bigint, 'sent'
    from purchase_orders p, w
    where p.sent_at is not null and p.sent_at >= w.a and p.sent_at < w.b
      and (p_type is null or p_type = 'purchase_order') and (p_id is null or p.id = p_id)
  ) a
  order by ts desc
  limit p_limit
$$;

notify pgrst, 'reload schema';
