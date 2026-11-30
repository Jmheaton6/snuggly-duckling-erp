-- A PO may only contain items that its supplier supplies (items.supplier_id).
-- The New PO form only lists those items; this makes the database enforce it too.
create or replace function create_purchase_order(
  p_supplier_id int,
  p_location_id int,
  p_lines jsonb,                 -- [{item_id, qty, unit_cost?}]
  p_send boolean default true,
  p_ts timestamptz default null,
  p_note text default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_po bigint;
  v_line jsonb;
  v_bad text;
begin
  perform require_role('manager', 'warehouse');
  if (select kind from locations where id = p_location_id) = 'hold' then
    raise exception 'Purchase orders cannot be received into Returns Hold';
  end if;
  if jsonb_array_length(coalesce(p_lines, '[]'::jsonb)) = 0 then raise exception 'The PO has no items'; end if;
  select i.name into v_bad from jsonb_array_elements(p_lines) e join items i on i.id = (e->>'item_id')::int
   where i.supplier_id is distinct from p_supplier_id limit 1;
  if v_bad is not null then
    raise exception '% is not supplied by %', v_bad, (select name from suppliers where id = p_supplier_id);
  end if;

  insert into purchase_orders (supplier_id, location_id, created_at, note, created_by)
  values (p_supplier_id, p_location_id, effective_ts(p_ts), p_note, auth.uid())
  returning id into v_po;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    if coalesce((v_line->>'qty')::numeric, 0) <= 0 then raise exception 'PO quantities must be positive'; end if;
    insert into po_lines (po_id, item_id, qty_ordered, unit_cost)
    values (v_po, (v_line->>'item_id')::int, (v_line->>'qty')::numeric,
            coalesce((v_line->>'unit_cost')::numeric, last_cost((v_line->>'item_id')::int)));
  end loop;

  if p_send then perform send_purchase_order(v_po, p_ts); end if;
  return v_po;
end $$;

notify pgrst, 'reload schema';
