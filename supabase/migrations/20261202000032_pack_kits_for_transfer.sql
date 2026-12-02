-- Gift boxes for a register pickup order ("the rest here tomorrow"). The warehouse's available count includes boxes
-- it could pack from components, but transfer_stock only moved boxes already packed, so the ledger refused (on hand 0)
-- and the whole step rolled back. Now, when asked (p_pack_kits), transfer_stock packs the missing boxes at the
-- sending location first, the same way post_sale packs one at the counter: components out at average cost, boxes in
-- at that component cost. Those rows carry the transfer's reference, so its Ripple view shows packing and moving
-- together, and transfers.packed records how many were packed. Inventory → inventory, so no journal lines.
alter table transfers add column if not exists packed numeric(12,3) not null default 0;
do $$ begin
  if to_regclass('seed.transfers') is not null then
    alter table seed.transfers add column if not exists packed numeric(12,3) not null default 0;
  end if;
end $$;

drop function if exists transfer_stock(int, int, int, numeric, timestamptz, text);

create function transfer_stock(
  p_item_id int, p_from_location_id int, p_to_location_id int, p_qty numeric,
  p_ts timestamptz default null, p_note text default null,
  p_pack_kits boolean default false   -- gift boxes: pack what's missing at the sending location first
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_ts timestamptz := effective_ts(p_ts);
  v_id bigint;
  v_cost numeric;
  v_item items;
  v_pack numeric := 0;
  v_comp record;
  v_pack_cost numeric := 0;
begin
  perform require_role('manager', 'warehouse', 'cashier');
  if coalesce(p_qty, 0) <= 0 then raise exception 'Transfer quantity must be positive'; end if;
  select * into v_item from items where id = p_item_id;
  if p_pack_kits and v_item.kind = 'kit' then
    v_pack := greatest(0, p_qty - stock_qty(p_item_id, p_from_location_id));
  end if;
  insert into transfers (ts, item_id, from_location_id, to_location_id, qty, note, user_id, packed)
  values (v_ts, p_item_id, p_from_location_id, p_to_location_id, p_qty, p_note, auth.uid(), v_pack)
  returning id into v_id;

  if v_pack > 0 then
    -- Components out of the sending location (the ledger refuses if there aren't enough)...
    for v_comp in select component_id, qty_per from bom_lines where parent_id = p_item_id loop
      insert into inventory_txns (ts, item_id, location_id, qty, txn_type, ref_type, ref_id, note, user_id)
      values (v_ts, v_comp.component_id, p_from_location_id, -(v_pack * v_comp.qty_per), 'prod_issue', 'transfer', v_id,
              'Packed into ' || v_pack || ' ' || v_item.name || ' for TR-' || lpad(v_id::text, 5, '0'), auth.uid())
      returning unit_cost into v_cost;
      v_pack_cost := v_pack_cost + v_cost * v_pack * v_comp.qty_per;
    end loop;
    -- ...and the packed boxes in, at what their components cost.
    insert into inventory_txns (ts, item_id, location_id, qty, unit_cost, txn_type, ref_type, ref_id, note, user_id)
    values (v_ts, p_item_id, p_from_location_id, v_pack, round(v_pack_cost / v_pack, 4), 'prod_receipt', 'transfer', v_id,
            'Packed for TR-' || lpad(v_id::text, 5, '0'), auth.uid());
  end if;

  insert into inventory_txns (ts, item_id, location_id, qty, txn_type, ref_type, ref_id, note, user_id)
  values (v_ts, p_item_id, p_from_location_id, -p_qty, 'transfer_out', 'transfer', v_id, p_note, auth.uid())
  returning unit_cost into v_cost;
  insert into inventory_txns (ts, item_id, location_id, qty, unit_cost, txn_type, ref_type, ref_id, note, user_id)
  values (v_ts, p_item_id, p_to_location_id, p_qty, v_cost, 'transfer_in', 'transfer', v_id, p_note, auth.uid());
  return v_id;
end $$;

-- rest_of_sale (0029) unchanged except that its warehouse transfer packs gift boxes when needed.
create or replace function rest_of_sale(
  p_sale_id bigint, p_item_id int, p_qty numeric,
  p_plan text,                  -- other_store | warehouse | later
  p_location_id int,            -- other_store: the store they're sent to · warehouse: the warehouse it ships from
  p_date date default null,     -- pickup date for warehouse / later
  p_customer_id int default null,   -- only when there's no sale (nothing was in stock here)
  p_store_id int default null       -- only when there's no sale: the store taking the order
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_sale sales;
  v_item text := (select name from items where id = p_item_id);
  v_so bigint;
  v_sale_no text := 'S-' || lpad(p_sale_id::text, 5, '0');
  v_customer int;
  v_store int;
  v_so_no text;
  v_line text;
begin
  perform require_role('manager', 'cashier');
  if coalesce(p_qty, 0) <= 0 then raise exception 'Quantity must be positive'; end if;
  if p_sale_id is not null then
    select * into v_sale from sales where id = p_sale_id;
    if not found then raise exception 'Sale % not found', p_sale_id; end if;
    v_customer := v_sale.customer_id;
    v_store := v_sale.location_id;
  else
    v_customer := p_customer_id;
    v_store := p_store_id;
  end if;

  if p_plan = 'other_store' then
    if p_sale_id is null then return null; end if;
    v_line := format('%s more %s at %s (customer sent there)', p_qty, v_item, (select name from locations where id = p_location_id));
    update sales set note = coalesce(note || '; ', '') || v_line where id = p_sale_id;
    return null;
  end if;

  if p_plan not in ('warehouse', 'later') then raise exception 'Unknown plan %', p_plan; end if;
  if v_customer is null then raise exception 'Pick the customer (or type a walk-in''s name) to order the rest'; end if;
  v_so := create_sales_order(v_customer, v_store, coalesce(p_date, local_date(now()) + 1),
                             jsonb_build_array(jsonb_build_object('item_id', p_item_id, 'qty', p_qty)),
                             case when p_sale_id is null then 'Ordered at the register (none in stock here)' else 'Rest of ' || v_sale_no end);
  v_so_no := 'SO-' || lpad(v_so::text, 5, '0');
  update sales_orders set rest_of_sale_id = p_sale_id where id = v_so;
  if p_plan = 'warehouse' then
    perform transfer_stock(p_item_id, p_location_id, v_store, p_qty, null,
                           'For ' || v_so_no || case when p_sale_id is null then ', ordered at the register' else ', the rest of ' || v_sale_no end,
                           true);
  end if;
  if p_sale_id is not null then
    v_line := format('%s more %s on %s for %s%s', p_qty, v_item, v_so_no, to_char(coalesce(p_date, local_date(now()) + 1), 'Mon FMDD'),
                     case when p_plan = 'warehouse' then ', shipped from ' || (select name from locations where id = p_location_id) else '' end);
    update sales set note = coalesce(note || '; ', '') || v_line where id = p_sale_id;
  end if;
  return v_so;
end $$;

-- Signed-in users only, as in the security migration (the recreated transfer_stock starts with the default).
revoke execute on function transfer_stock(int, int, int, numeric, timestamptz, text, boolean) from public, anon;
grant execute on function transfer_stock(int, int, int, numeric, timestamptz, text, boolean) to authenticated;

notify pgrst, 'reload schema';
