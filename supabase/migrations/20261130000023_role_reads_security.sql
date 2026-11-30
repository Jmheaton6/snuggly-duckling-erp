-- Supabase-only (skipped by the local PGlite harness, like 0005_security).
-- Reads by role, not just "any staff": the books are for managers, purchasing is for the people
-- who buy (manager, warehouse). Every write already went through role-checked functions; this
-- closes reads too, so a cashier can't pull the P&L or what we owe suppliers from the API.
do $$
declare t text;
begin
  foreach t in array array['journal_lines', 'accounts', 'expenses'] loop
    execute format('drop policy "staff read" on %I', t);
    execute format('create policy "managers read" on %I for select to authenticated using ((select app_role()) in (%L, %L))', t, 'manager', 'system');
  end loop;
  foreach t in array array['purchase_orders', 'po_lines', 'po_receipts', 'po_receipt_lines', 'supplier_bills'] loop
    execute format('drop policy "staff read" on %I', t);
    execute format('create policy "buyers read" on %I for select to authenticated using ((select app_role()) in (%L, %L, %L))', t, 'manager', 'warehouse', 'system');
  end loop;
end $$;

-- Everyone on staff still sees how much of each item is on order and when it's expected
-- (Inventory, Items), so this one summary view reads as its owner instead of the caller.
alter view v_on_order set (security_invoker = false);

notify pgrst, 'reload schema';
