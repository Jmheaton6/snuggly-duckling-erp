-- Return window, enforced by role. The receipt promises returns within N days (Settings: "Return window (days)").
-- Past that, a cashier is refused; a manager can still accept it but must give a reason, which is saved on the
-- return (returns.override_reason) and shown in its Ripple view. Seed history (system role) isn't checked.
insert into settings (key, value, label, help) values
  ('return_window_days', 30, 'Return window (days)', 'Older receipts need a manager and a reason for the exception')
on conflict (key) do nothing;
alter table returns add column if not exists override_reason text;

-- Reset demo restores settings and returns from the snapshot, so the new row and column go there too.
do $$ begin
  if to_regclass('seed.settings') is not null then
    insert into seed.settings select s.* from settings s
    where s.key = 'return_window_days' and not exists (select 1 from seed.settings x where x.key = s.key);
    alter table seed.returns add column if not exists override_reason text;
  end if;
end $$;

-- New last parameter, so the old signatures go first (process_exchange calls process_return).
drop function if exists process_exchange(bigint, jsonb, jsonb, int, timestamptz, text);
drop function if exists process_return(bigint, jsonb, int, timestamptz, text);

create function process_return(
  p_sale_id bigint,
  p_lines jsonb,                    -- [{sale_line_id, qty, reason_code}]
  p_location_id int default null,   -- store taking the return (default: where it was sold)
  p_ts timestamptz default null,
  p_note text default null,
  p_override_reason text default null   -- a manager's reason for accepting a receipt past the return window
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_ts timestamptz := effective_ts(p_ts);
  v_sale sales;
  v_line jsonb;
  v_sl sale_lines;
  v_qty numeric;
  v_reason reason_codes;
  v_to int;
  v_store int;
  v_ret bigint;
  v_refund numeric; v_unit_cost numeric;
  v_net numeric := 0; v_cogs numeric := 0; v_tax numeric;
  v_window int := setting('return_window_days')::int;
  v_late boolean;
begin
  perform require_role('manager', 'cashier');
  select * into v_sale from sales where id = p_sale_id;
  if not found then raise exception 'Receipt % not found', p_sale_id; end if;
  if jsonb_array_length(coalesce(p_lines, '[]'::jsonb)) = 0 then raise exception 'Nothing selected to return'; end if;
  v_store := coalesce(p_location_id, v_sale.location_id);

  -- Days counted on the calendar (Mountain time), the same way the Returns screen counts them.
  v_late := local_date(v_ts) - local_date(v_sale.ts) > v_window;
  if v_late and app_role() = 'cashier' then
    raise exception 'Past the %-day return policy. A manager must approve this return.', v_window;
  end if;
  if v_late and app_role() = 'manager' and nullif(trim(p_override_reason), '') is null then
    raise exception 'Past the %-day return policy. Enter a reason for the exception.', v_window;
  end if;

  insert into returns (ts, sale_id, location_id, refund_net, refund_tax, refund_total, cogs_reversed, note, user_id, override_reason)
  values (v_ts, p_sale_id, v_store, 0, 0, 0, 0, p_note, auth.uid(), case when v_late then nullif(trim(p_override_reason), '') end)
  returning id into v_ret;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    select * into v_sl from sale_lines where id = (v_line->>'sale_line_id')::bigint and sale_id = p_sale_id for update;
    if not found then raise exception 'That line is not on receipt %', p_sale_id; end if;
    v_qty := (v_line->>'qty')::numeric;
    if v_qty is null or v_qty <= 0 then raise exception 'Return quantity must be positive'; end if;
    if v_qty > v_sl.qty - v_sl.returned_qty then
      raise exception 'Only % of % can still be returned', v_sl.qty - v_sl.returned_qty,
        (select name from items where id = v_sl.item_id);
    end if;
    select * into v_reason from reason_codes where code = v_line->>'reason_code' and applies_to = 'return';
    if not found then raise exception 'Pick a return reason'; end if;

    -- Quality failures go back into inventory, but into quarantine, not onto the shelf.
    v_to := case when v_reason.is_quality then hold_location_id() else v_store end;
    v_refund := round(v_sl.net_amount * v_qty / v_sl.qty, 2);
    v_unit_cost := round(v_sl.cogs / v_sl.qty, 4);

    insert into inventory_txns (ts, item_id, location_id, qty, unit_cost, txn_type, ref_type, ref_id, reason_code, user_id)
    values (v_ts, v_sl.item_id, v_to, v_qty, v_unit_cost, 'return', 'return', v_ret, v_reason.code, auth.uid());
    insert into return_lines (return_id, sale_line_id, item_id, qty, refund_net, unit_cost, reason_code, to_location_id)
    values (v_ret, v_sl.id, v_sl.item_id, v_qty, v_refund, v_unit_cost, v_reason.code, v_to);
    update sale_lines set returned_qty = returned_qty + v_qty where id = v_sl.id;

    v_net := v_net + v_refund;
    v_cogs := v_cogs + round(v_unit_cost * v_qty, 2);
  end loop;

  v_tax := round(v_net * v_sale.tax_rate, 2);
  update returns set refund_net = v_net, refund_tax = v_tax, refund_total = v_net + v_tax, cogs_reversed = v_cogs
   where id = v_ret;

  perform post_je(v_ts, 'return', v_ret, 'Customer return', '4200', v_net);
  perform post_je(v_ts, 'return', v_ret, 'Customer return', '2100', v_tax);
  perform post_je(v_ts, 'return', v_ret, 'Customer return', '1000', -(v_net + v_tax));
  perform post_je(v_ts, 'return', v_ret, 'Customer return', '1200', v_cogs);
  perform post_je(v_ts, 'return', v_ret, 'Customer return', '5000', -v_cogs);
  return v_ret;
end $$;

create function process_exchange(
  p_sale_id bigint,
  p_return_lines jsonb,
  p_new_lines jsonb,
  p_location_id int default null,
  p_ts timestamptz default null,
  p_note text default null,
  p_override_reason text default null   -- passed to process_return (same return-window rule)
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ret bigint;
  v_new bigint;
  v_loc int;
  v_refund numeric;
  v_charge numeric;
begin
  perform require_role('manager', 'cashier');
  v_ret := process_return(p_sale_id, p_return_lines, p_location_id, p_ts, p_note, p_override_reason);
  select location_id, refund_total into v_loc, v_refund from returns where id = v_ret;
  v_new := post_sale(v_loc, p_new_lines, 0, (select customer_id from sales where id = p_sale_id),
                     'exchange', (select ts from returns where id = v_ret));
  select total into v_charge from sales where id = v_new;
  update returns set kind = 'exchange', exchange_sale_id = v_new where id = v_ret;
  return jsonb_build_object('return_id', v_ret, 'sale_id', v_new, 'refund', v_refund,
                            'charge', v_charge, 'customer_pays', v_charge - v_refund);
end $$;

-- Same rule as the security migration: signed-in users only (each function checks the role it needs).
-- Recreated functions start with the default (anyone), so this also covers rest_of_sale from 0029.
revoke execute on function process_return(bigint, jsonb, int, timestamptz, text, text),
  process_exchange(bigint, jsonb, jsonb, int, timestamptz, text, text),
  rest_of_sale(bigint, int, numeric, text, int, date, int, int) from public, anon;
grant execute on function process_return(bigint, jsonb, int, timestamptz, text, text),
  process_exchange(bigint, jsonb, jsonb, int, timestamptz, text, text),
  rest_of_sale(bigint, int, numeric, text, int, date, int, int) to authenticated;

notify pgrst, 'reload schema';
