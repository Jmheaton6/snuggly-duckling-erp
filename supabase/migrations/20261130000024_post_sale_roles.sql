-- POS sales: manager and cashier only. Warehouse may post a sale only when filling an open pickup order.
create or replace function post_sale(
  p_location_id int,
  p_lines jsonb,                       -- [{item_id, qty, unit_price?, discount?}]
  p_order_discount numeric default 0,  -- dollars off the whole ticket
  p_customer_id int default null,
  p_tender text default 'card',
  p_ts timestamptz default null,
  p_sales_order_id bigint default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_ts timestamptz := effective_ts(p_ts);
  v_rate numeric := setting('tax_rate');
  v_sale bigint;
  v_line jsonb;
  v_item items;
  v_n int := jsonb_array_length(coalesce(p_lines, '[]'::jsonb));
  v_i int := 0;
  v_qty numeric; v_price numeric; v_gross numeric; v_ldisc numeric; v_alloc numeric;
  v_subtotal numeric := 0; v_line_disc numeric := 0; v_base numeric; v_order_disc numeric; v_alloc_left numeric;
  v_line_cogs numeric; v_cogs numeric := 0; v_cost numeric;
  v_from_stock numeric; v_rest numeric;
  v_comp record;
  v_sl bigint;
  v_disc numeric; v_tax numeric; v_total numeric;
begin
  -- Ringing up a sale is for managers and cashiers. The warehouse only hands over pickup orders
  -- (fulfill_sales_order calls this with the order's id), so it may sell only for an open order.
  if p_sales_order_id is null then
    perform require_role('manager', 'cashier');
  else
    perform require_role('manager', 'cashier', 'warehouse');
    if not exists (select 1 from sales_orders where id = p_sales_order_id and status = 'placed') then
      raise exception 'Sales order % is not open', p_sales_order_id;
    end if;
  end if;
  if v_n = 0 then raise exception 'The sale has no items'; end if;
  if (select kind from locations where id = p_location_id) = 'hold' then
    raise exception 'Returns Hold stock cannot be sold';
  end if;

  -- First pass: totals, so an order-level discount can be shared across lines.
  for v_line in select * from jsonb_array_elements(p_lines) loop
    select * into v_item from items where id = (v_line->>'item_id')::int;
    if not found then raise exception 'Unknown item %', v_line->>'item_id'; end if;
    v_qty := (v_line->>'qty')::numeric;
    if v_qty is null or v_qty <= 0 then raise exception 'Quantity for % must be positive', v_item.name; end if;
    v_subtotal := v_subtotal + round(v_qty * coalesce((v_line->>'unit_price')::numeric, v_item.price), 2);
    v_ldisc := round(coalesce((v_line->>'discount')::numeric, 0), 2);
    v_gross := round(v_qty * coalesce((v_line->>'unit_price')::numeric, v_item.price), 2);
    if v_ldisc < 0 or v_ldisc > v_gross then
      raise exception 'The discount on % (%) can''t be more than the line (%)', v_item.name, v_ldisc, v_gross;
    end if;
    v_line_disc := v_line_disc + v_ldisc;
  end loop;
  v_base := v_subtotal - v_line_disc;
  v_order_disc := least(round(coalesce(p_order_discount, 0), 2), greatest(v_base, 0));
  v_alloc_left := v_order_disc;

  insert into sales (ts, location_id, customer_id, sales_order_id, subtotal, discount_total, tax, total, cogs, tax_rate, tender, user_id)
  values (v_ts, p_location_id, p_customer_id, p_sales_order_id, 0, 0, 0, 0, 0, v_rate, coalesce(p_tender, 'card'), auth.uid())
  returning id into v_sale;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_i := v_i + 1;
    select * into v_item from items where id = (v_line->>'item_id')::int;
    if v_item.kind = 'component' then
      raise exception '% is a component and is not sold on its own', v_item.name;
    end if;
    v_qty := (v_line->>'qty')::numeric;
    v_price := coalesce((v_line->>'unit_price')::numeric, v_item.price);
    v_gross := round(v_qty * v_price, 2);
    v_ldisc := round(coalesce((v_line->>'discount')::numeric, 0), 2);
    v_alloc := case when v_i = v_n or v_base = 0 then v_alloc_left
                    else round(v_order_disc * (v_gross - v_ldisc) / v_base, 2) end;
    v_alloc := least(v_alloc, v_alloc_left);
    v_alloc_left := v_alloc_left - v_alloc;

    insert into sale_lines (sale_id, item_id, qty, unit_price, discount, net_amount, cogs)
    values (v_sale, v_item.id, v_qty, v_price, v_ldisc + v_alloc, v_gross - v_ldisc - v_alloc, 0)
    returning id into v_sl;

    v_line_cogs := 0;
    if v_item.kind = 'kit' then
      -- Sell pre-packed boxes first; assemble the rest at the counter (backflush components).
      v_from_stock := least(v_qty, stock_qty(v_item.id, p_location_id));
      if v_from_stock > 0 then
        insert into inventory_txns (ts, item_id, location_id, qty, txn_type, ref_type, ref_id, user_id)
        values (v_ts, v_item.id, p_location_id, -v_from_stock, 'sale', 'sale', v_sale, auth.uid())
        returning unit_cost into v_cost;
        v_line_cogs := v_line_cogs + v_cost * v_from_stock;
      end if;
      v_rest := v_qty - v_from_stock;
      if v_rest > 0 then
        for v_comp in select component_id, qty_per from bom_lines where parent_id = v_item.id loop
          insert into inventory_txns (ts, item_id, location_id, qty, txn_type, ref_type, ref_id, note, user_id)
          values (v_ts, v_comp.component_id, p_location_id, -(v_rest * v_comp.qty_per), 'sale_kit', 'sale', v_sale,
                  'Backflushed for ' || v_item.name, auth.uid())
          returning unit_cost into v_cost;
          v_line_cogs := v_line_cogs + v_cost * v_rest * v_comp.qty_per;
        end loop;
      end if;
    else
      insert into inventory_txns (ts, item_id, location_id, qty, txn_type, ref_type, ref_id, user_id)
      values (v_ts, v_item.id, p_location_id, -v_qty, 'sale', 'sale', v_sale, auth.uid())
      returning unit_cost into v_cost;
      v_line_cogs := v_cost * v_qty;
    end if;

    update sale_lines set cogs = round(v_line_cogs, 2) where id = v_sl;
    v_cogs := v_cogs + round(v_line_cogs, 2);
  end loop;

  v_disc := v_line_disc + v_order_disc;
  v_tax := round((v_subtotal - v_disc) * v_rate, 2);
  v_total := v_subtotal - v_disc + v_tax;
  update sales set subtotal = v_subtotal, discount_total = v_disc, tax = v_tax, total = v_total, cogs = v_cogs
   where id = v_sale;

  perform post_je(v_ts, 'sale', v_sale, 'Sale', '1000', v_total);
  perform post_je(v_ts, 'sale', v_sale, 'Sale', '4100', v_disc);
  perform post_je(v_ts, 'sale', v_sale, 'Sale', '4000', -v_subtotal);
  perform post_je(v_ts, 'sale', v_sale, 'Sale', '2100', -v_tax);
  perform post_je(v_ts, 'sale', v_sale, 'Sale', '5000', v_cogs);
  perform post_je(v_ts, 'sale', v_sale, 'Sale', '1200', -v_cogs);
  return v_sale;
end $$;

notify pgrst, 'reload schema';
