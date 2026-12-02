-- Every work order is made at the Warehouse & Kitchen (MRP's work orders already go there). The New work order
-- form no longer offers a location, and the database refuses any other location, so the rule holds whichever
-- screen calls it. Gift boxes packed at the register are post_sale, not a work order, so they're unaffected.
-- Same signature as before, so grants stay as they are.
create or replace function create_production_order(
  p_item_id int, p_qty numeric, p_location_id int,
  p_due_date date default null, p_sales_order_id bigint default null,
  p_ts timestamptz default null, p_note text default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  perform require_role('manager', 'warehouse');
  if not exists (select 1 from bom_lines where parent_id = p_item_id) then
    raise exception 'This item has no bill of materials';
  end if;
  if coalesce(p_qty, 0) <= 0 then raise exception 'Quantity must be positive'; end if;
  if (select kind from locations where id = p_location_id) is distinct from 'warehouse' then
    raise exception 'Work orders are made at the Warehouse & Kitchen';
  end if;
  insert into production_orders (item_id, location_id, qty_planned, due_date, sales_order_id, created_at, note, created_by)
  values (p_item_id, p_location_id, p_qty, p_due_date, p_sales_order_id, effective_ts(p_ts), p_note, auth.uid())
  returning id into v_id;
  return v_id;
end $$;

notify pgrst, 'reload schema';
