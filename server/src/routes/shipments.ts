import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  containerDiscrepancies,
  containerStatus,
  containerItems,
  containers,
  productCategories,
  shippingCompanies,
  shipments,
  stockBalances,
  stockMovements,
  suppliers,
} from "../db/schema.js";
import { ApiError } from "../lib/api-error.js";
import { requireRole } from "../plugins/auth.js";

const isoDate = z.iso.date();
const idParams = z.object({ id: z.uuid() });
const markSoaPaidBody = z.object({
  containerIds: z.array(z.uuid()).min(1).max(100),
}).refine(
  ({ containerIds }) => new Set(containerIds).size === containerIds.length,
  { message: "Container IDs must be unique", path: ["containerIds"] },
);

const shipmentQuery = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  dateFrom: isoDate,
  dateTo: isoDate,
  supplierId: z.uuid().optional(),
  shippingCompanyId: z.uuid().optional(),
  containerNo: z.string().trim().max(100).optional(),
  kind: z.enum(["INTERNATIONAL", "NATIONAL"]).optional(),
  archived: z.stringbool().default(false),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
});
const portPullOutQuery = z.object({
  kind: z.enum(["INTERNATIONAL", "NATIONAL"]),
});

const shipmentBody = z.object({
  supplierId: z.uuid(),
  dateListReceived: isoDate,
  reference: z.string().trim().max(500).nullable().default(null),
  allowNegativeInventory: z.boolean().optional().default(false),
  containers: z.array(z.object({
    id: z.uuid().optional(),
    container_no: z.string().trim().min(1).max(100),
    shipping_company_id: z.uuid(),
    notes: z.string().trim().max(2_000).nullable().optional(),
    items: z.array(z.object({
      id: z.uuid().optional(),
      product_category_id: z.uuid(),
      qty_sacks: z.number().int().nonnegative(),
      price_per_sack: z.number().nonnegative().nullable(),
    })).min(1),
  })).min(1),
});

const eventBody = z.object({ date: isoDate });
const arriveAtPortBody = z.object({
  date: isoDate,
});
const haulingBody = z.discriminatedUnion("assignment", [
  z.object({ assignment: z.literal("NOT_ASSIGNED") }),
  z.object({ assignment: z.literal("OWN_TRUCK") }),
  z.object({
    assignment: z.literal("THIRD_PARTY"),
    hauler: z.string().trim().min(1).max(500),
  }),
]);
const containerDatesBody = z
  .object({
    dateArrivedAtPort: isoDate.optional(),
    dateDelivered: isoDate.optional(),
    dateUnloaded: isoDate.optional(),
  })
  .refine(
    (body) => body.dateArrivedAtPort || body.dateDelivered || body.dateUnloaded,
    "Send at least one date",
  );
const moveBackBody = z.object({
  status: z.enum(["DOCUMENTED", "ARRIVED_AT_PORT", "DELIVERED"]),
  // Optional: a mis-click needs no explanation. A blank reason is recorded
  // as "No reason given" so the audit log and stock notes read cleanly.
  reason: z.string().trim().max(2_000).optional().transform((value) => value || "No reason given"),
  allowNegativeInventory: z.boolean().default(false),
});
const cancelBody = z.object({ reason: z.string().trim().min(1).max(1_000) });

// SHORT, OVER, DAMAGED and OTHER point at a declared line by its id, since a
// product can sit on several lines. UNDECLARED names a product with no line.
const discrepancyInput = z.object({
  container_item_id: z.uuid().optional(),
  product_category_id: z.uuid(),
  reason: z.enum(["SHORT", "OVER", "DAMAGED", "UNDECLARED", "OTHER"]),
  actual_qty: z.number().int().nonnegative().optional(),
  note: z.string().trim().max(2_000).nullable().optional(),
});

const unloadBody = z.object({
  dateUnloaded: isoDate,
  discrepancies: z.array(discrepancyInput).default([]),
});

function pageResult<T>(rows: T[], total: number, page: number, pageSize: number) {
  return {
    rows,
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

function assertDistinct(values: string[], message: string): void {
  if (new Set(values).size !== values.length) {
    throw new ApiError(400, "DUPLICATE_PRODUCT", message);
  }
}

function groupBy<T, K>(rows: T[], keyOf: (row: T) => K): Map<K, T[]> {
  const grouped = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const current = grouped.get(key);
    if (current) current.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ShipmentInput = z.infer<typeof shipmentBody>;

const deleteShipmentQuery = z.object({
  allowNegativeInventory: z.stringbool().default(false),
});

/** Checks the supplier, products and shipping companies, returning the supplier's kind. */
async function assertShipmentReferences(tx: Tx, input: ShipmentInput) {
  const [supplier] = await tx
    .select({ kind: suppliers.kind })
    .from(suppliers)
    .where(and(eq(suppliers.id, input.supplierId), eq(suppliers.isActive, true)))
    .limit(1);
  if (!supplier || supplier.kind === "LOCAL") {
    throw new ApiError(400, "UNKNOWN_SUPPLIER", "Supplier does not exist or cannot be used for shipments");
  }
  const productIds = [...new Set(input.containers.flatMap((container) => container.items.map((item) => item.product_category_id)))];
  const validProducts = await tx
    .select({ id: productCategories.id })
    .from(productCategories)
    .where(and(inArray(productCategories.id, productIds), eq(productCategories.isActive, true)));
  if (validProducts.length !== productIds.length) {
    throw new ApiError(400, "UNKNOWN_PRODUCT", "One or more products do not exist or are inactive");
  }
  const companyIds = [...new Set(input.containers.map((container) => container.shipping_company_id))];
  const validCompanies = await tx
    .select({ id: shippingCompanies.id })
    .from(shippingCompanies)
    .where(and(inArray(shippingCompanies.id, companyIds), eq(shippingCompanies.isActive, true)));
  if (validCompanies.length !== companyIds.length) {
    throw new ApiError(400, "UNKNOWN_SHIPPING_COMPANY", "One or more shipping companies do not exist or are inactive");
  }
  return supplier.kind;
}

type ContainerNet = { containerId: string; productCategoryId: string; net: number };

/** Sacks each container still holds in stock, per product: the sum of its movements. */
async function containerStockNet(tx: Tx, containerIds: string[]): Promise<ContainerNet[]> {
  if (!containerIds.length) return [];
  const rows = await tx
    .select({
      containerId: stockMovements.containerId,
      productCategoryId: stockMovements.productCategoryId,
      net: sql<number>`sum(${stockMovements.quantityDelta})::int`,
    })
    .from(stockMovements)
    .where(inArray(stockMovements.containerId, containerIds))
    .groupBy(stockMovements.containerId, stockMovements.productCategoryId);
  return rows.flatMap((row) => row.containerId && row.net
    ? [{ containerId: row.containerId, productCategoryId: row.productCategoryId, net: Number(row.net) }]
    : []);
}

/**
 * Locks the affected balances. Unless confirmed, refuses when the net change
 * would take a balance below zero, listing those products for the client.
 */
async function assertStockCovers(tx: Tx, delta: Map<string, number>, allowNegative: boolean) {
  const productIds = [...delta.keys()].filter((productId) => delta.get(productId)).sort();
  if (!productIds.length) return;
  const balances = await tx
    .select({ id: stockBalances.productCategoryId, remaining: stockBalances.remainingQty })
    .from(stockBalances)
    .where(inArray(stockBalances.productCategoryId, productIds))
    .orderBy(asc(stockBalances.productCategoryId))
    .for("update");
  const current = new Map(balances.map((balance) => [balance.id, balance.remaining]));
  const negative = productIds
    .filter((productId) => delta.get(productId)! < 0)
    .map((productId) => ({ productId, balance: (current.get(productId) ?? 0) + delta.get(productId)! }))
    .filter((item) => item.balance < 0);
  if (negative.length && !allowNegative) {
    throw new ApiError(409, "NEGATIVE_INVENTORY_CONFIRMATION_REQUIRED", "This change will make inventory negative", negative);
  }
}

/** Moves the balance and appends the ledger row, with the balance it left behind. */
async function postMovement(tx: Tx, movement: Omit<typeof stockMovements.$inferInsert, "balanceAfter">) {
  const [balance] = await tx
    .insert(stockBalances)
    .values({ productCategoryId: movement.productCategoryId, remainingQty: movement.quantityDelta })
    .onConflictDoUpdate({
      target: stockBalances.productCategoryId,
      set: { remainingQty: sql`${stockBalances.remainingQty} + ${movement.quantityDelta}`, updatedAt: new Date() },
    })
    .returning({ remainingQty: stockBalances.remainingQty });
  if (!balance) throw new ApiError(500, "STOCK_UPDATE_FAILED", "Stock balance was not updated");
  await tx.insert(stockMovements).values({ ...movement, balanceAfter: balance.remainingQty });
}

/**
 * Posts one SHIPMENT_REVERSAL per container and product that still holds
 * stock, so the ledger shows the sacks leaving instead of history vanishing.
 * Containers that are about to be deleted get no link (see detachContainers).
 */
async function reverseContainerStock(
  tx: Tx,
  nets: ContainerNet[],
  options: { userId: string; noteFor: (containerId: string) => string; unlinked: Set<string> },
) {
  const batchId = randomUUID();
  for (const row of nets) {
    await postMovement(tx, {
      batchId,
      productCategoryId: row.productCategoryId,
      movementType: "SHIPMENT_REVERSAL",
      quantityDelta: -row.net,
      containerId: options.unlinked.has(row.containerId) ? null : row.containerId,
      note: options.noteFor(row.containerId),
      createdBy: options.userId,
    });
  }
}

/**
 * Before a container is hard-deleted, its movements drop the link (the FK is
 * RESTRICT) and keep the container number and supplier in their note.
 */
async function detachContainers(tx: Tx, labels: Map<string, string>) {
  for (const [containerId, label] of labels) {
    await tx
      .update(stockMovements)
      .set({ containerId: null, note: sql`concat_ws(' · ', ${stockMovements.note}, ${label}::text)` })
      .where(eq(stockMovements.containerId, containerId));
  }
}

/** "OCLU1234567 (Supplier)" — how a deleted container is named in the ledger. */
async function containerLabels(tx: Tx, containerIds: string[]) {
  if (!containerIds.length) return new Map<string, string>();
  const rows = await tx
    .select({ id: containers.id, containerNo: containers.containerNo, supplier: suppliers.name })
    .from(containers)
    .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
    .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
    .where(inArray(containers.id, containerIds));
  return new Map(rows.map((row) => [row.id, `${row.containerNo ?? "No box"} (${row.supplier})`]));
}

function addCalendarDays(isoDateValue: string, days: number): string {
  const date = new Date(`${isoDateValue}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const containerListQuery = shipmentQuery.extend({
  status: z.enum(containerStatus.enumValues).optional(),
});

/** Filters on the shipment and its supplier, shared by the shipment and container lists. */
function shipmentFilters(query: z.infer<typeof shipmentQuery>) {
  return [
    gte(shipments.dateListReceived, query.dateFrom),
    lte(shipments.dateListReceived, query.dateTo),
    query.archived ? isNotNull(shipments.archivedAt) : isNull(shipments.archivedAt),
    ...(query.kind ? [eq(suppliers.kind, query.kind)] : []),
    ...(query.supplierId ? [eq(shipments.supplierId, query.supplierId)] : []),
  ];
}

/** A shipment's own fields, as the shipment list and container list return them. */
const shipmentSummaryFields = {
  id: shipments.id,
  date_list_received: shipments.dateListReceived,
  reference: shipments.reference,
  archived_at: shipments.archivedAt,
  supplier: {
    id: suppliers.id,
    name: suppliers.name,
    code: suppliers.code,
    origin: suppliers.origin,
    kind: suppliers.kind,
  },
};

/**
 * Containers matching `where`, each with its items, in the shape the notebook
 * renders. The shipment id is returned beside each container for grouping.
 */
async function loadContainers(where: SQL) {
  const containerRows = await db
    .select({
      id: containers.id,
      shipmentId: containers.shipmentId,
      container_no: containers.containerNo,
      notes: containers.notes,
      is_company_truck: containers.isCompanyTruck,
      hauler: containers.hauler,
      shipping_company: {
        id: shippingCompanies.id,
        name: shippingCompanies.name,
        code: shippingCompanies.code,
        grace_period_days: shippingCompanies.gracePeriodDays,
      },
      status: containers.status,
      soa_paid_at: containers.soaPaidAt,
      soa_paid_by: containers.soaPaidBy,
      date_arrived_at_port: containers.dateArrivedAtPort,
      pull_out_before: containers.pullOutBefore,
      date_delivered: containers.dateDelivered,
      date_unloaded: containers.dateUnloaded,
      items_match: containers.itemsMatch,
    })
    .from(containers)
    .leftJoin(shippingCompanies, eq(containers.shippingCompanyId, shippingCompanies.id))
    .where(where)
    // Containers created with one shipment can share the same transaction
    // timestamp. The immutable id makes their order stable across updates and
    // refreshes when createdAt ties.
    .orderBy(asc(containers.createdAt), asc(containers.id));

  const itemRows = containerRows.length
    ? await db
      .select({
        id: containerItems.id,
        containerId: containerItems.containerId,
        qty_sacks: containerItems.qtySacks,
        actual_qty_sacks: containerItems.actualQtySacks,
        price_per_sack: containerItems.pricePerSack,
        product_category: {
          id: productCategories.id,
          brand: productCategories.brand,
          variety: productCategories.variety,
          code: productCategories.code,
          size_kg: productCategories.sizeKg,
        },
      })
      .from(containerItems)
      .innerJoin(productCategories, eq(containerItems.productCategoryId, productCategories.id))
      .where(inArray(containerItems.containerId, containerRows.map((row) => row.id)))
      .orderBy(asc(containerItems.createdAt))
    : [];
  const itemsByContainer = groupBy(itemRows, (row) => row.containerId);

  return containerRows.map(({ shipmentId, shipping_company, ...container }) => ({
    shipmentId,
    container: {
      ...container,
      shipping_company: shipping_company?.id ? shipping_company : null,
      container_item: (itemsByContainer.get(container.id) ?? []).map((item) => ({
        id: item.id,
        qty_sacks: item.qty_sacks,
        actual_qty_sacks: item.actual_qty_sacks,
        price_per_sack: item.price_per_sack,
        product_category: item.product_category,
      })),
    },
  }));
}

export async function shipmentRoutes(app: FastifyInstance): Promise<void> {
  const warehouseOnly = { preHandler: requireRole("warehouse_admin") };

  app.get("/port-pull-outs", warehouseOnly, async (request) => {
    const query = portPullOutQuery.parse(request.query);
    return db
      .select({
        id: containers.id,
        container_no: containers.containerNo,
        date_arrived_at_port: containers.dateArrivedAtPort,
        pull_out_before: containers.pullOutBefore,
        shipment_reference: shipments.reference,
        supplier: suppliers.name,
        shipping_company: shippingCompanies.name,
        shipping_company_code: shippingCompanies.code,
      })
      .from(containers)
      .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .leftJoin(shippingCompanies, eq(containers.shippingCompanyId, shippingCompanies.id))
      .where(and(eq(containers.status, "ARRIVED_AT_PORT"), eq(suppliers.kind, query.kind), isNull(shipments.archivedAt)))
      .orderBy(asc(containers.pullOutBefore), asc(containers.dateArrivedAtPort));
  });

  // Container numbers still in use on active shipments of one kind, for the
  // register form's duplicate check. Unloaded and cancelled containers are
  // left out, since shipping lines reuse the same box on later trips.
  app.get("/containers/open-numbers", warehouseOnly, async (request) => {
    const query = portPullOutQuery.parse(request.query);
    return db
      .select({
        id: containers.id,
        container_no: containers.containerNo,
        shipment_id: containers.shipmentId,
        supplier: suppliers.name,
        date_list_received: shipments.dateListReceived,
      })
      .from(containers)
      .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(and(
        isNotNull(containers.containerNo),
        inArray(containers.status, ["DOCUMENTED", "ARRIVED_AT_PORT", "DELIVERED"]),
        eq(suppliers.kind, query.kind),
        isNull(shipments.archivedAt),
      ));
  });

  app.get("/shipments", warehouseOnly, async (request) => {
    const query = shipmentQuery.parse(request.query);
    if (query.dateFrom > query.dateTo) {
      throw new ApiError(400, "INVALID_DATE_RANGE", "dateFrom cannot be after dateTo");
    }

    const filters = [
      ...shipmentFilters(query),
      ...(query.shippingCompanyId ? [sql`exists (select 1 from container shipping_company_container where shipping_company_container.shipment_id = ${shipments.id} and shipping_company_container.shipping_company_id = ${query.shippingCompanyId})`] : []),
      ...(query.containerNo ? [sql`exists (select 1 from container search_container where search_container.shipment_id = ${shipments.id} and lower(search_container.container_no) like ${`%${query.containerNo.toLowerCase()}%`})`] : []),
    ];
    const where = and(...filters);
    const [countRow] = await db
      .select({ value: count() })
      .from(shipments)
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(where);
    const total = countRow?.value ?? 0;

    const shipmentRows = await db
      .select(shipmentSummaryFields)
      .from(shipments)
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(where)
      .orderBy(
        query.sortDir === "asc" ? asc(shipments.dateListReceived) : desc(shipments.dateListReceived),
        query.sortDir === "asc" ? asc(shipments.createdAt) : desc(shipments.createdAt),
      )
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    if (!shipmentRows.length) return pageResult([], total, query.page, query.pageSize);

    const loaded = await loadContainers(inArray(containers.shipmentId, shipmentRows.map((row) => row.id)));
    const containersByShipment = groupBy(loaded, (entry) => entry.shipmentId);

    return pageResult(
      shipmentRows.map((row) => ({
        ...row,
        container: (containersByShipment.get(row.id) ?? []).map((entry) => entry.container),
      })),
      total,
      query.page,
      query.pageSize,
    );
  });

  // Containers across shipments, optionally in one status. The shipment
  // filters still apply; containerNo matches the container itself.
  app.get("/containers", warehouseOnly, async (request) => {
    const query = containerListQuery.parse(request.query);
    if (query.dateFrom > query.dateTo) {
      throw new ApiError(400, "INVALID_DATE_RANGE", "dateFrom cannot be after dateTo");
    }

    const where = and(
      ...(query.status ? [eq(containers.status, query.status)] : []),
      ...shipmentFilters(query),
      ...(query.shippingCompanyId ? [eq(containers.shippingCompanyId, query.shippingCompanyId)] : []),
      ...(query.containerNo ? [sql`lower(${containers.containerNo}) like ${`%${query.containerNo.toLowerCase()}%`}`] : []),
    );
    const [countRow] = await db
      .select({ value: count() })
      .from(containers)
      .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(where);
    const total = countRow?.value ?? 0;

    const order = query.sortDir === "asc" ? asc : desc;
    const pageIds = (await db
      .select({ id: containers.id })
      .from(containers)
      .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(where)
      .orderBy(
        order(shipments.dateListReceived),
        order(shipments.createdAt),
        asc(containers.createdAt),
        asc(containers.id),
      )
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize)).map((row) => row.id);

    if (!pageIds.length) return pageResult([], total, query.page, query.pageSize);

    const loaded = new Map((await loadContainers(inArray(containers.id, pageIds))).map((entry) => [entry.container.id, entry]));
    const shipmentIds = [...new Set([...loaded.values()].map((entry) => entry.shipmentId))];
    const summaries = new Map((await db
      .select(shipmentSummaryFields)
      .from(shipments)
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .where(inArray(shipments.id, shipmentIds))).map((row) => [row.id, row]));

    const rows = pageIds.flatMap((id) => {
      const entry = loaded.get(id);
      const shipment = entry && summaries.get(entry.shipmentId);
      return entry && shipment ? [{ ...entry.container, shipment }] : [];
    });
    return pageResult(rows, total, query.page, query.pageSize);
  });

  app.post("/shipments/:id/archive", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const userId = request.currentUser!.id;

    return db.transaction(async (tx) => {
      const [shipment] = await tx
        .select({ id: shipments.id, archivedAt: shipments.archivedAt })
        .from(shipments)
        .where(eq(shipments.id, id))
        .limit(1);

      if (!shipment) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
      if (shipment.archivedAt) return { id, archived_at: shipment.archivedAt };

      const rows = await tx
        .select({ status: containers.status })
        .from(containers)
        .where(eq(containers.shipmentId, id));
      const complete = rows.length > 0 && rows.every(
        ({ status }) => status === "UNLOADED" || status === "CANCELLED",
      );
      if (!complete) {
        throw new ApiError(
          409,
          "SHIPMENT_NOT_COMPLETE",
          "Only shipments whose containers are all unloaded or cancelled can be archived",
        );
      }

      const archivedAt = new Date();
      await tx
        .update(shipments)
        .set({ archivedAt, archivedBy: userId })
        .where(eq(shipments.id, id));
      return { id, archived_at: archivedAt };
    });
  });

  app.post("/shipments/:id/restore", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const [restored] = await db
      .update(shipments)
      .set({ archivedAt: null, archivedBy: null })
      .where(and(eq(shipments.id, id), isNotNull(shipments.archivedAt)))
      .returning({ id: shipments.id });

    if (restored) return restored;
    const [shipment] = await db
      .select({ id: shipments.id })
      .from(shipments)
      .where(eq(shipments.id, id))
      .limit(1);
    if (!shipment) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    return shipment;
  });

  app.post("/shipments/:id/soa/mark-paid", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const { containerIds } = markSoaPaidBody.parse(request.body);
    const userId = request.currentUser!.id;

    return db.transaction(async (tx) => {
      const [shipment] = await tx
        .select({ id: shipments.id })
        .from(shipments)
        .where(eq(shipments.id, id))
        .limit(1);
      if (!shipment) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");

      // Lock and validate the complete submitted set before changing anything.
      // This prevents cross-shipment IDs and partial updates.
      const selected = await tx
        .select({ id: containers.id, paidAt: containers.soaPaidAt })
        .from(containers)
        .where(and(eq(containers.shipmentId, id), inArray(containers.id, containerIds)))
        .orderBy(asc(containers.id))
        .for("update");
      if (selected.length !== containerIds.length) {
        throw new ApiError(400, "CONTAINER_NOT_ON_SHIPMENT", "One or more selected containers do not belong to this shipment");
      }

      const newlyPaidIds = selected.filter((container) => !container.paidAt).map((container) => container.id);
      const paidAt = new Date();
      if (newlyPaidIds.length) {
        await tx
          .update(containers)
          .set({ soaPaidAt: paidAt, soaPaidBy: userId, updatedAt: paidAt })
          .where(inArray(containers.id, newlyPaidIds));
      }

      (request as typeof request & { body: unknown }).body = {
        shipmentId: id,
        containerIds,
        newlyPaidIds,
        alreadyPaidIds: selected.filter((container) => container.paidAt).map((container) => container.id),
      };
      return {
        shipment_id: id,
        paid_at: paidAt,
        container_ids: containerIds,
        newly_paid_ids: newlyPaidIds,
      };
    });
  });

  app.post("/shipments/:id/soa/mark-unpaid", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const { containerIds } = markSoaPaidBody.parse(request.body);

    return db.transaction(async (tx) => {
      const [shipment] = await tx
        .select({ id: shipments.id })
        .from(shipments)
        .where(eq(shipments.id, id))
        .limit(1);
      if (!shipment) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");

      const selected = await tx
        .select({ id: containers.id, paidAt: containers.soaPaidAt })
        .from(containers)
        .where(and(eq(containers.shipmentId, id), inArray(containers.id, containerIds)))
        .orderBy(asc(containers.id))
        .for("update");
      if (selected.length !== containerIds.length) {
        throw new ApiError(400, "CONTAINER_NOT_ON_SHIPMENT", "One or more selected containers do not belong to this shipment");
      }

      const newlyUnpaidIds = selected.filter((container) => container.paidAt).map((container) => container.id);
      if (newlyUnpaidIds.length) {
        await tx
          .update(containers)
          .set({ soaPaidAt: null, soaPaidBy: null, updatedAt: new Date() })
          .where(inArray(containers.id, newlyUnpaidIds));
      }

      (request as typeof request & { body: unknown }).body = {
        shipmentId: id,
        containerIds,
        newlyUnpaidIds,
        alreadyUnpaidIds: selected.filter((container) => !container.paidAt).map((container) => container.id),
      };
      return {
        shipment_id: id,
        container_ids: containerIds,
        newly_unpaid_ids: newlyUnpaidIds,
      };
    });
  });

  app.post("/shipments", warehouseOnly, async (request, reply) => {
    const input = shipmentBody.parse(request.body);

    const shipmentId = await db.transaction(async (tx) => {
      const [supplier] = await tx
        .select({ kind: suppliers.kind })
        .from(suppliers)
        .where(and(eq(suppliers.id, input.supplierId), eq(suppliers.isActive, true)))
        .limit(1);
      if (!supplier) throw new ApiError(400, "UNKNOWN_SUPPLIER", "Supplier does not exist or is inactive");
      if (supplier.kind === "LOCAL") {
        throw new ApiError(
          400,
          "SUPPLIER_NOT_SHIPPED",
          "Local suppliers are logged as deliveries, not packing lists",
        );
      }

      const productIds = [...new Set(input.containers.flatMap((c) => c.items.map((i) => i.product_category_id)))];
      const products = await tx
        .select({ id: productCategories.id })
        .from(productCategories)
        .where(and(inArray(productCategories.id, productIds), eq(productCategories.isActive, true)));
      if (products.length !== productIds.length) {
        throw new ApiError(400, "UNKNOWN_PRODUCT", "One or more products do not exist or are inactive");
      }

      const shippingCompanyIds = [...new Set(input.containers.map((c) => c.shipping_company_id))];
      const shippingCompanyRows = await tx
        .select({ id: shippingCompanies.id })
        .from(shippingCompanies)
        .where(and(inArray(shippingCompanies.id, shippingCompanyIds), eq(shippingCompanies.isActive, true)));
      if (shippingCompanyRows.length !== shippingCompanyIds.length) {
        throw new ApiError(400, "UNKNOWN_SHIPPING_COMPANY", "One or more shipping companies do not exist or are inactive");
      }

      const [created] = await tx
        .insert(shipments)
        .values({
          supplierId: input.supplierId,
          // Do not rely on the INTERNATIONAL database default: this route is
          // shared by international and national shipment registration, and
          // the composite FK requires the stored kind to match the supplier.
          supplierKind: supplier.kind,
          dateListReceived: input.dateListReceived,
          reference: input.reference,
          createdBy: request.currentUser!.id,
        })
        .returning({ id: shipments.id });
      if (!created) throw new ApiError(500, "CREATE_FAILED", "Shipment was not created");

      for (const container of input.containers) {
        const [createdContainer] = await tx
          .insert(containers)
          .values({
            shipmentId: created.id,
            containerNo: container.container_no,
            shippingCompanyId: container.shipping_company_id,
            notes: container.notes || null,
          })
          .returning({ id: containers.id });
        if (!createdContainer) throw new ApiError(500, "CREATE_FAILED", "Container was not created");

        await tx.insert(containerItems).values(container.items.map((item) => ({
          containerId: createdContainer.id,
          productCategoryId: item.product_category_id,
          qtySacks: item.qty_sacks,
          pricePerSack: item.price_per_sack,
        })));
      }
      return created.id;
    });

    return reply.code(201).send({ id: shipmentId });
  });

  app.patch("/shipments/:id", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = shipmentBody.parse(request.body);
    const userId = request.currentUser!.id;

    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: shipments.id, archivedAt: shipments.archivedAt })
        .from(shipments)
        .where(eq(shipments.id, id))
        .for("update");
      if (!existing) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
      if (existing.archivedAt) throw new ApiError(409, "SHIPMENT_ARCHIVED", "Restore the shipment before editing it");

      const supplierKind = await assertShipmentReferences(tx, input);
      const oldContainers = await tx
        .select({ id: containers.id, status: containers.status, dateUnloaded: containers.dateUnloaded, soaPaidAt: containers.soaPaidAt })
        .from(containers)
        .where(eq(containers.shipmentId, id));
      const oldIds = oldContainers.map((container) => container.id);
      // A paid container must keep its identity and payment history even when
      // the shipment has not advanced past Documented yet.
      const hasProgress = oldContainers.some((container) => container.status !== "DOCUMENTED" || container.soaPaidAt !== null);

      await tx
        .update(shipments)
        .set({ supplierId: input.supplierId, supplierKind, dateListReceived: input.dateListReceived, reference: input.reference })
        .where(eq(shipments.id, id));

      if (!hasProgress) {
        // Nothing has moved yet: replace the containers outright.
        if (oldIds.length) {
          await tx.delete(containerItems).where(inArray(containerItems.containerId, oldIds));
          await tx.delete(containers).where(eq(containers.shipmentId, id));
        }
        for (const container of input.containers) {
          const [created] = await tx
            .insert(containers)
            .values({ shipmentId: id, containerNo: container.container_no, shippingCompanyId: container.shipping_company_id, notes: container.notes || null })
            .returning({ id: containers.id });
          if (!created) throw new ApiError(500, "UPDATE_FAILED", "Container was not created");
          await tx.insert(containerItems).values(container.items.map((item) => ({
            containerId: created.id,
            productCategoryId: item.product_category_id,
            qtySacks: item.qty_sacks,
            pricePerSack: item.price_per_sack,
          })));
        }
        return;
      }

      // Once any container has progressed, every container is rebuilt from
      // the submitted list: its discrepancies are cleared and unloaded
      // containers are recounted at their declared sacks.
      const oldItems = await tx
        .select({
          id: containerItems.id,
          containerId: containerItems.containerId,
          productCategoryId: containerItems.productCategoryId,
          qtySacks: containerItems.qtySacks,
          actualQtySacks: containerItems.actualQtySacks,
          pricePerSack: containerItems.pricePerSack,
        })
        .from(containerItems)
        .where(inArray(containerItems.containerId, oldIds));
      const oldById = new Map(oldContainers.map((container) => [container.id, container]));
      const submittedIds = new Set(input.containers.flatMap((container) => container.id ? [container.id] : []));
      const removedIds = oldIds.filter((containerId) => !submittedIds.has(containerId));
      const removedPaid = oldContainers.filter((container) => container.soaPaidAt && !submittedIds.has(container.id));
      if (removedPaid.length) {
        throw new ApiError(409, "PAID_CONTAINER_REMOVAL", "A container already marked paid cannot be removed from its shipment");
      }
      const wasUnloaded = (containerId?: string) => Boolean(containerId && oldById.get(containerId)?.status === "UNLOADED");

      // Take back everything the shipment put into stock, then add back the
      // declared sacks of containers that were unloaded. Checked once, up front.
      const nets = await containerStockNet(tx, oldIds);
      const delta = new Map<string, number>();
      nets.forEach((row) => delta.set(row.productCategoryId, (delta.get(row.productCategoryId) ?? 0) - row.net));
      for (const container of input.containers) {
        if (!wasUnloaded(container.id)) continue;
        container.items.forEach((item) => delta.set(item.product_category_id, (delta.get(item.product_category_id) ?? 0) + item.qty_sacks));
      }
      await assertStockCovers(tx, delta, input.allowNegativeInventory);

      const removed = new Set(removedIds);
      const labels = await containerLabels(tx, oldIds);
      const removedNote = (containerId: string) => `Container removed from shipment: ${labels.get(containerId)}`;
      await reverseContainerStock(tx, nets, {
        userId,
        unlinked: removed,
        noteFor: (containerId) => removed.has(containerId)
          ? removedNote(containerId)
          : `Shipment edited, container recounted: ${labels.get(containerId)}`,
      });
      await detachContainers(tx, new Map(removedIds.map((containerId) => [containerId, removedNote(containerId)])));

      await tx.delete(containerDiscrepancies).where(inArray(containerDiscrepancies.containerId, oldIds));
      await tx.delete(containerItems).where(inArray(containerItems.containerId, oldIds));
      if (removedIds.length) await tx.delete(containers).where(inArray(containers.id, removedIds));

      for (const container of input.containers) {
        const previous = container.id ? oldById.get(container.id) : undefined;
        const fields = { containerNo: container.container_no, shippingCompanyId: container.shipping_company_id, notes: container.notes || null };
        let containerId = previous?.id;
        if (containerId) {
          await tx.update(containers).set({ ...fields, updatedAt: new Date() }).where(eq(containers.id, containerId));
        } else {
          const [created] = await tx.insert(containers).values({ shipmentId: id, ...fields }).returning({ id: containers.id });
          if (!created) throw new ApiError(500, "UPDATE_FAILED", "Container was not created");
          containerId = created.id;
        }

        const unloaded = wasUnloaded(previous?.id);
        await tx.insert(containerItems).values(container.items.map((item) => ({
          containerId: containerId!,
          productCategoryId: item.product_category_id,
          qtySacks: item.qty_sacks,
          actualQtySacks: unloaded ? item.qty_sacks : null,
          pricePerSack: item.price_per_sack,
        })));
        if (!unloaded) continue;

        const batchId = randomUUID();
        for (const item of container.items) {
          if (!item.qty_sacks) continue;
          await postMovement(tx, {
            batchId,
            productCategoryId: item.product_category_id,
            movementType: "INBOUND_UNLOAD",
            quantityDelta: item.qty_sacks,
            containerId,
            occurredAt: new Date(`${previous!.dateUnloaded ?? input.dateListReceived}T12:00:00Z`),
            createdBy: userId,
          });
        }
      }

      (request as typeof request & { body: unknown }).body = {
        before: { shipment: existing, containers: oldContainers, items: oldItems },
        after: input,
        inventoryReconciled: true,
      };
    });
    return { id };
  });

  app.delete("/shipments/:id", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const { allowNegativeInventory } = deleteShipmentQuery.parse(request.query);

    const snapshot = await db.transaction(async (tx) => {
      const [shipment] = await tx
        .select({
          id: shipments.id,
          supplierId: shipments.supplierId,
          dateListReceived: shipments.dateListReceived,
          reference: shipments.reference,
        })
        .from(shipments)
        .where(eq(shipments.id, id))
        .for("update");
      if (!shipment) throw new ApiError(404, "SHIPMENT_NOT_FOUND", "Shipment not found");

      const oldContainers = await tx
        .select({ id: containers.id, containerNo: containers.containerNo, status: containers.status, notes: containers.notes })
        .from(containers)
        .where(eq(containers.shipmentId, id));
      const containerIds = oldContainers.map((container) => container.id);
      const items = containerIds.length
        ? await tx
          .select({
            containerId: containerItems.containerId,
            productCategoryId: containerItems.productCategoryId,
            qtySacks: containerItems.qtySacks,
            actualQtySacks: containerItems.actualQtySacks,
            pricePerSack: containerItems.pricePerSack,
          })
          .from(containerItems)
          .where(inArray(containerItems.containerId, containerIds))
        : [];

      if (containerIds.length) {
        const nets = await containerStockNet(tx, containerIds);
        const delta = new Map<string, number>();
        nets.forEach((row) => delta.set(row.productCategoryId, (delta.get(row.productCategoryId) ?? 0) - row.net));
        await assertStockCovers(tx, delta, allowNegativeInventory);

        // The unload rows stay in the ledger, unlinked and named in their
        // note, and a reversal row takes the sacks back out.
        const labels = await containerLabels(tx, containerIds);
        const deletedNote = (containerId: string) => `Shipment deleted: ${labels.get(containerId)}`;
        await reverseContainerStock(tx, nets, {
          userId: request.currentUser!.id,
          unlinked: new Set(containerIds),
          noteFor: deletedNote,
        });
        await detachContainers(tx, new Map(containerIds.map((containerId) => [containerId, deletedNote(containerId)])));
        // container_discrepancy -> container_item is RESTRICT, so these go
        // before the cascade removes the items.
        await tx.delete(containerDiscrepancies).where(inArray(containerDiscrepancies.containerId, containerIds));
      }
      await tx.delete(shipments).where(eq(shipments.id, id));
      return { shipment, containers: oldContainers, items };
    });

    (request as typeof request & { body: unknown }).body = { deleted: snapshot, allowNegativeInventory };
    return { id };
  });

  app.get("/containers/:id", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const [container] = await db
      .select({
        id: containers.id,
        container_no: containers.containerNo,
        notes: containers.notes,
        is_company_truck: containers.isCompanyTruck,
        hauler: containers.hauler,
        shipping_company: {
          id: shippingCompanies.id,
          name: shippingCompanies.name,
          code: shippingCompanies.code,
          grace_period_days: shippingCompanies.gracePeriodDays,
        },
        status: containers.status,
        date_arrived_at_port: containers.dateArrivedAtPort,
        pull_out_before: containers.pullOutBefore,
        date_delivered: containers.dateDelivered,
        date_unloaded: containers.dateUnloaded,
        items_match: containers.itemsMatch,
        shipment: {
          id: shipments.id,
          date_list_received: shipments.dateListReceived,
          reference: shipments.reference,
        },
        supplier: { id: suppliers.id, name: suppliers.name },
      })
      .from(containers)
      .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
      .innerJoin(suppliers, eq(shipments.supplierId, suppliers.id))
      .leftJoin(shippingCompanies, eq(containers.shippingCompanyId, shippingCompanies.id))
      .where(eq(containers.id, id))
      .limit(1);
    if (!container) throw new ApiError(404, "CONTAINER_NOT_FOUND", "Container was not found");

    const items = await db
      .select({
        id: containerItems.id,
        qty_sacks: containerItems.qtySacks,
        actual_qty_sacks: containerItems.actualQtySacks,
        price_per_sack: containerItems.pricePerSack,
        product_category: {
          id: productCategories.id,
          brand: productCategories.brand,
          variety: productCategories.variety,
          code: productCategories.code,
          size_kg: productCategories.sizeKg,
        },
      })
      .from(containerItems)
      .innerJoin(productCategories, eq(containerItems.productCategoryId, productCategories.id))
      .where(eq(containerItems.containerId, id))
      .orderBy(asc(containerItems.createdAt));

    const { supplier, shipping_company, ...rest } = container;
    return {
      ...rest,
      shipment: { ...rest.shipment, supplier },
      shipping_company: shipping_company?.id ? shipping_company : null,
      container_item: items,
    };
  });

  app.post("/containers/:id/arrive-at-port", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = arriveAtPortBody.parse(request.body);
    const [company] = await db
      .select({ gracePeriodDays: shippingCompanies.gracePeriodDays })
      .from(containers)
      .leftJoin(shippingCompanies, eq(containers.shippingCompanyId, shippingCompanies.id))
      .where(eq(containers.id, id))
      .limit(1);
    if (!company) throw new ApiError(404, "CONTAINER_NOT_FOUND", "Container was not found");
    if (!company.gracePeriodDays) {
      throw new ApiError(
        409,
        "SHIPPING_COMPANY_GRACE_PERIOD_REQUIRED",
        "Set this shipping company's grace period before marking the container at port",
      );
    }
    const pullOutBefore = addCalendarDays(input.date, company.gracePeriodDays);
    const updated = await db
      .update(containers)
      .set({
        status: "ARRIVED_AT_PORT",
        dateArrivedAtPort: input.date,
        pullOutBefore,
        updatedAt: new Date(),
      })
      .where(and(eq(containers.id, id), eq(containers.status, "DOCUMENTED")))
      .returning({ id: containers.id, status: containers.status });
    if (!updated[0]) throw new ApiError(409, "INVALID_CONTAINER_TRANSITION", "Only a documented container can arrive at port");
    return updated[0];
  });

  app.patch("/containers/:id/hauling", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = haulingBody.parse(request.body);
    const assignment = input.assignment === "NOT_ASSIGNED"
      ? { isCompanyTruck: null, hauler: null }
      : input.assignment === "OWN_TRUCK"
        ? { isCompanyTruck: true, hauler: null }
        : { isCompanyTruck: false, hauler: input.hauler };

    const [updated] = await db
      .update(containers)
      .set({ ...assignment, updatedAt: new Date() })
      .where(and(
        eq(containers.id, id),
        inArray(containers.status, ["DOCUMENTED", "ARRIVED_AT_PORT"]),
      ))
      .returning({
        id: containers.id,
        is_company_truck: containers.isCompanyTruck,
        hauler: containers.hauler,
      });
    if (!updated) {
      throw new ApiError(
        409,
        "HAULING_ASSIGNMENT_LOCKED",
        "Hauling can only be changed before the container is delivered",
      );
    }
    return updated;
  });

  // Corrects dates already recorded by a transition. It never sets or clears
  // one, so the status/date pairing stays valid. Unload movements follow the
  // unload date so the stock log agrees with the reports.
  app.patch("/containers/:id/dates", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = containerDatesBody.parse(request.body);

    return db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${containers} where ${containers.id} = ${id} for update`);
      const [existing] = await tx
        .select({
          status: containers.status,
          dateArrivedAtPort: containers.dateArrivedAtPort,
          pullOutBefore: containers.pullOutBefore,
          dateDelivered: containers.dateDelivered,
          dateUnloaded: containers.dateUnloaded,
          archivedAt: shipments.archivedAt,
          gracePeriodDays: shippingCompanies.gracePeriodDays,
        })
        .from(containers)
        .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
        .leftJoin(shippingCompanies, eq(containers.shippingCompanyId, shippingCompanies.id))
        .where(eq(containers.id, id))
        .limit(1);
      if (!existing) throw new ApiError(404, "CONTAINER_NOT_FOUND", "Container was not found");
      if (existing.archivedAt) throw new ApiError(409, "SHIPMENT_ARCHIVED", "Restore the shipment before editing it");
      if (existing.status === "CANCELLED") {
        throw new ApiError(409, "CONTAINER_DATES_LOCKED", "A cancelled container's dates cannot be edited");
      }
      if (
        (input.dateArrivedAtPort && !existing.dateArrivedAtPort)
        || (input.dateDelivered && !existing.dateDelivered)
        || (input.dateUnloaded && !existing.dateUnloaded)
      ) {
        throw new ApiError(400, "CONTAINER_DATE_NOT_SET", "Only dates already recorded can be edited");
      }

      const next = {
        dateArrivedAtPort: input.dateArrivedAtPort ?? existing.dateArrivedAtPort,
        dateDelivered: input.dateDelivered ?? existing.dateDelivered,
        dateUnloaded: input.dateUnloaded ?? existing.dateUnloaded,
        pullOutBefore: existing.pullOutBefore,
      };
      if (next.dateArrivedAtPort && next.dateDelivered && next.dateDelivered < next.dateArrivedAtPort) {
        throw new ApiError(400, "INVALID_DELIVERY_DATE", "Delivery date cannot be before the port arrival date");
      }
      if (next.dateDelivered && next.dateUnloaded && next.dateUnloaded < next.dateDelivered) {
        throw new ApiError(400, "INVALID_UNLOAD_DATE", "Unload date cannot be before delivery date");
      }
      if (next.dateArrivedAtPort !== existing.dateArrivedAtPort) {
        if (!existing.gracePeriodDays) {
          throw new ApiError(
            409,
            "SHIPPING_COMPANY_GRACE_PERIOD_REQUIRED",
            "Set this shipping company's grace period before changing the port arrival date",
          );
        }
        next.pullOutBefore = addCalendarDays(next.dateArrivedAtPort!, existing.gracePeriodDays);
      }

      await tx
        .update(containers)
        .set({ ...next, updatedAt: new Date() })
        .where(eq(containers.id, id));

      if (next.dateUnloaded !== existing.dateUnloaded) {
        // Only the latest unload. Earlier ones were already reversed by a
        // recount or an undone unload and keep their own dates.
        await tx
          .update(stockMovements)
          .set({ occurredAt: new Date(`${next.dateUnloaded}T12:00:00Z`) })
          .where(and(
            eq(stockMovements.containerId, id),
            eq(stockMovements.movementType, "INBOUND_UNLOAD"),
            sql`${stockMovements.createdAt} = (
              select max(m.created_at) from ${stockMovements} m
              where m.container_id = ${id} and m.movement_type = 'INBOUND_UNLOAD'
            )`,
          ));
      }

      // The audit log records what changed, not just the submitted form.
      (request as typeof request & { body: unknown }).body = {
        before: {
          dateArrivedAtPort: existing.dateArrivedAtPort,
          dateDelivered: existing.dateDelivered,
          dateUnloaded: existing.dateUnloaded,
          pullOutBefore: existing.pullOutBefore,
        },
        after: next,
      };

      return {
        id,
        date_arrived_at_port: next.dateArrivedAtPort,
        pull_out_before: next.pullOutBefore,
        date_delivered: next.dateDelivered,
        date_unloaded: next.dateUnloaded,
      };
    });
  });

  // Undoes a status set by mistake. Unloaded only steps back to Delivered,
  // taking its sacks back out of stock; earlier steps only clear dates.
  app.post("/containers/:id/move-back", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = moveBackBody.parse(request.body);
    const userId = request.currentUser!.id;

    return db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${containers} where ${containers.id} = ${id} for update`);
      const [existing] = await tx
        .select({
          status: containers.status,
          dateArrivedAtPort: containers.dateArrivedAtPort,
          pullOutBefore: containers.pullOutBefore,
          dateDelivered: containers.dateDelivered,
          dateUnloaded: containers.dateUnloaded,
          itemsMatch: containers.itemsMatch,
          archivedAt: shipments.archivedAt,
        })
        .from(containers)
        .innerJoin(shipments, eq(containers.shipmentId, shipments.id))
        .where(eq(containers.id, id))
        .limit(1);
      if (!existing) throw new ApiError(404, "CONTAINER_NOT_FOUND", "Container was not found");
      if (existing.archivedAt) throw new ApiError(409, "SHIPMENT_ARCHIVED", "Restore the shipment before editing it");

      const allowed =
        existing.status === "UNLOADED" ? input.status === "DELIVERED"
        : existing.status === "DELIVERED"
          ? input.status === "DOCUMENTED" || (input.status === "ARRIVED_AT_PORT" && !!existing.dateArrivedAtPort)
        : existing.status === "ARRIVED_AT_PORT" ? input.status === "DOCUMENTED"
        : false;
      if (!allowed) {
        throw new ApiError(409, "INVALID_CONTAINER_TRANSITION", "The container cannot move back to that status");
      }

      const before = {
        status: existing.status,
        dateArrivedAtPort: existing.dateArrivedAtPort,
        pullOutBefore: existing.pullOutBefore,
        dateDelivered: existing.dateDelivered,
        dateUnloaded: existing.dateUnloaded,
      };
      let removedDiscrepancies: (typeof containerDiscrepancies.$inferSelect)[] = [];

      if (existing.status === "UNLOADED") {
        const nets = await containerStockNet(tx, [id]);
        const delta = new Map<string, number>();
        nets.forEach((row) => delta.set(row.productCategoryId, (delta.get(row.productCategoryId) ?? 0) - row.net));
        await assertStockCovers(tx, delta, input.allowNegativeInventory);
        const labels = await containerLabels(tx, [id]);
        await reverseContainerStock(tx, nets, {
          userId,
          unlinked: new Set(),
          noteFor: () => `Unload undone: ${labels.get(id)}. ${input.reason}`,
        });

        // Lines added as undeclared at unload go with it; declared lines
        // lose their count and wait for the next unload.
        removedDiscrepancies = await tx
          .delete(containerDiscrepancies)
          .where(eq(containerDiscrepancies.containerId, id))
          .returning();
        const undeclaredItemIds = removedDiscrepancies.flatMap((issue) =>
          issue.reason === "UNDECLARED" && issue.containerItemId ? [issue.containerItemId] : []);
        if (undeclaredItemIds.length) {
          await tx.delete(containerItems).where(inArray(containerItems.id, undeclaredItemIds));
        }
        await tx
          .update(containerItems)
          .set({ actualQtySacks: null })
          .where(eq(containerItems.containerId, id));
      }

      const next = input.status === "DELIVERED"
        ? { dateUnloaded: null, itemsMatch: null }
        : input.status === "ARRIVED_AT_PORT"
          ? { dateDelivered: null }
          : { dateArrivedAtPort: null, pullOutBefore: null, dateDelivered: null };
      await tx
        .update(containers)
        .set({ status: input.status, ...next, updatedAt: new Date() })
        .where(eq(containers.id, id));

      // The audit log records what was undone and why.
      (request as typeof request & { body: unknown }).body = {
        reason: input.reason,
        before,
        after: { status: input.status, ...next },
        ...(removedDiscrepancies.length ? { removedDiscrepancies } : {}),
        ...(existing.status === "UNLOADED" ? { stockReversed: true } : {}),
      };

      return { id, status: input.status };
    });
  });

  app.post("/containers/:id/deliver", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const { date } = eventBody.parse(request.body);
    const updated = await db
      .update(containers)
      .set({ status: "DELIVERED", dateDelivered: date, updatedAt: new Date() })
      .where(and(eq(containers.id, id), inArray(containers.status, ["DOCUMENTED", "ARRIVED_AT_PORT"])))
      .returning({ id: containers.id, status: containers.status, date_delivered: containers.dateDelivered });
    if (!updated[0]) throw new ApiError(409, "INVALID_CONTAINER_TRANSITION", "Container cannot be marked delivered from its current status");
    return updated[0];
  });

  app.post("/containers/:id/cancel", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const { reason } = cancelBody.parse(request.body);
    return db.transaction(async (tx) => {
      const updated = await tx
        .update(containers)
        .set({ status: "CANCELLED", cancellationReason: reason, updatedAt: new Date() })
        .where(and(eq(containers.id, id), inArray(containers.status, ["DOCUMENTED", "ARRIVED_AT_PORT", "DELIVERED"])))
        .returning({ id: containers.id, status: containers.status });
      if (!updated[0]) throw new ApiError(409, "INVALID_CONTAINER_TRANSITION", "Container cannot be cancelled from its current status");
      return updated[0];
    });
  });

  app.post("/containers/:id/unload", warehouseOnly, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = unloadBody.parse(request.body);
    const lineIssues = input.discrepancies.filter((issue) => issue.reason !== "UNDECLARED");
    const undeclaredIssues = input.discrepancies.filter((issue) => issue.reason === "UNDECLARED");
    if (lineIssues.some((issue) => !issue.container_item_id)) {
      throw new ApiError(400, "CONTAINER_ITEM_REQUIRED", "Pick the container line this issue belongs to");
    }
    assertDistinct(
      lineIssues.map((issue) => issue.container_item_id!),
      "Only one discrepancy is allowed per line",
    );
    assertDistinct(
      undeclaredIssues.map((issue) => issue.product_category_id),
      "An unlisted product can be added only once",
    );

    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${containers} where ${containers.id} = ${id} for update`);
      const [container] = await tx
        .select({ status: containers.status, delivered: containers.dateDelivered })
        .from(containers)
        .where(eq(containers.id, id))
        .limit(1);
      if (!container) throw new ApiError(404, "CONTAINER_NOT_FOUND", "Container was not found");
      if (container.status !== "DELIVERED") {
        throw new ApiError(409, "INVALID_CONTAINER_TRANSITION", "Only a delivered container can be unloaded");
      }
      if (container.delivered && input.dateUnloaded < container.delivered) {
        throw new ApiError(400, "INVALID_UNLOAD_DATE", "Unload date cannot be before delivery date");
      }

      const declaredItems = await tx
        .select()
        .from(containerItems)
        .where(eq(containerItems.containerId, id))
        .orderBy(asc(containerItems.productCategoryId));
      const byLine = new Map(declaredItems.map((item) => [item.id, item]));
      const declaredProductIds = new Set(declaredItems.map((item) => item.productCategoryId));
      const issueProductIds = undeclaredIssues.map((issue) => issue.product_category_id);
      if (issueProductIds.length) {
        const validProducts = await tx
          .select({ id: productCategories.id })
          .from(productCategories)
          .where(and(
            inArray(productCategories.id, issueProductIds),
            eq(productCategories.isActive, true),
          ));
        if (validProducts.length !== issueProductIds.length) {
          throw new ApiError(400, "UNKNOWN_PRODUCT", "One or more discrepancy products do not exist or are inactive");
        }
      }

      await tx
        .update(containerItems)
        .set({ actualQtySacks: sql`${containerItems.qtySacks}` })
        .where(eq(containerItems.containerId, id));

      for (const issue of input.discrepancies) {
        if (issue.reason === "UNDECLARED") {
          if (declaredProductIds.has(issue.product_category_id)) throw new ApiError(400, "PRODUCT_ALREADY_DECLARED", "An undeclared issue must reference a product not already on the container");
          if (issue.actual_qty === undefined) throw new ApiError(400, "ACTUAL_QTY_REQUIRED", "Undeclared quantity is required");
          const [createdItem] = await tx
            .insert(containerItems)
            .values({
              containerId: id,
              productCategoryId: issue.product_category_id,
              qtySacks: 0,
              actualQtySacks: issue.actual_qty,
            })
            .returning({ id: containerItems.id });
          if (!createdItem) throw new ApiError(500, "CREATE_FAILED", "Undeclared item was not created");
          await tx.insert(containerDiscrepancies).values({
            containerId: id,
            containerItemId: createdItem.id,
            productCategoryId: issue.product_category_id,
            declaredQty: 0,
            actualQty: issue.actual_qty,
            reason: issue.reason,
            note: issue.note,
            createdBy: request.currentUser!.id,
          });
          continue;
        }

        const existing = byLine.get(issue.container_item_id!);
        if (!existing) throw new ApiError(400, "LINE_NOT_ON_CONTAINER", "The discrepancy line is not on this container");
        if (issue.reason === "OTHER") {
          if (!issue.note?.trim()) throw new ApiError(400, "NOTE_REQUIRED", "Other discrepancies require a note");
        } else {
          if (issue.actual_qty === undefined) throw new ApiError(400, "ACTUAL_QTY_REQUIRED", "Actual quantity is required");
          if (issue.reason === "SHORT" && issue.actual_qty >= existing.qtySacks) {
            throw new ApiError(400, "INVALID_SHORT_QTY", "A short count must be below the declared quantity");
          }
          if (issue.reason === "OVER" && issue.actual_qty <= existing.qtySacks) {
            throw new ApiError(400, "INVALID_OVER_QTY", "An over count must be above the declared quantity");
          }
          await tx
            .update(containerItems)
            .set({ actualQtySacks: issue.actual_qty })
            .where(eq(containerItems.id, existing.id));
        }

        await tx.insert(containerDiscrepancies).values({
          containerId: id,
          containerItemId: existing.id,
          productCategoryId: existing.productCategoryId,
          declaredQty: existing.qtySacks,
          actualQty: issue.actual_qty,
          reason: issue.reason,
          note: issue.note,
          createdBy: request.currentUser!.id,
        });
      }

      const received = await tx
        .select({
          productCategoryId: containerItems.productCategoryId,
          quantity: containerItems.actualQtySacks,
        })
        .from(containerItems)
        .where(eq(containerItems.containerId, id))
        .orderBy(asc(containerItems.productCategoryId));

      const batchId = randomUUID();
      for (const item of received) {
        if (!item.quantity) continue;
        const [balance] = await tx
          .insert(stockBalances)
          .values({ productCategoryId: item.productCategoryId, remainingQty: item.quantity })
          .onConflictDoUpdate({
            target: stockBalances.productCategoryId,
            set: {
              remainingQty: sql`${stockBalances.remainingQty} + ${item.quantity}`,
              updatedAt: new Date(),
            },
          })
          .returning({ remainingQty: stockBalances.remainingQty });
        if (!balance) throw new ApiError(500, "STOCK_UPDATE_FAILED", "Stock balance was not updated");
        await tx.insert(stockMovements).values({
          batchId,
          productCategoryId: item.productCategoryId,
          movementType: "INBOUND_UNLOAD",
          quantityDelta: item.quantity,
          balanceAfter: balance.remainingQty,
          containerId: id,
          occurredAt: new Date(`${input.dateUnloaded}T12:00:00Z`),
          createdBy: request.currentUser!.id,
        });
      }

      await tx
        .update(containers)
        .set({
          status: "UNLOADED",
          dateUnloaded: input.dateUnloaded,
          itemsMatch: input.discrepancies.length === 0,
          updatedAt: new Date(),
        })
        .where(eq(containers.id, id));
    });

    return { id, status: "UNLOADED" as const };
  });
}
