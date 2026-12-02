-- When a register customer wants more than the store has, they buy what's here and the rest is handled one of
-- three ways, recorded against the sale so the Ripple view shows where every unit came from:
--   other_store: the cashier sends them to another store for the rest (noted on the sale; nothing is held)
--   warehouse:   a pickup order here for tomorrow, and the stock moves warehouse → this store now (transfer)
--   later:       a pickup order here, ready when the next delivery arrives (the warehouse doesn't have enough)
alter table sales add column if not exists note text;
alter table sales_orders add column if not exists rest_of_sale_id bigint references sales(id);

-- reset_demo copies every public column from the seed snapshot.
do $$
begin
  if to_regclass('seed.sales') is not null then
    alter table seed.sales add column if not exists note text;
    alter table seed.sales_orders add column if not exists rest_of_sale_id bigint;
  end if;
end $$;

create or replace function rest_of_sale(
  p_sale_id bigint, p_item_id int, p_qty numeric,
  p_plan text,                  -- other_store | warehouse | later
  p_location_id int,            -- other_store: the store they're sent to · warehouse: the warehouse it ships from
  p_date date default null      -- pickup date for warehouse / later
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_sale sales;
  v_item text := (select name from items where id = p_item_id);
  v_so bigint;
  v_sale_no text := 'S-' || lpad(p_sale_id::text, 5, '0');
  v_so_no text;
  v_line text;
begin
  perform require_role('manager', 'cashier');
  select * into v_sale from sales where id = p_sale_id;
  if not found then raise exception 'Sale % not found', p_sale_id; end if;
  if coalesce(p_qty, 0) <= 0 then raise exception 'Quantity must be positive'; end if;

  if p_plan = 'other_store' then
    v_line := format('%s more %s at %s (customer sent there)', p_qty, v_item, (select name from locations where id = p_location_id));
    update sales set note = coalesce(note || '; ', '') || v_line where id = p_sale_id;
    return null;
  end if;

  if p_plan not in ('warehouse', 'later') then raise exception 'Unknown plan %', p_plan; end if;
  if v_sale.customer_id is null then raise exception 'Pick the customer (or type a walk-in''s name) to order the rest'; end if;
  v_so := create_sales_order(v_sale.customer_id, v_sale.location_id, coalesce(p_date, local_date(now()) + 1),
                             jsonb_build_array(jsonb_build_object('item_id', p_item_id, 'qty', p_qty)), 'Rest of ' || v_sale_no);
  v_so_no := 'SO-' || lpad(v_so::text, 5, '0');
  update sales_orders set rest_of_sale_id = p_sale_id where id = v_so;
  if p_plan = 'warehouse' then
    perform transfer_stock(p_item_id, p_location_id, v_sale.location_id, p_qty, null, 'For ' || v_so_no || ', the rest of ' || v_sale_no);
  end if;
  v_line := format('%s more %s on %s for %s%s', p_qty, v_item, v_so_no, to_char(coalesce(p_date, local_date(now()) + 1), 'Mon FMDD'),
                   case when p_plan = 'warehouse' then ', shipped from ' || (select name from locations where id = p_location_id) else '' end);
  update sales set note = coalesce(note || '; ', '') || v_line where id = p_sale_id;
  return v_so;
end $$;

notify pgrst, 'reload schema';
