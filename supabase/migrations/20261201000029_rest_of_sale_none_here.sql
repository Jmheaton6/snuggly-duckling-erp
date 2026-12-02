-- The register can also take a pickup order for an item this store has none of. Then nothing is sold at the
-- counter, so there's no sale to attach to: p_sale_id is null and the customer and store come in directly.
-- Same three plans as before; other_store with no sale just returns (the cashier tells the customer, nothing to record).
drop function if exists rest_of_sale(bigint, int, numeric, text, int, date);

create function rest_of_sale(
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
                           'For ' || v_so_no || case when p_sale_id is null then ', ordered at the register' else ', the rest of ' || v_sale_no end);
  end if;
  if p_sale_id is not null then
    v_line := format('%s more %s on %s for %s%s', p_qty, v_item, v_so_no, to_char(coalesce(p_date, local_date(now()) + 1), 'Mon FMDD'),
                     case when p_plan = 'warehouse' then ', shipped from ' || (select name from locations where id = p_location_id) else '' end);
    update sales set note = coalesce(note || '; ', '') || v_line where id = p_sale_id;
  end if;
  return v_so;
end $$;

notify pgrst, 'reload schema';
