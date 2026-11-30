-- Keep now also needs the average actual lead time at or under the quote, so all three scorecard
-- measures (on time, fill rate, lead time) feed the rating. Watch catches a supplier that is slower than it quotes.
create or replace view v_supplier_scorecard with (security_invoker = true) as
with po as (
  select p.id, p.supplier_id, p.status, p.expected_date, local_date(p.sent_at) as sent,
         (select min(local_date(r.ts)) from po_receipts r where r.po_id = p.id) as first_receipt,
         (select sum(qty_ordered) from po_lines where po_id = p.id) as ordered,
         (select sum(qty_received) from po_lines where po_id = p.id) as received
  from purchase_orders p
  where p.status in ('partial', 'received', 'closed')
),
perf as (
  select supplier_id,
         count(*) filter (where first_receipt is not null) as pos_received,
         avg(case when first_receipt <= expected_date then 1.0 else 0.0 end) filter (where first_receipt is not null) as on_time_rate,
         avg(first_receipt - sent) filter (where first_receipt is not null) as avg_actual_lead,
         sum(received) filter (where status in ('received', 'closed')) / nullif(sum(ordered) filter (where status in ('received', 'closed')), 0) as fill_rate
  from po group by supplier_id
),
bills as (
  select supplier_id,
         sum(amount) filter (where paid_at is null) as owed,
         sum(amount) filter (where paid_at is null and due_date < local_date(now())) as overdue,
         min(due_date) filter (where paid_at is null) as next_due,
         count(*) filter (where paid_at is null) as open_bills
  from supplier_bills group by supplier_id
)
select s.id as supplier_id, s.name, s.lead_time_days as quoted_lead, s.payment_terms,
       coalesce(p.pos_received, 0) as pos_received,
       round(p.on_time_rate, 4) as on_time_rate,
       round(p.avg_actual_lead, 1) as avg_actual_lead,
       round(p.fill_rate, 4) as fill_rate,
       coalesce(b.owed, 0) as owed, coalesce(b.overdue, 0) as overdue, b.next_due, coalesce(b.open_bills, 0) as open_bills,
       case
         when p.pos_received is null or p.pos_received = 0 then 'New'
         when p.on_time_rate < 0.70 or p.fill_rate < 0.90 then 'Replace'
         when p.on_time_rate >= 0.90 and coalesce(p.fill_rate, 1) >= 0.95 and round(p.avg_actual_lead, 1) <= s.lead_time_days then 'Keep'
         else 'Watch'
       end as rating
from suppliers s
left join perf p on p.supplier_id = s.id
left join bills b on b.supplier_id = s.id;

notify pgrst, 'reload schema';
