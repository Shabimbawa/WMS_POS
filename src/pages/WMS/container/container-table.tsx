import { useMemo, useState, type Key } from "react";
import { Button, Card, Flex, Tag, Tooltip, Typography } from "antd";
import { CheckOutlined, ShrinkOutlined } from "@ant-design/icons";
import type { ColumnDef } from "@tanstack/react-table";

import { DataTable } from "../../../common/items/table/table";
import { LabelValue, OverflowList } from "../../../common/items/overflow-list/overflow-list";
import type { ContainerListRow, ContainerStatus, ShipmentRow } from "../../../queries/types";
import {
  STATUS_COLOR,
  STATUS_LABEL,
  fmtInt,
  fmtProduct,
  fmtProductName,
} from "../type-format/format";
import { fmtTableDate } from "../../../common/utils/util";
import { ContainerActions } from "./container-actions";
import { useSkipsPort } from "./use-skips-port";
import { ContainerBulkActions } from "./container-bulk-actions";
import { ShipmentActions } from "./shipment-actions";
import { useLanguage, type Translate } from "../../../common/context/language-context";

/** Statuses whose steps can be applied to many containers at once. */
const BULK_STATUSES: ContainerStatus[] = ["DOCUMENTED", "ARRIVED_AT_PORT", "DELIVERED"];

type ContainerItem = ShipmentContainer["container_item"][number];

/**
 * One product on a container: brand name and sack count in large type, the
 * shorthand code small. `compact` keeps table rows short.
 */
function LoadLine({ item, compact = false }: { item: ContainerItem; compact?: boolean }) {
  const { t } = useLanguage();
  return <div className={compact ? "shipment-product-line shipment-product-line-compact" : "shipment-product-item"}>
    <span className="shipment-product-label">
      {item.product_category.code && <small className="shipment-product-code">{item.product_category.code}</small>}
      <span className="shipment-product-name">{fmtProductName(item.product_category)}</span>
    </span>
    <strong className="shipment-product-sacks">{fmtInt(item.actual_qty_sacks ?? item.qty_sacks)} <small>{t("sacks")}</small></strong>
  </div>;
}

/** Rows here are packing lists, with containers nested underneath. */
export const containerColumns = (t: Translate): ColumnDef<ShipmentRow, any>[] => [
  {
    id: "date_list_received",
    header: "List received",
    accessorFn: (r) => r.date_list_received,
    size: 140,
    meta: { fixed: "left" },
    cell: (c) => fmtTableDate(c.getValue<string>()),
  },
  {
    id: "supplier",
    header: "Supplier",
    accessorFn: (r) => r.supplier.name,
    size: 130,
  },

  {
    id: "container_count",
    header: "Container count",
    accessorFn: (r) => r.container.length,
    size: 90,
    cell: (c) => fmtInt(c.getValue<number>()),
  },
  {
    id: "containers",
    header: "Container nos.",
    accessorFn: (r) => r.container.length,
    size: 320,
    cell: (c) => {
      const list = c.row.original.container;
      if (!list.length) return <span style={{ opacity: 0.45 }}>—</span>;
      return (
        <OverflowList
          items={list}
          max={4}
          layout="inline"
          getKey={(ct) => ct.id}
          title={`${list.length} ${t("containers")}`}
          renderItem={(ct) => (
            <Tag
              color={STATUS_COLOR[ct.status]}
              style={{ margin: 0, fontFamily: "var(--mono)" }}
            >
              {ct.container_no ?? t("No box")}
            </Tag>
          )}
        />
      );
    },
  },
  {
    id: "brands",
    header: "Brands",
    accessorFn: (r) => r.container.length,
    size: 200,
    cell: (c) => {
      const brands = new Set<string>();
      c.row.original.container.forEach((ct) =>
        ct.container_item.forEach((i) =>
          brands.add(fmtProduct(i.product_category)),
        ),
      );
      if (!brands.size) return <span style={{ opacity: 0.45 }}>—</span>;
      return (
        <OverflowList
          items={[...brands]}
          max={2}
          getKey={(b) => b}
          title={`${brands.size} ${t("brands")}`}
          renderItem={(b) => b}
        />
      );
    },
  },
  {
    id: "total_sacks",
    header: "Sacks",
    accessorFn: (r) =>
      r.container.reduce(
        (n, ct) => n + ct.container_item.reduce((m, i) => m + i.qty_sacks, 0),
        0,
      ),
    size: 110,
    cell: (c) => fmtInt(c.getValue<number>()),
  },
  {
    id: "progress",
    header: "Unloaded",
    accessorFn: (r) => r.container.filter((c) => c.date_unloaded).length,
    size: 120,
    cell: (c) => {
      const list = c.row.original.container;
      const done = list.filter((ct) => ct.date_unloaded).length;
      return `${done} / ${list.length}`;
    },
  },
  {
    id: "print",
    header: "",
    accessorFn: (r) => r.id,
    size: 96,
    meta: { fixed: "right" },
    cell: (c) => <ShipmentActions shipment={c.row.original} />,
  },
];

type ShipmentContainer = ShipmentRow["container"][number];

const dash = <span style={{ opacity: 0.45 }}>—</span>;

/** One row per container inside a packing list, shown when it's expanded. */
export const shipmentContainerColumns = (t: Translate): ColumnDef<ShipmentContainer, any>[] => [
  {
    id: "container_no",
    header: "Container no.",
    accessorFn: (r) => r.container_no,
    size: 150,
    cell: (c) => (
      <span style={{ fontFamily: "var(--mono)" }}>
        {c.getValue<string | null>() ?? t("No box")}
      </span>
    ),
  },
  {
    id: "shipping_company",
    header: "Shipping line",
    accessorFn: (r) => r.shipping_company?.name ?? null,
    size: 160,
    cell: (c) => {
      const sc = c.row.original.shipping_company;
      if (!sc) return dash;
      return sc.code ? `${sc.name} (${sc.code})` : sc.name;
    },
  },
  {
    id: "status",
    header: "Status",
    accessorFn: (r) => r.status,
    size: 110,
    cell: (c) => (
      <Tag color={STATUS_COLOR[c.getValue<string>()]} style={{ margin: 0 }}>
        {t(STATUS_LABEL[c.getValue<ContainerStatus>()])}
      </Tag>
    ),
  },
  {
    id: "hauling",
    header: "Hauling",
    accessorFn: (r) => r.is_company_truck,
    size: 160,
    cell: (c) => {
      const container = c.row.original;
      if (container.is_company_truck === null) return t("Not assigned");
      if (container.is_company_truck) return t("Own truck");
      return container.hauler ?? t("Third-party hauler");
    },
  },
  {
    id: "items",
    header: "Brands",
    accessorFn: (r) => r.container_item.length,
    size: 300,
    // Sacks per brand. The declared figure, plus the counted one after unload
    // when the two disagree — the Sacks column holds the container total.
    cell: (c) => {
      const items = c.row.original.container_item;
      if (!items.length) return dash;
      return (
        <OverflowList
          items={items}
          max={3}
          getKey={(i) => i.id}
          title={`${items.length} ${t("brands")}`}
          renderItem={(i) => {
            const counted =
              i.actual_qty_sacks !== null && i.actual_qty_sacks !== i.qty_sacks
                ? i.actual_qty_sacks
                : null;
            return (
              <LabelValue
                label={fmtProduct(i.product_category)}
                value={
                  <>
                    {fmtInt(i.qty_sacks)}
                    {counted !== null && (
                      <span
                        style={{
                          color:
                            counted < i.qty_sacks
                              ? "var(--ant-color-error, #ff4d4f)"
                              : "var(--ant-color-success, #52c41a)",
                        }}
                      >
                        {" → "}
                        {fmtInt(counted)}
                      </span>
                    )}
                  </>
                }
              />
            );
          }}
        />
      );
    },
  },
  {
    id: "sacks",
    header: "Sacks",
    accessorFn: (r) => r.container_item.reduce((n, i) => n + i.qty_sacks, 0),
    size: 90,
    cell: (c) => fmtInt(c.getValue<number>()),
  },
  {
    id: "date_arrived_at_port",
    header: "At port",
    // Skippable: containers are often only noticed once already delivered.
    accessorFn: (r) => r.date_arrived_at_port,
    size: 130,
    cell: (c) => {
      const v = c.getValue<string | null>();
      return v ? fmtTableDate(v) : dash;
    },
  },
  {
    id: "date_delivered",
    header: "Delivered",
    accessorFn: (r) => r.date_delivered,
    size: 130,
    cell: (c) => {
      const v = c.getValue<string | null>();
      return v ? fmtTableDate(v) : dash;
    },
  },
  {
    id: "date_unloaded",
    header: "Unloaded",
    accessorFn: (r) => r.date_unloaded,
    size: 130,
    cell: (c) => {
      const v = c.getValue<string | null>();
      return v ? fmtTableDate(v) : dash;
    },
  },
  {
    id: "actions",
    header: "",
    accessorFn: (r) => r.id,
    size: 230,
    meta: { fixed: "right" },
    cell: (c) => <ContainerActions container={c.row.original} />,
  },
];

const shipmentOverviewColumns = (t: Translate): ColumnDef<ShipmentRow, any>[] => [
  {
    id: "received",
    header: "List received",
    accessorFn: (row) => row.date_list_received,
    size: 185,
    meta: { fixed: "left" },
    cell: (cell) => {
      const lastUnloaded = cell.row.original.container.reduce<string | null>((latest, container) => container.date_unloaded && (!latest || container.date_unloaded > latest) ? container.date_unloaded : latest, null);
      return <div className="shipment-primary-cell">
        <Typography.Text strong>{fmtTableDate(cell.row.original.date_list_received)}</Typography.Text>
        <Typography.Text type="secondary">{lastUnloaded ? t("Last unloaded {date}", { date: fmtTableDate(lastUnloaded) }) : t("Not unloaded yet")}</Typography.Text>
      </div>;
    },
  },
  {
    id: "supplier",
    header: "Supplier",
    accessorFn: (row) => row.supplier.name,
    size: 190,
    cell: (cell) => <div className="shipment-primary-cell">
      <Typography.Text strong>{cell.row.original.supplier.name}</Typography.Text>
      {cell.row.original.supplier.code && <Typography.Text type="secondary">{cell.row.original.supplier.code}</Typography.Text>}
    </div>,
  },
  {
    id: "containers",
    header: "No. of containers",
    accessorFn: (row) => row.container.length,
    size: 170,
    cell: (cell) => {
      const containers = cell.row.original.container;
      const paid = containers.filter((container) => container.soa_paid_at).length;
      return <div className="shipment-container-count"><strong>{containers.length}</strong><span>{t(containers.length === 1 ? "container" : "containers")}</span>{paid > 0 && <span>{paid} {t("Paid")}</span>}</div>;
    },
  },
  {
    id: "status",
    header: "Container status",
    accessorFn: (row) => row.container.length,
    size: 310,
    cell: (cell) => {
      const containers = cell.row.original.container;
      const counts = containers.reduce<Partial<Record<ContainerStatus, number>>>((result, container) => {
        result[container.status] = (result[container.status] ?? 0) + 1;
        return result;
      }, {});
      return <Flex gap={6} wrap>{Object.entries(counts).map(([status, count]) => <Tag key={status} color={STATUS_COLOR[status]} style={{ margin: 0 }}>{count} {t(STATUS_LABEL[status as ContainerStatus])}</Tag>)}</Flex>;
    },
  },
  { id: "actions", header: "", accessorFn: (row) => row.id, size: 210, meta: { fixed: "right" }, cell: (cell) => <ShipmentActions shipment={cell.row.original} /> },
];

export const containerOverviewColumns = <T extends ShipmentContainer>(
  t: Translate,
  inlineActions = false,
  skipsPort = false,
): ColumnDef<T, any>[] => [
  {
    id: "container",
    header: "Container / shipping line",
    accessorFn: (row) => row.container_no,
    size: 230,
    cell: (cell) => { const row = cell.row.original; return <div className="shipment-primary-cell"><Flex gap={6} align="center" wrap><Typography.Text strong code>{row.container_no || t("No box")}</Typography.Text>{row.soa_paid_at && <Tooltip title={`${t("Paid")} ${fmtTableDate(row.soa_paid_at)}`}><Tag color="success" style={{ margin: 0 }}>{t("Paid")}</Tag></Tooltip>}</Flex><Typography.Text type="secondary">{row.shipping_company?.name ?? t("No shipping line")}</Typography.Text>{row.notes && <Typography.Text type="secondary" ellipsis={{ tooltip: row.notes }} style={{ maxWidth: 210, fontSize: 12 }}>{row.notes}</Typography.Text>}</div>; },
  },
  {
    id: "status",
    header: "Status / hauling",
    accessorFn: (row) => row.status,
    size: 190,
    cell: (cell) => { const row = cell.row.original; const hauling = row.is_company_truck === null ? t("Hauling not assigned") : row.is_company_truck ? t("Own truck") : row.hauler || t("Third-party hauler"); return <div className="shipment-primary-cell"><div><Tag color={STATUS_COLOR[row.status]} style={{ margin: 0 }}>{t(STATUS_LABEL[row.status])}</Tag></div><Typography.Text type="secondary">{hauling}</Typography.Text></div>; },
  },
  {
    id: "load",
    header: "Declared load",
    accessorFn: (row) => row.container_item.length,
    size: 330,
    cell: (cell) => { const items = cell.row.original.container_item; return items.length ? <OverflowList items={items} max={3} getKey={(item) => item.id} title={`${items.length} ${t("products")}`} renderItem={(item) => <LoadLine item={item} compact />} /> : dash; },
  },
  {
    id: "timeline",
    header: "Timeline",
    accessorFn: (row) => row.date_arrived_at_port,
    size: 310,
    cell: (cell) => { const row = cell.row.original; return <div className="shipment-timeline">{!skipsPort && <span><small>{t("At port")}</small>{row.date_arrived_at_port ? fmtTableDate(row.date_arrived_at_port) : "—"}</span>}<span><small>{t("Delivered")}</small>{row.date_delivered ? fmtTableDate(row.date_delivered) : "—"}</span><span><small>{t("Unloaded")}</small>{row.date_unloaded ? fmtTableDate(row.date_unloaded) : "—"}</span></div>; },
  },
  { id: "actions", header: "", accessorFn: (row) => row.id, size: inlineActions ? 420 : 230, meta: { fixed: "right" }, cell: (cell) => {
    // Status-list rows carry their shipment; shipment-nested rows don't need it.
    const row = cell.row.original as T & { shipment?: { archived_at: string | null } };
    return <ContainerActions container={row} archived={!!row.shipment?.archived_at} inline={inlineActions} />;
  } },
];

/** Which shipment a container belongs to, for the status list. */
const containerShipmentColumn = (t: Translate): ColumnDef<ContainerListRow, any> => ({
  id: "shipment",
  header: "Shipment",
  accessorFn: (row) => row.shipment.date_list_received,
  size: 200,
  cell: (cell) => {
    const { shipment } = cell.row.original;
    return <div className="shipment-primary-cell">
      <Flex gap={6} align="center" wrap>
        <Typography.Text strong>{fmtTableDate(shipment.date_list_received)}</Typography.Text>
        {shipment.archived_at && <Tag style={{ margin: 0 }}>{t("Archived")}</Tag>}
      </Flex>
      <Typography.Text type="secondary">{[shipment.supplier.name, shipment.supplier.code].filter(Boolean).join(" · ")}</Typography.Text>
    </div>;
  },
});

/**
 * Containers one row each, whatever shipment they are on: every container in
 * one status, or (without a status) the container no. search results.
 */
export function ContainerStatusTable({ data, status, total }: { data: ContainerListRow[]; status?: ContainerStatus; total: number }) {
  const { t } = useLanguage();
  const skipsPort = useSkipsPort();
  const columns = useMemo(() => {
    // A container-number search should expose the same action buttons as an
    // expanded container, instead of hiding them behind a Manage dropdown.
    const [container, ...rest] = containerOverviewColumns<ContainerListRow>(t, !status, skipsPort);
    return [container, containerShipmentColumn(t), ...rest];
  }, [status, t, skipsPort]);
  const sacks = data.reduce((sum, container) => sum + container.container_item.reduce((quantity, item) => quantity + (item.actual_qty_sacks ?? item.qty_sacks), 0), 0);

  // Mass actions. Rows start ticked, except on Delivered: unloading adds
  // stock, so each container is ticked once it's been checked. Only rows
  // changed from that default are remembered, so rows that arrive later
  // (another page, a refresh) start at the default too.
  // Archived shipments are read-only, so their rows can't be ticked.
  const bulk = !!status && BULK_STATUSES.includes(status);
  const tickedByDefault = status !== "DELIVERED";
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const selectable = (row: ContainerListRow) => !row.shipment.archived_at;
  const selected = data.filter((row) => selectable(row) && tickedByDefault !== changed.has(row.id));
  const onSelect = (keys: Key[]) => {
    const ticked = new Set(keys.map(String));
    setChanged((previous) => {
      const next = new Set(previous);
      data.forEach((row) => (ticked.has(row.id) === tickedByDefault ? next.delete(row.id) : next.add(row.id)));
      return next;
    });
  };

  return (
    <Card
      size="small"
      className="shipment-notebook-card"
      title={<div><Typography.Text strong>{status ? t("{status} containers", { status: t(STATUS_LABEL[status]) }) : t("Matching containers")}</Typography.Text><Typography.Text type="secondary" className="port-table-subtitle">{status ? t("Every container in this status, across shipments") : t("Containers matching the search, across shipments")}</Typography.Text></div>}
      extra={<Flex gap={20} align="center" wrap justify="end">
        {bulk && <ContainerBulkActions status={status} containers={selected} />}
        <Flex gap={20} className="shipment-table-totals"><span><strong>{fmtInt(total)}</strong> {t("containers")}</span><span><strong>{fmtInt(sacks)}</strong> {t("sacks on this page")}</span></Flex>
      </Flex>}
    >
      <DataTable
        data={data}
        columns={columns}
        tableOptions={{ getRowId: (row) => row.id }}
        {...(bulk && {
          selectedRowKeys: selected.map((row) => row.id),
          onSelectedRowKeysChange: onSelect,
          isRowSelectable: selectable,
        })}
      />
    </Card>
  );
}

function ContainerDetails({ container, index, archived, t }: { container: ShipmentContainer; index: number; archived: boolean; t: Translate }) {
  const skipsPort = useSkipsPort();
  const hauling = container.is_company_truck === null ? t("Not assigned") : container.is_company_truck ? t("Own truck") : container.hauler || t("Third-party hauler");
  const sacks = container.container_item.reduce((sum, item) => sum + (item.actual_qty_sacks ?? item.qty_sacks), 0);
  // A container delivered without being marked at port still went through
  // the port, so At port is ticked; its date just wasn't recorded.
  const passedPort = !container.date_arrived_at_port && Boolean(container.date_delivered);
  const dates = [...(skipsPort ? [] : [[t("At port"), container.date_arrived_at_port] as const]), [t("Delivered"), container.date_delivered], [t("Unloaded"), container.date_unloaded]] as const;

  return <section className="shipment-container-detail">
    <header className="shipment-container-detail-header">
      <div>
        <Flex gap={8} align="center" wrap>
          <Typography.Text type="secondary">#{index + 1}</Typography.Text>
          <Typography.Text strong><span className="shipment-container-number">{container.container_no || t("No box")}</span></Typography.Text>
          <Tag color={STATUS_COLOR[container.status]} style={{ margin: 0 }}>{t(STATUS_LABEL[container.status])}</Tag>
          {container.soa_paid_at && <Tooltip title={`${t("Paid")} ${fmtTableDate(container.soa_paid_at)}`}><Tag color="success" style={{ margin: 0 }}>{t("Paid")}</Tag></Tooltip>}
        </Flex>
      </div>
      <ContainerActions container={container} archived={archived} inline />
    </header>
    <div className="shipment-container-detail-grid">
      <div className="shipment-detail-block"><small>{t("Shipping line")}</small><strong>{container.shipping_company?.name ?? t("No shipping line")}</strong></div>
      <div className="shipment-detail-block"><small>{t("Hauling")}</small><strong>{hauling}</strong></div>
      <div className="shipment-detail-block"><small>{t("Total load")}</small><strong>{fmtInt(sacks)} {t("sacks")}</strong></div>
      {/* A ✓ per completed step; the dates are in the status-chip lists and on hover. */}
      <div className="shipment-detail-block shipment-detail-timeline">{dates.map(([label, date], index) => {
        const tip = date ? fmtTableDate(date) : !skipsPort && index === 0 && passedPort ? t("Arrived at port (date not recorded)") : null;
        return <span key={label}><small>{label}</small>{tip
          ? <Tooltip title={tip}><CheckOutlined className="shipment-timeline-check" aria-label={`${label} ${tip}`} /></Tooltip>
          : <strong>—</strong>}</span>;
      })}</div>
    </div>
    <div className="shipment-load-details">
      <Typography.Text type="secondary" className="shipment-load-label">{t("Load")}</Typography.Text>
      <div className="shipment-product-grid">{container.container_item.length ? container.container_item.map((item) => <LoadLine key={item.id} item={item} />) : dash}</div>
    </div>
    {container.notes && <div className="shipment-container-notes-text">
      <Typography.Text type="secondary">{t("Notes")}</Typography.Text>
      <span>{container.notes}</span>
    </div>}
  </section>;
}

export function ContainerTable({ data, containerSearch = "" }: { data: ShipmentRow[]; containerSearch?: string }) {
  const { t } = useLanguage();
  const columns = useMemo(() => shipmentOverviewColumns(t), [t]);
  const containerCount = data.reduce((sum, shipment) => sum + shipment.container.length, 0);
  const sacks = data.reduce((sum, shipment) => sum + shipment.container.reduce((subtotal, container) => subtotal + container.container_item.reduce((quantity, item) => quantity + item.qty_sacks, 0), 0), 0);
  const complete = data.reduce((sum, shipment) => sum + shipment.container.filter((container) => container.status === "UNLOADED" || container.status === "CANCELLED").length, 0);
  const normalizedSearch = containerSearch.trim().toUpperCase();
  const matches = (container: ShipmentRow["container"][number]) => container.container_no?.toUpperCase().includes(normalizedSearch);
  const [expandedKeys, setExpandedKeys] = useState<Key[]>([]);
  // A container search opens every shipment with a match. Applied while
  // rendering (React's "adjust state when a prop changes" pattern).
  const [seen, setSeen] = useState({ data, search: normalizedSearch });
  if (seen.data !== data || seen.search !== normalizedSearch) {
    setSeen({ data, search: normalizedSearch });
    if (normalizedSearch) setExpandedKeys(data.flatMap((shipment, index) => shipment.container.some(matches) ? [String(index)] : []));
  }
  return (
    <Card size="small" className="shipment-notebook-card" title={<div><Typography.Text strong>{t("Shipment overview")}</Typography.Text><Typography.Text type="secondary" className="port-table-subtitle">{t("Select a row to view and update its containers")}</Typography.Text></div>} extra={<Flex gap={16} align="center"><Flex gap={20} className="shipment-table-totals"><span><strong>{data.length}</strong> {t("shipments")}</span><span><strong>{containerCount}</strong> {t("containers")}</span><span><strong>{fmtInt(sacks)}</strong> {t("sacks")}</span><span><strong>{complete}</strong> {t("complete")}</span></Flex>{expandedKeys.length > 0 && <Button type="text" size="small" className="shipment-close-all" icon={<ShrinkOutlined />} onClick={() => setExpandedKeys([])}>{t("Close all")} <span className="shipment-close-all-count">{expandedKeys.length}</span></Button>}</Flex>}>
      <DataTable data={data} columns={columns} expandedRowKeys={expandedKeys} onExpandedRowKeysChange={setExpandedKeys} renderExpanded={(shipment) => { const visibleContainers = normalizedSearch ? shipment.container.filter(matches) : shipment.container; return visibleContainers.length ? <div className="shipment-expanded"><div className="shipment-expanded-heading"><Typography.Text strong>{normalizedSearch ? t("Matching container details") : t("Container details")}</Typography.Text><Typography.Text type="secondary">{normalizedSearch ? t("Showing containers matching your search") : t("Shipment information is grouped by container")}</Typography.Text></div>{visibleContainers.map((container) => <ContainerDetails key={container.id} container={container} index={shipment.container.indexOf(container)} archived={!!shipment.archived_at} t={t} />)}</div> : null; }} />
    </Card>
  );
}
