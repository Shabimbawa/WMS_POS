import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { App, Button, Flex, Typography } from "antd";
import { PrinterOutlined } from "@ant-design/icons";
import dayjs from "dayjs";

import type { ShipmentRow } from "../../../queries/types";
import { fmtInt, fmtProduct } from "../type-format/format";
import { DateParser } from "../../../common/utils/util";
import { useLanguage } from "../../../common/context/language-context";
import { useMarkShipmentContainersPaid, useMarkShipmentContainersUnpaid } from "../../../queries/useHooks";

const COMPANY_NAME = "Statement of Account";

const phpAmount = new Intl.NumberFormat("en-PH", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Currency shown as "PHP 600.00" rather than the peso symbol. */
const fmtPhp = (v: number | null | undefined) =>
  v === null || v === undefined ? "-" : `PHP ${phpAmount.format(v)}`;

/** Placeholder for a value that is absent, without relying on em dashes. */
const dash = "-";

function SoaCheckbox({
  checked,
  indeterminate = false,
  onChange,
  children,
  option = false,
  disabled = false,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  option?: boolean;
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return <label className={`${option ? "soa-check soa-check-option" : "soa-check"}${disabled ? " is-disabled" : ""}`}>
    <input ref={inputRef} type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    <span className="soa-check-box" aria-hidden="true" />
    <span className="soa-check-label">{children}</span>
  </label>;
}

/**
 * A Print button for one packing-list row. Opens a full-screen overlay with
 * the shipment's contents laid out as a document, and a Print button that
 * hands the document to the browser's print dialog. Only this document is
 * printed: the print stylesheet hides everything else.
 */
export function ShipmentPrintButton({ shipment }: { shipment: ShipmentRow }) {
  const { t } = useLanguage();
  const { message } = App.useApp();
  const markPaid = useMarkShipmentContainersPaid();
  const markUnpaid = useMarkShipmentContainersUnpaid();
  const [open, setOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [locallyPaidIds, setLocallyPaidIds] = useState<ReadonlySet<string>>(new Set());
  const [locallyUnpaidIds, setLocallyUnpaidIds] = useState<ReadonlySet<string>>(new Set());
  const [printing, setPrinting] = useState(false);
  const [closing, setClosing] = useState(false);

  const allContainers = shipment.container;
  const selectedContainers = allContainers.filter((container) => selectedIds.has(container.id));
  // Every shipment container stays in the SOA. Selection is only for the
  // Mark paid / Mark unpaid actions below.
  const containers = allContainers;
  const allSelected = allContainers.length > 0 && selectedContainers.length === allContainers.length;
  const paidIds = new Set([
    ...allContainers.filter((container) => container.soa_paid_at && !locallyUnpaidIds.has(container.id)).map((container) => container.id),
    ...locallyPaidIds,
  ]);
  const selectedPaidIds = selectedContainers.filter((container) => paidIds.has(container.id)).map((container) => container.id);
  const selectedUnpaidIds = selectedContainers.filter((container) => !paidIds.has(container.id)).map((container) => container.id);
  const busy = markPaid.isPending || markUnpaid.isPending || printing || closing;

  const openPreview = () => {
    // The common case is the next unpaid batch. Once the entire shipment is
    // paid, select everything so an old SOA can be reprinted easily.
    const unpaid = allContainers.filter((container) => !container.soa_paid_at).map((container) => container.id);
    setSelectedIds(new Set(unpaid.length ? unpaid : allContainers.map((container) => container.id)));
    setLocallyPaidIds(new Set());
    setLocallyUnpaidIds(new Set());
    setPrinting(false);
    setClosing(false);
    setOpen(true);
  };

  const toggleContainer = (id: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const markSelectedPaid = async () => {
    if (!selectedUnpaidIds.length) return;
    try {
      await markPaid.mutateAsync({ shipmentId: shipment.id, containerIds: selectedUnpaidIds });
      setLocallyPaidIds((current) => new Set([...current, ...selectedUnpaidIds]));
      setLocallyUnpaidIds((current) => new Set([...current].filter((id) => !selectedUnpaidIds.includes(id))));
      message.success(t("{count} containers marked paid", { count: selectedUnpaidIds.length }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("Could not mark the selected containers paid"));
    }
  };

  const correctToUnpaid = async () => {
    if (!selectedPaidIds.length) return;
    try {
      await markUnpaid.mutateAsync({ shipmentId: shipment.id, containerIds: selectedPaidIds });
      setLocallyPaidIds((current) => new Set([...current].filter((id) => !selectedPaidIds.includes(id))));
      setLocallyUnpaidIds((current) => new Set([...current, ...selectedPaidIds]));
      message.success(t("{count} containers marked unpaid", { count: selectedPaidIds.length }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("Could not mark the selected containers unpaid"));
    }
  };

  const printStatement = () => {
    // Flush the spinner before the native, usually blocking print dialog.
    flushSync(() => setPrinting(true));
    try {
      window.print();
    } finally {
      setPrinting(false);
    }
  };

  const closePreview = () => {
    if (busy) return;
    setClosing(true);
    window.setTimeout(() => {
      setOpen(false);
      setClosing(false);
    }, 140);
  };

  const totalSacks = containers.reduce(
    (n, c) => n + c.container_item.reduce((m, i) => m + i.qty_sacks, 0),
    0,
  );

  const totalAmount = containers.reduce(
    (n, c) =>
      n +
      c.container_item.reduce(
        (m, i) =>
          m + (i.price_per_sack !== null ? i.price_per_sack * i.qty_sacks : 0),
        0,
      ),
    0,
  );

  const hasAnyPrice = containers.some((c) =>
    c.container_item.some((i) => i.price_per_sack !== null),
  );

  return (
    <>
      <Button
        type="text"
        icon={<PrinterOutlined />}
        title={t("Statement of account")}
        onClick={openPreview}
      />

      {open &&
        createPortal(
          <div className={`print-overlay${closing ? " is-closing" : ""}`}>
            <div className="print-toolbar">
              <div className="print-toolbar-inner">
                <div className="soa-selector-header">
                  <div>
                    <Typography.Text strong>{t("Update container payment status")}</Typography.Text>
                    <Typography.Text type="secondary" className="soa-selector-help">
                      {t("Select containers to update their payment status. Mark paid or unpaid applies only to the selected containers. Print always includes every container in this shipment.")}
                    </Typography.Text>
                    <Typography.Text className="soa-selection-count">
                      {selectedContainers.length} {t("of")} {allContainers.length} {t("containers selected for status update")}
                    </Typography.Text>
                  </div>
                  <Flex className="print-toolbar-actions" gap={8} align="center" wrap>
                    <SoaCheckbox
                      checked={allSelected}
                      indeterminate={selectedContainers.length > 0 && !allSelected}
                      onChange={(checked) => setSelectedIds(new Set(checked ? allContainers.map((container) => container.id) : []))}
                      disabled={busy}
                    >
                      {t("Select all")}
                    </SoaCheckbox>
                    <span className="soa-action-divider" aria-hidden="true" />
                    <Button
                      disabled={!selectedPaidIds.length || busy}
                      loading={markUnpaid.isPending}
                      onClick={correctToUnpaid}
                    >
                      {t("Mark unpaid")}
                    </Button>
                    <Button
                      disabled={!selectedUnpaidIds.length || busy}
                      loading={markPaid.isPending}
                      onClick={markSelectedPaid}
                    >
                      {t("Mark paid")}
                    </Button>
                    <Button loading={closing} onClick={closePreview} disabled={markPaid.isPending || markUnpaid.isPending || printing}>{t("Close")}</Button>
                    <Button type="primary" icon={<PrinterOutlined />} loading={printing} disabled={!containers.length || markPaid.isPending || markUnpaid.isPending || closing} onClick={printStatement}>{t("Print")}</Button>
                  </Flex>
                </div>
                <div className="soa-container-options">
                  {allContainers.map((container) => (
                    <SoaCheckbox
                      key={container.id}
                      checked={selectedIds.has(container.id)}
                      onChange={(checked) => toggleContainer(container.id, checked)}
                      option
                      disabled={busy}
                    >
                      <span className="soa-container-option">
                        <span className="print-container-no">{container.container_no ?? t("No box")}</span>
                        <span className={paidIds.has(container.id) ? "soa-paid-status" : "soa-unpaid-status"}>{t(paidIds.has(container.id) ? "Paid" : "Unpaid")}</span>
                      </span>
                    </SoaCheckbox>
                  ))}
                </div>
              </div>
            </div>

            <div className="print-doc">
              <header className="print-letterhead">
                <div className="print-party"><span className="print-party-label">{t("Supplier")}:</span><strong>{shipment.supplier.name}</strong><span><b>{t("Code")}:</b> {shipment.supplier.code || dash}</span><span><b>{t("Origin")}:</b> {shipment.supplier.origin || dash}</span><span><b>{t("Type")}:</b> {t(shipment.supplier.kind === "INTERNATIONAL" ? "International" : "National")}</span></div>
                <div className="print-brand"><h1 className="print-company">{COMPANY_NAME}</h1><div className="print-doc-title"></div></div>
                <div className="print-reference"><span><b>{t("Document no.")}</b> {shipment.id.slice(0, 8).toUpperCase()}</span><span><b>{t("Date")}</b> {DateParser(shipment.date_list_received)}</span></div>
              </header>

              <table className="print-table print-consolidated-table">
                <thead><tr><th>{t("Container")}</th><th>{t("Product")}</th><th className="num">{t("Sacks")}</th><th className="num">{t("Price / sack")}</th><th>{t("Payment")}</th><th className="num">{t("Amount")}</th></tr></thead>
                <tbody>{containers.flatMap((container, containerIndex) => container.container_item.map((item, itemIndex) => <tr key={item.id} className={itemIndex === 0 ? "print-container-start" : undefined}>
                  <td>{itemIndex === 0 ? <><strong className="print-container-no">{container.container_no ?? t("No box")}</strong><small>{t("Container")} {containerIndex + 1}</small></> : null}</td>
                  <td>{fmtProduct(item.product_category)}</td>
                  <td className="num">{fmtInt(item.qty_sacks)}</td>
                  <td className="num">{item.price_per_sack !== null ? fmtPhp(item.price_per_sack) : dash}</td>
                  <td>{itemIndex === 0 ? <span className={paidIds.has(container.id) ? "print-payment-label paid" : "print-payment-label unpaid"}>{t(paidIds.has(container.id) ? "Paid" : "Unpaid")}</span> : null}</td>
                  <td className="num">{item.price_per_sack !== null ? fmtPhp(item.price_per_sack * item.qty_sacks) : dash}</td>
                </tr>))}</tbody>
                <tfoot><tr><td>{fmtInt(containers.length)} {t("containers")}</td><td><strong>{t("Grand total")}</strong></td><td className="num">{fmtInt(totalSacks)}</td><td /><td /><td className="num">{hasAnyPrice ? fmtPhp(totalAmount) : dash}</td></tr></tfoot>
              </table>

              <div className="print-legacy-containers">
              {containers.map((container, index) => {
                const containerSacks = container.container_item.reduce(
                  (n, i) => n + i.qty_sacks,
                  0,
                );
                const containerAmount = container.container_item.reduce(
                  (n, i) =>
                    n +
                    (i.price_per_sack !== null
                      ? i.price_per_sack * i.qty_sacks
                      : 0),
                  0,
                );
                const containerHasPrice = container.container_item.some(
                  (i) => i.price_per_sack !== null,
                );

                return (
                  <section className="print-container" key={container.id}>
                    <div className="print-container-head">
                      <strong>{t("Container")} {index + 1}</strong>
                      <span className="print-container-no">
                        {container.container_no ?? t("No box")}
                      </span>
                      {container.shipping_company ? (
                        <span>
                          {container.shipping_company.code
                            ? `${container.shipping_company.name} (${container.shipping_company.code})`
                            : container.shipping_company.name}
                        </span>
                      ) : null}
                      {container.is_company_truck ? (
                        <span className="print-truck-tag">{t("Own truck")}</span>
                      ) : container.hauler ? (
                        <span className="print-truck-tag">{container.hauler}</span>
                      ) : null}
                    </div>

                    <table className="print-table">
                      <thead>
                        <tr>
                          <th>{t("Product")}</th>
                          <th className="num">{t("Sacks")}</th>
                          <th className="num">{t("Price / sack")}</th>
                          <th className="num">{t("Amount")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {container.container_item.map((item) => (
                          <tr key={item.id}>
                            <td>{fmtProduct(item.product_category)}</td>
                            <td className="num">{fmtInt(item.qty_sacks)}</td>
                            <td className="num">
                              {item.price_per_sack !== null
                                ? fmtPhp(item.price_per_sack)
                                : dash}
                            </td>
                            <td className="num">
                              {item.price_per_sack !== null
                                ? fmtPhp(item.price_per_sack * item.qty_sacks)
                                : dash}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td>{t("Total")}</td>
                          <td className="num">{fmtInt(containerSacks)}</td>
                          <td className="num" />
                          <td className="num">
                            {containerHasPrice ? fmtPhp(containerAmount) : dash}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                    <div className="print-shipping-details">
                      <span><b>{t("Shipping line")}</b>{container.shipping_company ? container.shipping_company.name : dash}</span>
                      <span><b>{t("Hauling")}</b>{container.is_company_truck ? t("Own truck") : container.hauler || dash}</span>
                      <span><b>{t("At port")}</b>{container.date_arrived_at_port ? DateParser(container.date_arrived_at_port) : dash}</span>
                      <span><b>{t("Delivered")}</b>{container.date_delivered ? DateParser(container.date_delivered) : dash}</span>
                    </div>
                  </section>
                );
              })}
              </div>

              <footer className="print-totals">
                <span>
                  {t("Containers")}: {fmtInt(containers.length)}
                </span>
                <span>
                  {t("Total Sacks")}: {fmtInt(totalSacks)}
                </span>
                {hasAnyPrice ? (
                  <span>
                    {t("Total Amount")}: {fmtPhp(totalAmount)}
                  </span>
                ) : null}
              </footer>

              {containers.some((container) => container.notes) && <div className="print-notes">
                <b>{t("Notes")}:</b>
                {containers.filter((container) => container.notes).map((container) => <div key={container.id}><strong className="print-container-no">{container.container_no ?? t("No box")}</strong> — {container.notes}</div>)}
              </div>}
              <div className="print-footer"><span>{t("This is a system-generated document. No signature is required.")}</span><span>{t("Generated")}: {dayjs().format("MMMM D, YYYY h:mm A")}</span></div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
