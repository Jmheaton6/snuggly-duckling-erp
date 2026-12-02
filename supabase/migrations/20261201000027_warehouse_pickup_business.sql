-- Only business customers with a large order (at least the Settings minimum, before tax) pick up at the
-- Warehouse & Kitchen; everyone else picks up at a store. Every past warehouse pickup was a business order
-- of $311 or more, so $250 keeps the history valid.
insert into settings (key, value, label, help) values
  ('warehouse_pickup_min', 250, 'Warehouse pickup minimum', 'Business orders of at least this much (before tax) can pick up at the Warehouse & Kitchen')
on conflict (key) do nothing;
do $$ begin
  if to_regclass('seed.settings') is not null then
    insert into seed.settings select s.* from settings s
    where s.key = 'warehouse_pickup_min' and not exists (select 1 from seed.settings x where x.key = s.key);
  end if;
end $$;

create or replace function create_sales_order(
  p_customer_id int,
  p_location_id int,
  p_requested_date date,
  p_lines jsonb,                 -- [{item_id, qty}]
  p_note text default null,
  p_ts timestamptz default null,
  p_source text default null     -- seed history only; live orders get their source from the login
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_role text := app_role();
  v_customer int := p_customer_id;
  v_so bigint;
  v_line jsonb;
  v_item items;
begin
  if v_role = 'customer' then
    v_customer := (select customer_id from profiles where id = auth.uid());
  else
    perform require_role('manager', 'cashier', 'warehouse');
  end if;
  if v_customer is null then raise exception 'Pick a customer'; end if;
  if (select kind from locations where id = p_location_id) is distinct from 'store'
     and (select kind from locations where id = p_location_id) is distinct from 'warehouse' then
    raise exception 'Pick a pickup location';
  end if;
  if p_requested_date is null or p_requested_date < local_date(effective_ts(p_ts)) then
    raise exception 'Pickup date cannot be in the past';
  end if;
  if jsonb_array_length(coalesce(p_lines, '[]'::jsonb)) = 0 then raise exception 'The order has no items'; end if;

  insert into sales_orders (customer_id, location_id, order_date, requested_date, source, note, created_by)
  values (v_customer, p_location_id, effective_ts(p_ts), p_requested_date,
          case when v_role = 'customer' then 'portal'
               when v_role = 'system' and p_source is not null then p_source
               else 'staff' end, p_note, auth.uid())
  returning id into v_so;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    select * into v_item from items where id = (v_line->>'item_id')::int and active;
    if not found or v_item.kind = 'component' then raise exception 'Item % cannot be ordered', v_line->>'item_id'; end if;
    if coalesce((v_line->>'qty')::numeric, 0) <= 0 then raise exception 'Quantity for % must be positive', v_item.name; end if;
    insert into sales_order_lines (sales_order_id, item_id, qty, unit_price)
    values (v_so, v_item.id, (v_line->>'qty')::numeric, v_item.price);
  end loop;
  -- Warehouse & Kitchen pickup is for business customers with a large order (Settings: warehouse_pickup_min).
  if (select kind from locations where id = p_location_id) = 'warehouse' and v_role <> 'system' then
    if (select kind from customers where id = v_customer) is distinct from 'business' then
      raise exception 'Warehouse & Kitchen pickup is for business orders only. Pick a store.';
    end if;
    if (select sum(qty * unit_price) from sales_order_lines where sales_order_id = v_so) < setting('warehouse_pickup_min') then
      raise exception 'Warehouse & Kitchen pickup needs an order of at least $% before tax. Pick a store, or add to the order.', setting('warehouse_pickup_min');
    end if;
  end if;
  return v_so;
end $$;

notify pgrst, 'reload schema';
