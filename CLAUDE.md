# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Warehouse/POS system for a rice importer: packing lists → containers → unloading → stock → order slips. The local backend is Node.js/Fastify/Drizzle/PostgreSQL under `server/`; `BACKEND_PLAN.md` is the architecture contract. `SUPABASEREADME.md` is retained only as history for the replaced Supabase MVP.

## Commands

```bash
npm run dev                              # Vite dev server
npm run dev:server                       # local API server
npx tsc --noEmit -p tsconfig.app.json    # type check
npm run build                            # type check + production build
npm run lint                             # eslint
```

- `npm run build` passes. Vite reports a large-chunk warning; route-level code splitting is future housekeeping.
- Lint baseline: `no-explicit-any` (from the `ColumnDef<Row, any>` pattern) and `react-refresh/only-export-components` on table files. Both are expected.
- There are no tests.
- Frontend env: `VITE_API_BASE_URL=/api/v1`. Vite proxies `/api` to the local server on port 3000.
- Backend env and setup are documented in `server/README.md`.

## Deployment state

- Local development uses Vite on port 5173 and Fastify on port 3000.
- Temporary team testing uses a static Coolify frontend at
  `https://wms.redantech.com` and a separate Coolify API at
  `https://wms-api.redantech.com`.
- The hosted frontend requires the build variable
  `VITE_API_BASE_URL=https://wms-api.redantech.com/api/v1` and an Nginx
  `try_files $uri $uri/ /index.html` SPA fallback.
- The current backend enables CORS only when `NODE_ENV` is not `production`.
  The temporary hosted setup therefore uses `NODE_ENV=development`; fixing
  this configuration is required before calling the hosted deployment
  production-ready.

## Architecture

### Data layer (`src/queries/`)
Three layers. Pages never call `fetch` directly.
1. `types.ts` and `posTypes.ts` hold row shapes, list params, and mutation inputs. Keep them matched to API responses.
2. `warehouse.ts`, `pos.ts`, and `auth.ts` hold plain async REST functions over `utils/api-client.ts`, with no React.
3. `useHooks.ts` holds React Query hooks and the `qk` key factory. Keys are hierarchical, so invalidating a prefix refreshes a whole family:
   - `["notebook", ...]`: shipment list and single container
   - `["discrepancies", ...]`: variance, open questions and their count
   - `["stock", ...]`

**Mutations go through transactional API endpoints:**
- Shipment creation, unloading, container transitions, stock movement, and order-slip revisions hold all business logic server-side. The client only builds payloads and invalidates keys.

**Domain rules that affect UI code:**
- `container_item.qty_sacks` is declared and `actual_qty_sacks` is counted (NULL until unload). Stock follows the counted value.
- A container may list the same product on several lines (e.g. at two prices). Unload discrepancies therefore target a line by `container_item_id`; only UNDECLARED names a product, and only one not already on the container. Stock balances, stock-summary reports and reversals add the lines per product; receiving detail and the variance view show each line.
- UNLOADED is only reached through `unload_container`. It is enabled only from DELIVERED.
- Discrepancy reasons:
  - SHORT, OVER and DAMAGED need `actual_qty`.
  - UNDECLARED needs `actual_qty` and creates a new line.
  - OTHER needs a `note` and writes nothing.
- Always filter variance to `status = 'UNLOADED'`, or pending containers read as total losses. `GET /discrepancies/variance` pages by shipment and nests its unloaded containers, each with its product lines.
- Container dates (at port, delivered, unloaded) are corrected through `PATCH /containers/:id/dates`, only for dates already set and never on cancelled containers or archived shipments. A new at-port date recomputes `pull_out_before`; a new unload date re-dates that container's `INBOUND_UNLOAD` movements.
- A mistaken status is undone through `POST /containers/:id/move-back` with an optional reason (a blank one is recorded as "No reason given"): UNLOADED → DELIVERED (posts `SHIPMENT_REVERSAL` movements, clears counts and discrepancies, deletes undeclared lines; asks for `NEGATIVE_INVENTORY_CONFIRMATION_REQUIRED`), DELIVERED → ARRIVED_AT_PORT/DOCUMENTED, ARRIVED_AT_PORT → DOCUMENTED. Earlier steps only clear dates. A re-unloaded container therefore has several `INBOUND_UNLOAD` batches; only the latest is live.
- Notes live on `container.notes` (optional). `shipment` has no notes column.
- Shipments are archived manually through `POST /shipments/:id/archive`, which only accepts shipments whose containers are all unloaded or cancelled. Archived shipments can be restored from the Archived list.
- Editing a shipment (`PATCH /shipments/:id`) is refused while it's archived. Once any container has progressed, a save rebuilds every container: discrepancies are cleared and unloaded containers are recounted at declared sacks (under review with the client). `DELETE /shipments/:id` hard-deletes and reverses stock. Neither deletes ledger rows: they post `SHIPMENT_REVERSAL` movements, and a deleted container's movements lose `container_id` and get its name in `note`. Both ask for confirmation through `NEGATIVE_INVENTORY_CONFIRMATION_REQUIRED` (see `container/negative-inventory.tsx`).
- `product_category.size_kg` is optional. A sizeless product can be given a size once through `PATCH /products/:id` (`PRODUCT_SIZE_FIXED` afterwards). The identity index uses `coalesce(size_kg, 0)`, so there's at most one sizeless product per brand + variety. Sizeless products sort last; labels go through `fmtSize`/`fmtProductName` (server: `variant()`), never `` `${size_kg}kg` ``, and weights show "—".
- `product_category.is_available` is the only availability signal. `selling_price` lives on `product_category`, not `stock_status`.
- PostgREST can't order parent rows by an embedded table's column. `order(..., { referencedTable })` only sorts the embed.

### Routing and auth
- `src/main.tsx` declares the routes.
- `common/components/sidebar/nav-items.tsx` (`NAV_ITEMS`) is the single source of truth for which role may see which path. Three things read it: the sidebar, the post-login landing redirect, and the `AppLayout` route guard.
- Nested routes are claimed by prefix. `/containers/items`, `/containers/:id/unload` and `/containers/discrepancies` all belong to the `/containers` entry.
- **A new top-level route must be registered in `NAV_ITEMS`**, otherwise the guard denies it.
- Warehouse pages require `warehouse_admin`; order-slip pages require `pos_admin`.
- The client-side guard is UX only. Backend session and role checks are the real boundary.

### UI conventions
- Pages live in `pages/WMS/<area>/`, split into `*-page.tsx` (state, filters, queries, layout) and `*-table.tsx` (TanStack column defs rendered through `DataTable`).
- **Tables:** every table uses `common/items/table/table.tsx` (`DataTable`). It takes TanStack `ColumnDef`s and renders them with antd `Table`. It supports `meta: { fixed }` for pinned columns and `renderExpanded` for nested rows. Hooks can't be called in a column def, so render a component from `cell` when a cell needs state or mutations (see `container/container-actions.tsx`).
- **Forms:** add and edit forms use `common/items/modal/modal.tsx` (`CommonModalForm`). It renders its own trigger button. `children` can be a function of the form, which is useful with `Form.useWatch` for conditional fields.
- **Errors:** `ErrorNotificationPopup()` returns `{ showError, contextHolder }`. Render the holder.
- **Formatting:** `pages/WMS/type-format/format.ts` holds shared formatting. Always label products with `fmtProduct`, which drops the code when a product has none. `STATUS_LABEL`/`STATUS_COLOR` and `REASON_LABEL`/`REASON_COLOR` cover statuses and discrepancy reasons.
- **Draft pages:** `create-shipment-page.tsx` and `resolve-discrepancy-page.tsx` build their payload in local state, with client keys stripped before submit. Both show a "Registered products" reference card on the right, beside a `flex: 1` main column.
- **Register shipment keyboard flow:** new shipments (not edits) get a Quick setup box: a container count (Enter) and/or pasted numbers one per line (Ctrl+Enter) build the cards, auto-detecting each shipping company from the number's prefix. Shrinking the count drops cards from the end, confirming first if they have entries. In a card, Enter on the number goes to the product picker, product → Sacks → Tab → Price, and Ctrl+Enter jumps to the next card (Submit after the last). "Same products as container N" copies the previous card's rows; a product added again prefills the latest price entered for it in the shipment. Notes sit behind an "Add note" link.
- List pages reset `page` to 1 on any filter change and use `placeholderData: keepPreviousData`.
- **Container steps:** the first of a container's actions is the next step (Mark at port → Mark delivered → Unload). It acts on one click and is dated today; there is no date picker, including on the unload page. Wrong clicks and late entries are fixed with Edit dates or Move back, shown alongside hauling and Cancel container. `ContainerActions` shows them as a row on the container card (`inline`) and behind a Manage dropdown in table rows.
- **International skips At port:** on `/containers` (international) the UI goes Documented → Mark delivered, with no At port chip, mass step, move-back target, Port Pull-Out tab or sidebar badge (`use-skips-port.ts`, read from the route). National (`/national`) keeps At port. The server still accepts ARRIVED_AT_PORT for either.
- **Mass container steps:** with the Documented, At port or Delivered status chip picked, the status list has a tick box per row and `container-bulk-actions.tsx` on its card. Every mass step asks first (a popconfirm, or the Move back modal). Documented: Mark at port (skips containers whose shipping company has no grace period). At port: Mark delivered (unset hauling becomes own truck) and Move back to Documented. Delivered: Unload as all matched (declared quantities, no discrepancies; skips delivered dates after today) and Move back to At port (skips containers with no port arrival date) or Documented. Rows start ticked, except on Delivered, where they start unticked so each unload is a deliberate choice. `useBulkContainerUpdate` calls the single-container endpoints one container at a time, so each keeps its own checks and audit row (the move-back reason lands in `audit_log.details`), and a failure doesn't stop the rest.
