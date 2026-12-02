# How the Snuggly Duckling ERP works

The interactive version is the **System Map** artifact; this file is the same facts in text.

## The three rules everything follows
1. **One inventory ledger.** Every stock movement is a row in `inventory_txns`. On hand = the sum of those rows. A trigger updates `stock` and the weighted average cost, and refuses anything that would go negative.
2. **One journal.** The same database function writes the books (`journal_lines`), so stock and money can't disagree.
3. **Live.** Every screen listens for changes (Supabase Realtime) and refreshes within about a second.

## Design system: Graphite and gold
- **Source of truth:** the "Snuggly Duckling ERP" design system in Claude Design (`tokens.json`). The app pins its exact values in `src/index.css` (`@theme`): zinc neutrals, a gold brand scale, and green / red / blue / violet for status.
- **Rules:**
  - Soft graphite `zinc-700` sidebar (labels `zinc-300`, hover `zinc-600`) on a near-white `zinc-50` page; the active page is a gold pill with dark text.
  - Gold is for actions: the **primary** button is `gold-500` with dark text, one per screen.
  - Selected toggles and step dots stay dark (`zinc-900`).
  - Never gold text on white; links and yellow badges use `gold-800`.
  - Focus rings are `gold-700` on light surfaces and `gold-500` in the sidebar.
- **Where it lives:** `src/index.css` (palette), `src/components/ui.tsx` (Button, Badge, Kpi, inputs, Modal, Drawer, MathNote), `src/app/Shell.tsx` (sidebar), and the chart colors in `Dashboard.tsx` and `ReportsPage.tsx`: zinc-600 and gold-500 bars, with tooltip and legend text kept dark.
- **If Wright asks** "why these colors?": neutral surfaces keep dense numbers readable, and one action color makes the next step obvious on every screen. Status is always a word in a badge, never color alone.

## Sign-in and Dashboard
- **Does:** one sign-in page for staff and customers; the role on the login (manager, cashier, warehouse, customer) decides which screens and data you get. The Dashboard shows six live tiles in two rows:
  - Money: net sales (last 7 days), gross margin (30 days), inventory value.
  - Operations: open sales orders, POs in transit, owed to suppliers.

  Each tile opens the page that explains it (Reports, Financials, Financials, Sales Orders, Purchase Orders, Suppliers).
- **Lives:** Dashboard → `v_daily_sales` (sales and COGS by day and store), `items.inventory_value`, counts from `sales_orders` / `purchase_orders`, unpaid `supplier_bills`. Roles: `profiles.role`, enforced by database security rules (RLS), not just the menu.
- **Concept:** gross margin = (net sales − COGS) ÷ net sales, with COGS at weighted average cost. The 7-day tile shows an average per open day (days with sales; Sundays are closed) instead of a % vs last week, because the reset moves the Halloween rush into "last week" and makes a fake drop.
- **Roles (Nov 30, Leah's review):** three layers.
  1. **Screens:** a page opens only for the roles its menu item lists (`src/app/nav.ts`); typing the address anyway sends you to the Dashboard (`App.tsx`).
  2. **Reads:** the books (`journal_lines`, `accounts`, `expenses`) are readable by managers only; purchasing (`purchase_orders`, `po_lines`, `po_receipts`, `po_receipt_lines`, `supplier_bills`) by manager and warehouse (migration 0023). Everything else staff can read. The on-order summary (`v_on_order`) stays visible to all staff so Inventory's On order column is right for everyone.
  3. **Writes:** every change goes through a database function that checks the role. Ringing up a sale is manager or cashier; the warehouse can post a sale only when handing over an open pickup order (migration 0024).
  - Dashboard: money tiles (sales, margin, inventory value, owed) and the sales chart are for managers; POs in transit also for the warehouse. Ripple view is manager-only (it shows journal entries).
  - Checked by `tests/roles-live.mjs` against the live site (the local test database has no roles, so RLS can't run in `db:check`; `db:check` covers the POS-sale role rule).
- **If Wright asks** "is the cashier just hiding menu items?": no. The page won't open for a cashier even by typing its address, and the database refuses a cashier's request to read the books or purchasing, or to do anything a cashier isn't allowed to do.

## Wow factor: Ripple view
- **Does:** a live feed of every transaction. For the one you pick (or the newest, with **Following live** on), it shows:
  1. **Document:** what was done.
  2. **Stock ledger:** each item and location, on hand before → after, cost, and average cost before → after.
  3. **Books:** the journal lines, a balanced check, and the effect on profit, cash, inventory, money owed to suppliers, and sales tax owed.
  4. **Ripples:** MRP's new starting on hand, reorder status, backorders, supplier bills and scorecard, and which screens updated.
- **Easier to read (Dec 1):** a one-sentence summary on top ("Dr. Zach Wright picked up SO-00173 at Main Street Store: 96 × House Trail Mix…, $1,097.01 paid by card"); a **See it on →** link on every row (Inventory, Sales Orders, Purchase Orders, Production and MRP open the exact item or document through `?open=<id>`, `src/lib/links.ts`); the journal has an **In plain words** column (Cash = money came in, Revenue = what we earned…); section 4 is **What happens next (status as of right now)** in groups: Below reorder point (resale → suggested PO), Planned by MRP (made items, boxes and components, never an EOQ), Backordered, Fine. Stock before → after is that transaction's history; section 4 is today's status.
- **Lives:** Ripple view → `find_activity`, `ripple`. Every stock-ledger row now records `qty_after`, `avg_cost_before` and `avg_cost_after` (set by the costing trigger).
- **Demo:** put Ripple view on the screen, then ring a sale or scan-receive a PO on another device. It appears within about a second. "See the ripple" on any receipt jumps to that sale.
- **If Wright asks** "how do you know the numbers are consistent?": the same database step writes the document, the ledger and the journal. Debits always equal credits, and on hand is the running total of the ledger.
- **Finding any transaction (Nov 30):** the Activity list has a search box and filters (`find_activity`, migration 0020). Type a document number to search all history: **S-17164** (sale), **SO-** (sales order, plus the sale that fulfilled it), **PO-** (the PO and its receipts), **WO-**, **R-**, **TR-**; a bare number matches any type. Without a number, pick a type (Sales, Returns, PO receipts, Production, Transfers, Stock adjustments, Supplier payments…) and a period (today, 7, 45, 365 days, all time); it shows the newest 100. "See the ripple" on a receipt opens that sale however old.
- **If Wright asks** "show me the books for one sale": type its receipt number in Ripple view. The Document box has subtotal, discounts, tax, total and cost of goods; the Books section has the balanced journal entry and its effect on profit, cash and inventory.

---

## Sell

### Point of Sale
- **More than the store has (Dec 1):** type any quantity. A line over what this store has turns yellow *before* Charge. The customer buys what's here, and the rest goes one of three ways: **1. at another store** (a store with enough: the cashier tells them; Charge notes on the sale "3 more Licorice at Riverside (customer sent there)"); **2. here tomorrow** (the warehouse has enough: Charge also places a pickup order here for tomorrow and moves the stock warehouse → this store right away; if the warehouse is short, the order waits for the next delivery); **3. just what's here**. Picking an option sets the line to what's here and shows the plan in green ("The other 3: pickup order here for Dec 3, shipped from the warehouse"). A walk-in who orders the rest types a name (phone optional) and is added as a customer. Lines that share parts (a box packed at the counter + loose Colas) are added up and checked too.
- **Where it lives:** Point of Sale → `post_sale`, then `rest_of_sale(sale, item, qty, plan, location, date)` (migration 0028) for each planned line: it writes `sales.note`, the pickup order (`sales_orders.rest_of_sale_id` = the sale) and the transfer (note "For SO-00173, the rest of S-16554").
- **None here at all (Dec 1):** an item this store has 0 of is no longer grayed out: the tile says "Out here · options", and tapping it shows the same three options for the whole quantity: **1. Get all N at another store** (the line comes off and the cashier tells them where), **2. Pickup order for all N here tomorrow** (or later if the warehouse is short), **3. Don't order it**. With option 2 the line stays at $0 and the button reads **Place pickup order (paid at pickup)**: nothing is charged at the counter, because revenue is recognized when they pick it up. `rest_of_sale` takes no sale then (`p_sale_id` null) and gets the customer and store directly (migration 0029); the pickup order's note says "Ordered at the register (none in stock here)". If the cart has other items in stock, those are charged and the pickup order is attached to that sale as usual.
- **If Wright asks** "why not charge for the pickup order now?": we follow revenue at handover. A pickup order is a promise, not a sale; the customer pays when the goods change hands, same as every other pickup order.
- **Gift boxes for "the rest here tomorrow" (Dec 2, migration 0032):** the warehouse's number counts boxes it *could pack* from components, but the transfer used to move only boxes already packed, so 30 Sweet Tooth Boxes (buy 18, order 12) failed: the ledger refused (on hand 0) and no pickup order was made. Now `rest_of_sale` calls `transfer_stock(…, p_pack_kits => true)`. If the warehouse has fewer packed boxes than needed, it packs the missing ones there first: components out (`prod_issue`, at average cost), boxes in (`prod_receipt`, at what those components cost), the same way `post_sale` packs a box at the counter. Then it moves them all. The packing rows carry the transfer's reference and `transfers.packed` records how many, so the transfer's Ripple view says "Packed 12 × Sweet Tooth Box at the Warehouse & Kitchen from its components, then moved 12…". Its ledger shows the components (labeled "packed into gift boxes here"), the boxes coming in, and the move. The sale's Ripple sentence says "12 packed and moved from the Warehouse & Kitchen". No journal lines: components became boxes at the same cost, all inventory. Other transfers (Transfers page, Move from warehouse) don't pack (`p_pack_kits` defaults to false). Tested in `db:check`.
- **Move from warehouse for gift boxes (Dec 2):** the Sales Orders drawer now shows **Move N from warehouse** on a backordered gift box line too (it used to be hidden for gift boxes). N counts packed boxes plus what the warehouse can pack from components. The button calls `transfer_stock(…, p_pack_kits => true)`, so any missing boxes are packed at the warehouse first, and the line says "Packs N at the warehouse first, from components".
- **If Wright asks** "isn't packing production?": it's the same idea as a tiny work order, but it happens right when the box ships, like packing at the counter. Components leave inventory and boxes enter at the same cost, so it's traceable in the ledger without a separate work order.
- **Ripple view:** the sale's sentence ends with where the rest is ("The rest (3 × Licorice Twists) is on pickup order SO-00173 at Main Street Store for Dec 3, moved from the Warehouse & Kitchen (TR-…)" or "The customer was sent elsewhere for the rest: 3 more Licorice at Riverside"), and What happens next lists it first with a link; the order's Document says "At the register: the rest of S-16554". So every unit is accounted for: 22 off the Main Street shelf, 3 from the warehouse.
- **Does:** scan or search items, discounts, tax, cash change, printed receipt. A line discount can't be more than the line (the screen stops at the line total and `post_sale` refuses more, migration 0017); the order discount was already capped at the ticket.
- **Lives:** POS page → `post_sale` → `sales`, `sale_lines`, `inventory_txns`, `journal_lines`.
- **Affects:** on hand at that store; Dr Cash / Dr Discounts / Cr Revenue / Cr Tax Payable; Dr COGS / Cr Inventory at average cost; shop availability; MRP on hand. Gift boxes use packed boxes first, then backflush their components.
- **If Wright asks** "where does COGS come from?": qty × the item's average cost at that moment.

### Sales orders and the customer shop
- **Warehouse pickup (Dec 1, migration 0027):** only business customers with an order of at least the Settings **Warehouse pickup minimum** ($250, before tax) can pick up at the Warehouse & Kitchen; everyone else picks up at a store. `create_sales_order` refuses anything else; the shop only lists the warehouse for business customers and the staff form greys it out with the reason. Every past warehouse pickup in the history was a business order of $311 or more.
- **Shop options (Dec 1):** a cart line the pickup store can't fill shows what's ready now, when the rest arrives, what other locations have today, and a one-tap switch to a location that has it all.
- **Move N from warehouse (Dec 1):** moves what this store still needs for the line *and* any earlier-pickup orders ahead of it (`v_sales_order_lines.short`, migration 0025), so one click clears the backorder; a note says how much covers earlier orders. The shop's product quantity can be typed (for big orders from a phone).
- **Demo customer:** Dr. Zach Wright, login zach.wright@example.com (made by `cli-setup.ts users`; kept by Reset demo).
- **Does:** a customer (shop) or staff member places a pickup order. Placed → Fulfilled → Closed, or Cancelled.
- **Lives:** Sales Orders and Customer Shop → `create_sales_order`, `fulfill_sales_order` (runs `post_sale`), `close_`, `cancel_sales_order`.
- **Affects:** a placed order changes no stock or money. It claims stock in pickup-date order (backorders, with an estimated date) and is a gross requirement in MRP. Fulfilling it posts the sale.
- **Estimated available date, from materials (Dec 2, migrations 0034–0035):** before, anything not already on a PO or work order was "today + lead time", and every box and made item has a 1-day lead time, so every backorder said "tomorrow" (all 13 open backorders said Dec 3, including 102 Game Day Boxes with only 29 gift boxes at the warehouse). Now `item_eta_plan(item, short, location)` works out the date for the units a location is short, in this order:
  1. **Warehouse stock:** finished units at the Warehouse & Kitchen not promised to orders picked up there → tomorrow (moved overnight).
  2. **On order:** open POs (expected date) and work orders, earliest first. A planned work order counts on its due date, or later if its own ingredients aren't ready yet ("WO-00165 ready Dec 4").
  3. **Has to be made** (made items and boxes): each component short at the warehouse is dated by these same rules (bought ones wait for their PO, or today + supplier lead time; made ones like Cheddar Popcorn go through the steps themselves). The item is ready **the latest component date + 1 day to make**.
  4. **Bought, not on order:** today + the supplier's lead time.
  It returns the date, a plain reason ("make 88 (Gift Box short 59: PO-00200 due Dec 9), then 1 day to make") and how many still have to be made. Sales Orders show **Because: …** under the date; the New order form, the customer shop and the POS "later" option use the same date for the quantity being asked for (the POS shows the reason too). The Ripple view of an order adds it in brackets. Each order is checked on its own, like the work order list; MRP is what weighs all orders against the same stock.
- **Make N (work order) on Sales Orders (Dec 2):** a backordered box or made item shows **Make N**, where N is exactly what the date says still has to be made, for managers and the warehouse. `make_work_orders(item, qty, sales order)` creates work orders at the warehouse: first for any made ingredient that's short there (after counting work orders already open for it), then the item itself, each due on its real ready date and linked to the order. Fixed-order-quantity items round up to whole lots, as MRP does. Existing work orders show as **Being made: WO-… · N due …**. Once the work order exists, the order's date comes from it. Tested in `db:check`: 60 Movie Night Box with 5 gift boxes and a 500-box PO → the day after the PO arrives, with 60 to make; Make creates one work order due that day, after which 0 remain to make; with Cheddar Popcorn out, Make creates a Cheddar Popcorn work order first, and the box is due the day after it.
- **If Wright asks** "how is the estimated available date calculated?": warehouse stock first, then what's on order, and for anything we make, the day after its last missing ingredient arrives. The screen shows the reason under the date, so you can trace any date to a PO or a work order.

### Returns & exchanges
- **Finding an old receipt (Dec 1):** "No receipt number? Look it up by customer, item or date" on Returns lists matching receipts (biggest first, up to 25) with what was on them and anything already returned; click one to open it. Receipts past the return window follow the rule below.
- **Return window, by role (Dec 1, migration 0031):** the receipt promises returns within **30 days**, set in Settings as **Return window (days)** (`return_window_days`). Days are counted on the calendar (Mountain time), the same way on screen and in the database. Past the window:
  - **Cashier:** a red note says "Past the 30-day return policy. A manager must approve this return." and the Refund / Complete exchange button stays greyed out. If the screen were skipped, `process_return` refuses it with the same message.
  - **Manager:** a yellow note and a required **Reason for exception** box. The button only turns on once there's a reason. `process_return` refuses a blank reason, and saves the reason on the return (`returns.override_reason`). `process_exchange` passes it through.
  - **Ripple view** of that return: a "Past return window: Manager exception: …" fact, a sentence in the summary, and a yellow **Policy exception** line under What happens next.
  - Seed history (the system role) isn't checked. `npm run db:check` tests both roles: a cashier is refused on an old receipt and allowed on a recent one; a manager with a blank reason is refused, and with a reason is allowed and the reason is saved.
- **If Wright asks** "why not just trust the cashier?": the rule lives in the database function, so it holds no matter which screen calls it (internal control: separation of duties). The manager can still make an exception, but it leaves a written reason that anyone can see in the Ripple view.
- **Rehearsed big return:** Timpanogos High Booster Club S-13790 (17 Game Day Boxes + 48 Colas, $522.04): 6 unopened + 4 crushed boxes (+ Split) + 24 Colas → refund $301.22 (= $280.86 + $20.36 tax), cost put back $125.69 at the original sale's cost; 6 boxes and 24 Colas to the Warehouse & Kitchen shelf (where it was sold), 4 boxes to Returns Hold. The Ripple view of the return flags what's in Returns Hold waiting for inspection.
- **Split (Dec 1):** **+ Split** under a line's quantity adds another row for the same item with its own quantity and reason, so 2 boxes can come back for 2 reasons (one crushed → Returns Hold, one changed mind → shelf), or in Exchange mode one is exchanged and one returned. `process_return` checks every row against what's still returnable, counting the rows before it, so the rows together can't exceed the receipt.
- **Does:** scan the receipt barcode (or type `S-…`). For each item pick a quantity and a reason.
  - **Changed mind / wrong item:** back on that store's shelf.
  - **Stale / crushed / broken seal / foreign object:** goes to **Returns Hold**. It's still inventory and still on the books, but it can't be sold and MRP doesn't count it.
  - **Exchange:** the same return, plus the new items post as a sale. The customer pays or gets back the difference.
- **Lives:** Returns & Exchanges → `process_return`, `process_exchange`.
- **Affects:** refund = net paid per unit × qty, plus tax at the receipt's rate. Dr Sales Returns + Dr Sales Tax Payable / Cr Cash. The item comes back at the cost it sold at: Dr Inventory / Cr COGS. You can't return more than was bought.
- **Returns Hold panel:** **Restock** (a transfer to a store, same cost) or **Scrap** (an adjustment: Dr Inventory Shrink / Cr Inventory).
- **If Wright asks** "why does a quality return go back into inventory at all?": the goods physically came back and still have cost. Hold keeps them counted, but off the shelf, until someone decides.

## Stock

### Inventory, transfers and counts
- **Lives:** Inventory, and Transfers & Counts → `transfer_stock`, `adjust_stock`.
- **Affects:** a transfer moves stock at average cost with no journal entry (the company owns the same goods). A count posts the difference to Inventory Shrink with a reason code.
- **If Wright asks** "why no journal entry on a transfer?": total inventory value doesn't change.
- **Transfers & Counts screen:** pick the item (scan or choose), then a **Transfer | Count / adjust** switch shows one form at a time (one primary button). For an adjustment, the reason decides what you type: **Cycle count** = what's on the shelf (variance = counted − system); **Damaged / Expired / Theft** = how many to remove (posted as −); **Found stock** = how many found (+). Returns Hold isn't offered here: restock or scrap it on Returns & Exchanges. The recent list shows the reason name and each adjustment's cost (qty × unit cost, the amount posted to Inventory Shrink).
- **If Wright asks** "what's a cycle count?": counting a few items often instead of one big annual count, fixing each variance with a reason code as you go, so shrink shows up on the P&L by cause.
- **Inventory grid:** item × location (Main Street, Riverside, Warehouse, Hold), then on hand, on order (sent POs), on open orders (promised on sales orders), backordered (open-order units stock can't cover, with the estimated available date under it), average cost and value. SKU sits under the name, made/kit/component items get a badge, and a type switch filters like on Items. Search still finds SKU and barcode.
- **Ledger window** (click an item, on Inventory or Items): the last 25 movements with location, qty (+/−), **Balance** = on hand at that location after the movement (`inventory_txns.qty_after`, set by a trigger), and unit cost. On hand in the grid is just these rows added up: perpetual inventory.
- **If Wright asks** "where does on hand come from?": nobody types it. Every sale, receipt, transfer, count and production run writes one ledger row per item and location, and on hand is the sum. The Balance column shows the running total.

### Barcodes
- UPC labels (Barcode Labels page, PDF download). Scanning works by USB scanner, the phone camera, or typing, in POS, receiving, counts and the customer shop.
- **Labels page:** a type switch (All · Resale · Made · Kits · Components, default Resale) or "Or just one item", label size (15 or 30 per letter page), copies of each, then Open to print or Download PDF. It's only reached from the sidebar (Stock → Barcode Labels).
- **UPC-A:** 12 digits = 850010 (company prefix) + item number + check digit. Cola = 850010 00106 7.
- **Scan → quantity → Confirm:** on POS, PO receiving, the customer shop (phone camera) and exchange items, every scan opens a small quantity window (`src/components/QtyPrompt.tsx`): the item, its price or what's still open, a quantity starting at 1 with − / +, and Confirm. Enter confirms, so a scanner user scans and presses Enter. Receiving won't take more than is still open on the line. While the window is open, more camera reads of the same label are ignored. Transfers & Counts and the receipt lookup on Returns only pick something, so they don't ask.
- **If Wright asks** "what happens when you scan?": a USB scanner types the digits and Enter like a keyboard; the app looks up the item by barcode (or SKU) and adds it to whatever you're doing: a sale, a receipt, a count, a return.

## Buy

### Purchase orders
- **Out of stock alert (Dec 1):** anything we buy that hits 0 (resale items everywhere, ingredients and packaging at the warehouse) shows in a red **Out of stock** card at the top of Purchase Orders (`useOutOfStock`, from `v_replenishment` where on hand ≤ 0, plus each item's open PO lines). Each item falls into one of three cases, listed in this order:
  1. **PO late** (red): "Out of stock · PO-00181 is 28 days late (6 lb still open)". Buttons: **Open PO** (chase the supplier), **Close short & reorder** (asks once, then closes the late PO with the existing `close_purchase_order`, or `cancel_purchase_order` if nothing was received, and opens a new PO for MRP's next quantity or the EOQ), and a smaller **Order more now**.
  2. **Nothing on order** (red): "Out of stock · nothing on order". Button: **Order N now** (MRP's next planned quantity for ingredients and packaging, the EOQ for resale).
  3. **On order, on time** (amber): "Out of stock · on order: 10 on PO-00190, due Dec 5. Nothing to do but wait." Button: **Open PO** only. There's no Order button, so we never double-order something already coming.
  Focus now and the warehouse Dashboard banner use the same words ("PO-00181 is 28 days late" / "nothing on order" / "on order, due Dec 5"), so no screen says "order it" for something already on its way. In Focus now, cases 1 and 2 sit with the red lines and case 3 with the amber ones, and a late PO already named on an out-of-stock line isn't repeated in the "late POs" line. Why it's needed: MRP counts a late PO's open quantity as a scheduled receipt, so it won't suggest a new buy until that PO arrives or is closed short. It's a kanban-style signal: empty bin → order card.
- **If Wright asks** "won't this make you order twice?": MRP trusts open POs, even late ones, so it won't double-order; this alert shows which empty shelves are already covered and which need a decision.
- **Focus now (Dec 1):** the top of the manager Dashboard lists what needs attention today from every section, worst first, each with a link: out of stock, late POs, pickup orders past their date, past-due MRP releases, work orders short on materials, resale items at the reorder point, backorders, suppliers rated Replace, overdue supplier bills. A category with nothing in it doesn't show (`src/modules/dashboard/FocusNow.tsx`).
- **If Wright asks** "how do you know you ran out?": the red alert on the Dashboard and Purchase Orders, the moment stock hits zero; one click starts the PO.
- **Does:** Draft → Sent → (Partly) Received → Closed. Expected date = date sent + the supplier's quoted lead time, locked in when sent. Each receipt is compared with it.
- **Lives:** Purchase Orders → `create_purchase_order`, `send_purchase_order`, `receive_purchase_order`, `close_`, `cancel_purchase_order`, `pay_supplier_bill`.
- **Affects:**
  - Sending: "On order", backorder dates, and MRP scheduled receipts.
  - Receiving: stock goes up at the PO price, average cost recalculates, Dr Inventory / Cr Accounts Payable, and a supplier bill is created (due = receipt date + terms).
  - Paying: Dr AP / Cr Cash.
- **Supplier's items only:** a PO can only contain items that supplier supplies (`items.supplier_id`). The New PO form lists only that supplier's items, and `create_purchase_order` refuses any other (migration 0016), so even a direct API call can't mix them.
- **Scan to receive:** each scan of a label adds 1 to that line. A label that isn't on the PO is refused.
- **If Wright asks** "what happens if they short-ship?": the PO stays Partly received. Close short, and the fill rate shows it.
- **PO central (one place to see and place POs):** the Purchase Orders page has three parts.
  - **Suggested POs:** split the textbook way. **Resale items** (independent demand) come from the reorder point: at or below it → order the EOQ. **Ingredients and packaging** (dependent demand) come from MRP's planned buys (`useMrpPlan`, the same plan the MRP page shows), released on their order-by date (past due → today). Lines are tagged EOQ or MRP and grouped by supplier. **Create PO** opens a new PO with the supplier and lines filled in; review it and Send.
  - **Calendar** (List | Calendar, `src/modules/purchasing/PoCalendar.tsx`, reusing `CalendarGrid`; last week plus the next four): **Order** (gold) = the day a supplier's items reach their reorder point, with a Create PO button for that day's EOQs. **Arriving** (blue) = a sent PO's expected date. **Late** (red) = a sent PO past its expected date, shown on today. **Arrived** (gray) = a receipt. Partly received POs show only as Arrived, because on time is judged by the first delivery.
  - **The PO list** with its status tabs.
- **Not here:** the formulas (Replenishment) and work orders for what we make (Production → Suggested work orders). MRP can still release its own planned orders, because that is part of MRP; a released PO then shows on PO central as Arriving.
- **If Wright asks** "why two planning methods?": the reorder point suits independent demand (customers buy cola at a steady rate, so keep safety stock). MRP suits dependent demand (kernels are needed only when we plan to make popcorn, so calculate exact quantities and dates). Each item uses one, so nothing is suggested twice.
- **If Wright asks** "why is that PO late?": expected = sent + quoted lead time (Nov 19 + 7 = Nov 26), and nothing has been received yet. When it is received, the first receipt date counts against the supplier's on-time % on the scorecard.

### Supplier scorecard (Suppliers page)
- All computed from PO history in `v_supplier_scorecard`:
  - **On time:** first receipt on or before the expected date.
  - **Actual lead time:** first receipt − date sent.
  - **Fill rate:** received ÷ ordered, on finished POs.
  - **Owed:** accounts payable. Receiving a PO creates a bill (Dr Inventory, Cr Accounts Payable) due on the receipt date + the supplier's terms (Net 30 = 30 days). Paying it on Purchase Orders clears it (Dr AP, Cr Cash). The column shows the unpaid total, the next due date and the terms. Not part of the rating.
- **Supplies:** click a supplier to see the active items that name it as their preferred supplier (`items.supplier_id`), with category, average cost and on hand, above the edit form.
- **Rating:** Keep = ≥ 90% on time, ≥ 95% fill **and** average lead time ≤ quoted · Replace = < 70% on time or < 90% fill · Watch = in between (the badge says which rule). All three scorecard measures feed it (migration 0018).
- **On screen (Dec 1, easier to read):** Rating is the second column and the list opens worst first (Replace, Watch, New, Keep). Each badge has its reason under it ("On time 84% < 90%", "Meets all three targets"), worked out in `ratingReason()` with the same rules as the view. Each column header carries its Keep target ("On time (≥ 90%)", "Fill rate (≥ 95%)", "Lead time (≤ quoted)"), and a measure that misses it is shaded: **yellow** = misses the Keep target, **red** = at the Replace level. So the eye goes straight to the reason a supplier isn't Keep (management by exception). Lead time reads "16.2 days / quoted 14"; Owed shows the total and one line under it (overdue in red, else next due date, then the terms). The rules, formulas and shading sit in the legend above the table.
- **If Wright asks** "why is Bonneville Watch when it fills 100%?": Keep needs all three. Bonneville was on time 16 of 19 (84% < 90%); its lead time averages exactly the 7 days it quotes, so on time is its one yellow cell.
- **If Wright asks** "why not just use the actual lead time for planning?": we could. Right now MRP and the reorder point use the quoted lead time, so a late supplier like Kraft & Crate (16.2 vs 14 days) eats into safety stock. The scorecard is how a manager catches that and either replaces them or raises the lead time on the item.

### Replenishment
- Computed in `v_replenishment` from daily usage (sales + units used in sold boxes + production issues) over the Settings window, counting zero days:
  - **ROP** = d̄ × L + z × σ × √L
  - **EOQ** = √(2DS ÷ H), with D = d̄ × 365 and H = holding rate × average cost
  - **Periodic review:** order up to d̄(R + L) + zσ√(R + L), minus on hand + on order
  - **Inventory position** = on hand + on order − committed to open sales orders (migration 0021, the textbook version)
  - **Order-by:** today if at or below ROP, else the first day usage brings it to or below ROP: today + ⌈(on hand + on order − ROP) ÷ d̄⌉ (rounded up, migration 0015, so "today" always means "at the reorder point now")
- **z:** one service level for every item (Settings, 1.65 ≈ 95% in stock during lead time). ABC classes (a different z for A, B and C items) were tried on Dec 1 and taken back out to keep it simple (migration 0030 restores the view as it was in 0021).
- **If Wright asks** "why not ABC classes?": we could give the high-dollar items a higher z, but one z keeps every reorder point explained with the same formula and inputs. ABC would only change safety stock (and so the ROP), not the EOQ.
- **Affects:** nothing is ordered on this page. Its numbers drive Suggested POs and the order calendar on Purchase Orders, and Suggested work orders on Production. Settings changes (S, H, z, R) recalculate all of them immediately.
- **If Wright asks** "why is the cola EOQ so big?": it's cheap to hold ($0.43 × 25%), so bigger, less frequent orders cost less overall.
- **On screen:** a legend shows the formula for the current method and the Settings inputs (z, S, H, R, the usage window), then the item list with Order by and the suggested quantity. Click an item for its math. Periodic review is shown as the other policy from class (its order-up-to math), but the store's suggestions use the reorder point.
- **If Wright asks** "why does safety stock beat lead-time demand for peanuts?": peanuts are used in trail-mix batches, not daily, so daily usage is lumpy (σ ≈ 2 × d̄), and lumpy demand needs more buffer.

## Make

### Production (work orders)
- **Does:** Planned → In progress → Completed, or Cancelled while still planned. Any item with a bill of materials (made items and gift boxes), always made at the **Warehouse & Kitchen**.
- **Where work orders are made (Dec 2, migration 0033):** New work order has no location dropdown. It says "Made at the Warehouse & Kitchen", and the components table shows on hand there. `create_production_order` refuses any other location ("Work orders are made at the Warehouse & Kitchen"), so the rule holds whichever screen calls it. MRP's and the "Make N" buttons already used the warehouse. Gift boxes packed at the register are part of `post_sale`, not a work order, so they're unchanged. Tested in `db:check` (a store work order is refused).
- **If Wright asks** "why only the warehouse?": that's where the kitchen and the packing table are, and where ingredients and packaging are received. Stores only sell. Pinning it in the database keeps MRP's single-site record honest.
- **Lives:** Production → `create_production_order`, `start_production_order`, `complete_production_order`, `cancel_production_order`.
- **Affects:**
  - **Start:** issues each component (qty started × qty per unit) out of that location. Dr Work in Process / Cr Inventory.
  - **Complete:** good units go on the shelf at material ÷ units started. The scrapped units' cost goes to Production Scrap. Dr Inventory + Dr Production Scrap / Cr Work in Process.
  - **MRP:** a planned work order is a scheduled receipt for the item, and its components are gross requirements.
- **Work order list:** on Planned, a **Ready to start?** column (Ready / Can start N / Short) from the components on hand at each work order's location; each order is checked on its own, so two orders for the same item can both say Ready even if together they'd run short. Good / scrap, Yield and Finished show only on Completed and All. Cycle time reads in minutes under an hour ("1 min", "1 sec per unit") and hours above.
- **Short components ("To start" column):** a planned work order lists each component's need vs on hand at its location. For each short one: an open work order that makes enough → **Being made: WO-…** (finish that first); stock at another location → **Move N from …** (`transfer_stock`, note "For WO-…"); something we make → **Make N** (`create_production_order`); something we buy → **Suggested on Purchase Orders** (MRP already counts this work order's materials). Start offers only what the components on hand cover: the button reads **Start N now** and the form opens at N (the scarcest component decides; more is refused), and it's greyed out when nothing can start. The database also refuses to take stock below zero.
- **If Wright asks** "why was MRP's work order short?": MRP nets stock at every location (the textbook record is single-site), but a work order issues only from its own location, and a released box needs popcorn another work order hasn't finished yet. The To start column shows exactly which fix applies.
- **Suggested work orders:** made items whose on hand + on order is at or below the reorder point, at the EOQ, with **Create work order** (due = today + production lead time). Same rule as Suggested POs; the math is on Replenishment.
- **Rules:** good + scrapped must equal units started (reworked units are inside good). Scrap or rework needs a quality reason code. Staff enter the actual start and finish times: up to 7 days back, never in the future, finish after start.
- **Report** (Production → Production report, by finish date):
  - **Yield** = good ÷ started
  - **First-pass yield** = (good − reworked) ÷ started
  - **Scrap rate** = scrapped ÷ started, plus scrap cost
  - **Cycle time** = start to finish
  - **On-time completion** = finished by the due date
  - Also broken down by item and by reason code.
- **If Wright asks** "how is the finished cost rolled up?": the components actually issued at their average cost, divided by units started. Scrap doesn't inflate the good units' cost; it's written off separately.

## Plan

### MRP
- **Remembers your item (Dec 2):** the MRP record reopens on the item you last looked at, even after leaving the page or reloading (saved in this browser only; a Ripple link to an item still opens that one).
- **Layout (Dec 1):** three numbered steps on top (master schedule → MRP record → planned orders); the MRP record comes first, each row with its plain meaning (gross requirements · total needed, projected on hand · left at week end, net requirements · still short, planned order releases · when to place them); planned orders are grouped by the week to place them, week 1 open.
- **Lives:** MRP page; `src/modules/mrp/engine.ts` uses the Chapter 10 record formulas (`npm run test:mrp` checks it against the slide problems).
- **Does:** master schedule → gross requirements by week → net against on hand and scheduled receipts → lot size (L4L or FOQ; L4L rounds up to whole units unless sold by weight) → release offset by lead time → each parent's releases become its components' gross requirements, level by level.
- **Master production schedule (MPS, Nov 30):** for each item we make or pack (3 made items, 3 gift boxes), the record starts with **Forecast (MPS)** = units sold per open day (last 180 days, direct sales only, `v_mps_rate`) × open days that week (Sundays closed; week 1 from today), and **Customer orders** (open sales orders due that week). Gross requirements = the **greater** of the two + whatever parents need (dependent demand). `npm run test:mrp` checks the rule.
- **Who plans what:** resale items → the reorder point (Suggested POs). Everything we make or pack, and the ingredients and packaging that go into them → MRP (Suggested work orders on Production = MRP's planned make orders due today; Suggested POs for ingredients and packaging = MRP's planned buys).
- **If Wright asks** "where does MRP get its demand?": from the master schedule. For each item we make or pack, each week it takes the forecast (average units sold per open day × open days) or the customer orders due that week, whichever is greater, so orders already inside the forecast aren't counted twice. Components get their demand from their parents' planned releases.
- **Affects:** "Release" turns a planned order into a sent PO or a planned work order, which then shows as a scheduled receipt. Edit LT / Q changes the item, and the plan recalculates.

## Money and reports

### Financials
- **Profit & loss for any period,** built from the journal (`account_activity`):
  - Net sales = revenue − discounts − returns
  - Gross profit = net sales − COGS − shrink − production scrap
  - Net income = gross profit − payroll − rent − utilities
- **Inventory turnover** = COGS ÷ average inventory, where average = (Inventory account at the start + at the end) ÷ 2 (`account_balance`). Per year = × 365 ÷ days. Days of inventory = days ÷ turnover.
- **Valuation:** on hand × weighted average cost, by location and by item (Returns Hold included). It's shown next to the books' Inventory balance, which should match to within cents of rounding.

### Reports
- **Sales by day or week:** by store, with tickets, average ticket and gross margin.
- **Top sellers:** from `top_items`, before returns.
- **Low stock:** at or near the reorder point, with EOQ and order-by date. The same numbers as Replenishment.
- **Inventory by location.**
- **Supplier performance:** actual vs quoted lead time, on time, fill rate, rating.
