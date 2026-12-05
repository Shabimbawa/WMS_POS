import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  unique,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const profileRole = pgEnum("profile_role", [
  "warehouse_admin",
  "pos_admin",
]);

export const containerStatus = pgEnum("container_status", [
  "DOCUMENTED",
  "ARRIVED_AT_PORT",
  "DELIVERED",
  "UNLOADED",
  "CANCELLED",
]);

export const discrepancyReason = pgEnum("discrepancy_reason", [
  "SHORT",
  "OVER",
  "DAMAGED",
  "UNDECLARED",
  "OTHER",
]);

export const paymentStatus = pgEnum("payment_status", [
  "paid",
  "unpaid",
  "partial",
]);

export const supplierKind = pgEnum("supplier_kind", [
  "INTERNATIONAL",
  "LOCAL",
  "NATIONAL",
]);

export const stockMovementType = pgEnum("stock_movement_type", [
  "OPENING_BALANCE",
  "INBOUND_UNLOAD",
  "OUTBOUND_ORDER",
  "ORDER_REVERSAL",
  "MANUAL_ADJUSTMENT",
  // Local suppliers arrive unannounced by truck: counted once, logged once.
  "INBOUND_LOCAL",
  "LOCAL_REVERSAL",
  // Takes back unloaded stock when its container is deleted or recounted.
  "SHIPMENT_REVERSAL",
]);

const auditTimestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const appUsers = pgTable(
  "app_user",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    ...auditTimestamps,
  },
  (table) => [uniqueIndex("app_user_email_lower_uq").on(sql`lower(${table.email})`)],
);

export const profiles = pgTable("profile", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => appUsers.id, { onDelete: "cascade" }),
  role: profileRole("role").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  "session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUsers.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("session_token_hash_uq").on(table.tokenHash),
    index("session_user_id_idx").on(table.userId),
    index("session_expires_at_idx").on(table.expiresAt),
  ],
);

export const suppliers = pgTable(
  "supplier",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    code: text("code"),
    /** Where the supplier ships from, e.g. "China, Beijing". */
    origin: text("origin"),
    /** Which inbound route this supplier uses: containers by sea, or truck. */
    kind: supplierKind("kind").notNull().default("INTERNATIONAL"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Lets shipment and local_delivery reference (id, kind) so the database
    // itself refuses a packing list from a local supplier, and refuses to
    // change a supplier's kind while rows on the other route depend on it.
    unique("supplier_id_kind_uq").on(table.id, table.kind),
    uniqueIndex("supplier_name_lower_uq").on(sql`lower(${table.name})`),
    uniqueIndex("supplier_code_lower_uq")
      .on(sql`lower(${table.code})`)
      .where(sql`${table.code} is not null`),
  ],
);

/**
 * Ocean carriers that move containers port to port. Plain reference records
 * (like suppliers and cashiers), not logins. Deactivated rather than deleted
 * so past containers keep their shipping line.
 */
export const shippingCompanies = pgTable(
  "shipping_company",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    code: text("code"),
    /** Calendar days allowed at port after arrival. */
    gracePeriodDays: integer("grace_period_days"),
    isActive: boolean("is_active").notNull().default(true),
    ...auditTimestamps,
  },
  (table) => [
    uniqueIndex("shipping_company_name_lower_uq").on(sql`lower(${table.name})`),
    uniqueIndex("shipping_company_code_lower_uq")
      .on(sql`lower(${table.code})`)
      .where(sql`${table.code} is not null`),
    check(
      "shipping_company_grace_period_positive_ck",
      sql`${table.gracePeriodDays} is null or ${table.gracePeriodDays} > 0`,
    ),
  ],
);

/**
 * Container-owner prefixes used to identify a shipping company while a
 * container number is entered. A company may own several prefixes, but a
 * prefix can belong to only one company.
 */
export const shippingCompanyCodes = pgTable(
  "shipping_company_code",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shippingCompanyId: uuid("shipping_company_id")
      .notNull()
      .references(() => shippingCompanies.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("shipping_company_code_company_idx").on(table.shippingCompanyId),
    uniqueIndex("shipping_company_alias_code_lower_uq").on(sql`lower(${table.code})`),
    check("shipping_company_code_nonempty_ck", sql`length(trim(${table.code})) > 0`),
  ],
);

export const productCategories = pgTable(
  "product_category",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    brand: text("brand").notNull(),
    variety: text("variety"),
    // Optional; once set it is fixed (see PATCH /products/:id).
    sizeKg: numeric("size_kg", { precision: 10, scale: 3, mode: "number" }),
    code: text("code"),
    isActive: boolean("is_active").notNull().default(true),
    isAvailable: boolean("is_available").notNull().default(false),
    sellingPrice: numeric("selling_price", { precision: 14, scale: 2, mode: "number" }),
    ...auditTimestamps,
  },
  (table) => [
    check("product_category_size_positive", sql`${table.sizeKg} > 0`),
    check(
      "product_category_selling_price_nonnegative",
      sql`${table.sellingPrice} is null or ${table.sellingPrice} >= 0`,
    ),
    uniqueIndex("product_category_identity_uq").on(
      sql`lower(${table.brand})`,
      sql`lower(coalesce(${table.variety}, ''))`,
      // Sizes are > 0, so 0 means "no size": one sizeless product per brand + variety.
      sql`coalesce(${table.sizeKg}, 0)`,
    ),
  ],
);

export const shipments = pgTable(
  "shipment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, { onDelete: "restrict" }),
    /** Always INTERNATIONAL; the composite FK ties it to the supplier's kind. */
    supplierKind: supplierKind("supplier_kind").notNull().default("INTERNATIONAL"),
    dateListReceived: date("date_list_received", { mode: "string" }).notNull(),
    reference: text("reference"),
    /** Soft archive: completed shipments stay reportable but leave the active notebook. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedBy: uuid("archived_by").references(() => appUsers.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => appUsers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("shipment_supplier_id_idx").on(table.supplierId),
    index("shipment_date_list_received_idx").on(table.dateListReceived),
    /**
     * A packing list can be from an international or national supplier; local
     * suppliers go through the local_delivery flow instead.
     */
    check(
      "shipment_supplier_international_ck",
      sql`${table.supplierKind} in ('INTERNATIONAL', 'NATIONAL')`,
    ),
    foreignKey({
      name: "shipment_supplier_kind_fk",
      columns: [table.supplierId, table.supplierKind],
      foreignColumns: [suppliers.id, suppliers.kind],
    }),
  ],
);

export const containers = pgTable(
  "container",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shipmentId: uuid("shipment_id")
      .notNull()
      .references(() => shipments.id, { onDelete: "cascade" }),
    containerNo: text("container_no"),
    /**
     * How the container is hauled to the warehouse. Managed independently of
     * lifecycle status: true means our own truck, false means a third-party
     * hauler named in `hauler`, and null means not assigned yet.
     */
    isCompanyTruck: boolean("is_company_truck"),
    hauler: text("hauler"),
    /** Which ocean carrier ships this container port to port. */
    shippingCompanyId: uuid("shipping_company_id").references(
      () => shippingCompanies.id,
      { onDelete: "restrict" },
    ),
    dateArrivedAtPort: date("date_arrived_at_port", { mode: "string" }),
    /** Last free-storage day at the port, recorded when the container arrives. */
    pullOutBefore: date("pull_out_before", { mode: "string" }),
    dateDelivered: date("date_delivered", { mode: "string" }),
    dateUnloaded: date("date_unloaded", { mode: "string" }),
    status: containerStatus("status").notNull().default("DOCUMENTED"),
    /** Set when this container is included in an exported statement of account. */
    soaPaidAt: timestamp("soa_paid_at", { withTimezone: true }),
    soaPaidBy: uuid("soa_paid_by").references(() => appUsers.id, { onDelete: "set null" }),
    notes: text("notes"),
    cancellationReason: text("cancellation_reason"),
    itemsMatch: boolean("items_match"),
    ...auditTimestamps,
  },
  (table) => [
    index("container_shipment_id_idx").on(table.shipmentId),
    index("container_number_lower_idx")
      .on(sql`lower(${table.containerNo})`)
      .where(sql`${table.containerNo} is not null`),
    index("container_soa_paid_at_idx")
      .on(table.soaPaidAt)
      .where(sql`${table.soaPaidAt} is not null`),
    check(
      "container_lifecycle_dates_ck",
      sql`
        (${table.status} = 'DOCUMENTED' and ${table.dateDelivered} is null and ${table.dateUnloaded} is null)
        or (${table.status} = 'ARRIVED_AT_PORT' and ${table.dateArrivedAtPort} is not null and ${table.dateDelivered} is null and ${table.dateUnloaded} is null)
        or (${table.status} = 'DELIVERED' and ${table.dateDelivered} is not null and ${table.dateUnloaded} is null)
        or (${table.status} = 'UNLOADED' and ${table.dateDelivered} is not null and ${table.dateUnloaded} is not null)
        or (${table.status} = 'CANCELLED' and ${table.dateUnloaded} is null)
      `,
    ),
    check(
      "container_date_order_ck",
      sql`${table.dateUnloaded} is null or ${table.dateDelivered} is null or ${table.dateUnloaded} >= ${table.dateDelivered}`,
    ),
  ],
);

export const containerItems = pgTable(
  "container_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    containerId: uuid("container_id")
      .notNull()
      .references(() => containers.id, { onDelete: "cascade" }),
    productCategoryId: uuid("product_category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    qtySacks: integer("qty_sacks").notNull(),
    actualQtySacks: integer("actual_qty_sacks"),
    pricePerSack: numeric("price_per_sack", { precision: 14, scale: 2, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // A product may appear on several lines of one container (e.g. two prices).
    index("container_item_container_idx").on(table.containerId),
    check("container_item_qty_nonnegative", sql`${table.qtySacks} >= 0`),
    check(
      "container_item_actual_qty_nonnegative",
      sql`${table.actualQtySacks} is null or ${table.actualQtySacks} >= 0`,
    ),
    check(
      "container_item_price_nonnegative",
      sql`${table.pricePerSack} is null or ${table.pricePerSack} >= 0`,
    ),
  ],
);

export const containerDiscrepancies = pgTable(
  "container_discrepancy",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    containerId: uuid("container_id")
      .notNull()
      .references(() => containers.id, { onDelete: "cascade" }),
    containerItemId: uuid("container_item_id").references(() => containerItems.id, {
      onDelete: "restrict",
    }),
    productCategoryId: uuid("product_category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    declaredQty: integer("declared_qty"),
    actualQty: integer("actual_qty"),
    reason: discrepancyReason("reason").notNull(),
    note: text("note"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => appUsers.id, { onDelete: "set null" }),
    resolutionNote: text("resolution_note"),
    createdBy: uuid("created_by").references(() => appUsers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("container_discrepancy_container_idx").on(table.containerId),
    check(
      "container_discrepancy_quantities_nonnegative",
      sql`(${table.declaredQty} is null or ${table.declaredQty} >= 0) and (${table.actualQty} is null or ${table.actualQty} >= 0)`,
    ),
    check(
      "container_discrepancy_shape_ck",
      sql`
        (${table.reason} in ('SHORT', 'OVER', 'DAMAGED', 'UNDECLARED') and ${table.actualQty} is not null)
        or (${table.reason} = 'OTHER' and length(trim(coalesce(${table.note}, ''))) > 0)
      `,
    ),
  ],
);

/**
 * People an order slip is assigned to. Plain records, not logins: a
 * pos_admin picks one per slip. Deactivated rather than deleted, so old
 * slips keep their cashier.
 */
export const cashiers = pgTable(
  "cashier",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    ...auditTimestamps,
  },
  (table) => [
    uniqueIndex("cashier_name_lower_uq").on(sql`lower(${table.name})`),
    check("cashier_name_nonempty", sql`length(trim(${table.name})) > 0`),
  ],
);

export const orderSlips = pgTable(
  "order_slip",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * Restarts at 1 each day, per `date` (Philippine time — the date is
     * a calendar day, not a timestamp). Assigned by the API under an
     * advisory lock; unique together with `date`, not on its own.
     */
    slipNumber: integer("slip_number").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    cashierId: uuid("cashier_id")
      .notNull()
      .references(() => cashiers.id, { onDelete: "restrict" }),
    // Optional, like address: a walk-in slip may have no customer name.
    orderBy: text("order_by").notNull().default(""),
    address: text("address").notNull().default(""),
    status: paymentStatus("status").notNull(),
    paymentDueDate: date("payment_due_date", { mode: "string" }).notNull(),
    totalAmount: numeric("total_amount", { precision: 16, scale: 2, mode: "number" }).notNull(),
    /**
     * Money received so far. Equals total_amount when paid, 0 when unpaid,
     * and anything in between when partial; the balance owed is the
     * difference, so it is computed rather than stored.
     */
    amountPaid: numeric("amount_paid", { precision: 16, scale: 2, mode: "number" }).notNull().default(0),
    revision: integer("revision").notNull().default(1),
    /**
     * Set when the slip is moved to Trash. Its stock is reversed at that
     * moment, so a trashed slip no longer counts as a sale anywhere.
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => appUsers.id, { onDelete: "set null" }),
    /**
     * Set when the Trash is emptied (by hand, or 30 days after deletedAt).
     * The row stays so its stock movements keep their source; it is just
     * never shown again and can't be restored.
     */
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => appUsers.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => appUsers.id, { onDelete: "set null" }),
    ...auditTimestamps,
  },
  (table) => [
    uniqueIndex("order_slip_date_number_uq").on(table.date, table.slipNumber),
    index("order_slip_cashier_date_idx").on(table.cashierId, table.date),
    index("order_slip_trash_idx")
      .on(table.deletedAt)
      .where(sql`${table.deletedAt} is not null and ${table.purgedAt} is null`),
    check(
      "order_slip_purged_after_deleted_ck",
      sql`${table.purgedAt} is null or ${table.deletedAt} is not null`,
    ),
    check("order_slip_number_positive", sql`${table.slipNumber} > 0`),
    check("order_slip_total_nonnegative", sql`${table.totalAmount} >= 0`),
    check(
      "order_slip_amount_paid_ck",
      sql`${table.amountPaid} >= 0 and ${table.amountPaid} <= ${table.totalAmount}
        and (${table.status} <> 'paid' or ${table.amountPaid} = ${table.totalAmount})
        and (${table.status} <> 'unpaid' or ${table.amountPaid} = 0)`,
    ),
    check("order_slip_due_date_ck", sql`${table.paymentDueDate} >= ${table.date}`),
  ],
);

export const orderSlipItems = pgTable(
  "order_slip_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderSlipId: uuid("order_slip_id")
      .notNull()
      .references(() => orderSlips.id, { onDelete: "cascade" }),
    productCategoryId: uuid("product_category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    unitPrice: numeric("unit_price", { precision: 14, scale: 2, mode: "number" }).notNull(),
    lineTotal: numeric("line_total", { precision: 16, scale: 2, mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("order_slip_item_product_uq").on(
      table.orderSlipId,
      table.productCategoryId,
    ),
    check("order_slip_item_quantity_positive", sql`${table.quantity} > 0`),
    check("order_slip_item_unit_price_nonnegative", sql`${table.unitPrice} >= 0`),
    check(
      "order_slip_item_line_total_ck",
      sql`${table.lineTotal} = ${table.quantity} * ${table.unitPrice}`,
    ),
  ],
);

/**
 * A local supplier's truck delivery. No packing list, no port, no declared
 * versus counted step — it is counted as it comes off the truck and logged
 * once, so date_received is the only date and there is no status lifecycle.
 * A wrong count is corrected by voiding, which reverses its stock.
 */
export const localDeliveries = pgTable(
  "local_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, { onDelete: "restrict" }),
    /** Always LOCAL; the composite FK ties it to the supplier's kind. */
    supplierKind: supplierKind("supplier_kind").notNull().default("LOCAL"),
    dateReceived: date("date_received", { mode: "string" }).notNull(),
    reference: text("reference"),
    notes: text("notes"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => appUsers.id, { onDelete: "set null" }),
    voidReason: text("void_reason"),
    createdBy: uuid("created_by").references(() => appUsers.id, { onDelete: "set null" }),
    ...auditTimestamps,
  },
  (table) => [
    index("local_delivery_supplier_id_idx").on(table.supplierId),
    index("local_delivery_date_received_idx").on(table.dateReceived),
    check(
      "local_delivery_supplier_local_ck",
      sql`${table.supplierKind} = 'LOCAL'`,
    ),
    foreignKey({
      name: "local_delivery_supplier_kind_fk",
      columns: [table.supplierId, table.supplierKind],
      foreignColumns: [suppliers.id, suppliers.kind],
    }),
    check(
      "local_delivery_void_reason_ck",
      sql`${table.voidedAt} is null or length(trim(coalesce(${table.voidReason}, ''))) > 0`,
    ),
  ],
);

/** Mirrors container_item, minus actual_qty_sacks: here the two are the same. */
export const localDeliveryItems = pgTable(
  "local_delivery_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    localDeliveryId: uuid("local_delivery_id")
      .notNull()
      .references(() => localDeliveries.id, { onDelete: "cascade" }),
    productCategoryId: uuid("product_category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    qtySacks: integer("qty_sacks").notNull(),
    pricePerSack: numeric("price_per_sack", { precision: 14, scale: 2, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("local_delivery_item_product_uq").on(
      table.localDeliveryId,
      table.productCategoryId,
    ),
    check("local_delivery_item_qty_positive", sql`${table.qtySacks} > 0`),
    check(
      "local_delivery_item_price_nonnegative",
      sql`${table.pricePerSack} is null or ${table.pricePerSack} >= 0`,
    ),
  ],
);

export const stockBalances = pgTable("stock_balance", {
  productCategoryId: uuid("product_category_id")
    .primaryKey()
    .references(() => productCategories.id, { onDelete: "restrict" }),
  remainingQty: integer("remaining_qty").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const stockMovements = pgTable(
  "stock_movement",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    batchId: uuid("batch_id").notNull(),
    productCategoryId: uuid("product_category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    movementType: stockMovementType("movement_type").notNull(),
    quantityDelta: integer("quantity_delta").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    containerId: uuid("container_id").references(() => containers.id, { onDelete: "restrict" }),
    orderSlipId: uuid("order_slip_id").references(() => orderSlips.id, { onDelete: "restrict" }),
    orderRevision: integer("order_revision"),
    localDeliveryId: uuid("local_delivery_id").references(() => localDeliveries.id, {
      onDelete: "restrict",
    }),
    note: text("note"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid("created_by").references(() => appUsers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("stock_movement_product_occurred_idx").on(
      table.productCategoryId,
      table.occurredAt,
    ),
    index("stock_movement_batch_idx").on(table.batchId),
    index("stock_movement_container_idx").on(table.containerId),
    index("stock_movement_order_slip_idx").on(table.orderSlipId),
    index("stock_movement_local_delivery_idx").on(table.localDeliveryId),
    check("stock_movement_delta_nonzero", sql`${table.quantityDelta} <> 0`),
    // Container movements keep their container until its shipment is hard
    // deleted; then container_id is cleared and the note names the container.
    check(
      "stock_movement_source_ck",
      sql`
        (${table.movementType} in ('INBOUND_UNLOAD', 'SHIPMENT_REVERSAL') and ${table.orderSlipId} is null and ${table.localDeliveryId} is null)
        or (${table.movementType} in ('OUTBOUND_ORDER', 'ORDER_REVERSAL') and ${table.orderSlipId} is not null and ${table.containerId} is null and ${table.localDeliveryId} is null and ${table.orderRevision} is not null)
        or (${table.movementType} in ('INBOUND_LOCAL', 'LOCAL_REVERSAL') and ${table.localDeliveryId} is not null and ${table.containerId} is null and ${table.orderSlipId} is null)
        or (${table.movementType} in ('OPENING_BALANCE', 'MANUAL_ADJUSTMENT') and ${table.containerId} is null and ${table.orderSlipId} is null and ${table.localDeliveryId} is null)
      `,
    ),
  ],
);

/** Append-only history of every state-changing API request. */
export const auditLogs = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorUserId: uuid("actor_user_id").references(() => appUsers.id, { onDelete: "set null" }),
    actorEmail: text("actor_email"),
    actorRole: profileRole("actor_role"),
    action: text("action").notNull(),
    module: text("module").notNull(),
    method: varchar("method", { length: 10 }).notNull(),
    route: text("route").notNull(),
    recordId: text("record_id"),
    details: jsonb("details"),
    statusCode: integer("status_code").notNull(),
    success: boolean("success").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_log_occurred_at_idx").on(table.occurredAt),
    index("audit_log_actor_user_idx").on(table.actorUserId),
    index("audit_log_module_idx").on(table.module),
    index("audit_log_action_idx").on(table.action),
  ],
);

export const schema = {
  appUsers,
  profiles,
  sessions,
  suppliers,
  shippingCompanies,
  shippingCompanyCodes,
  productCategories,
  shipments,
  containers,
  containerItems,
  containerDiscrepancies,
  cashiers,
  orderSlips,
  orderSlipItems,
  localDeliveries,
  localDeliveryItems,
  stockBalances,
  stockMovements,
  auditLogs,
};
