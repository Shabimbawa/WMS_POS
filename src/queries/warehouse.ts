import { apiRequest, queryString } from "../utils/api-client";
import type {
  AdjustStockInput,
  AdjustStockResult,
  AuditLogParams,
  AuditLogRow,
  ContainerDetail,
  ContainerListParams,
  ContainerListRow,
  CreateLocalDeliveryInput,
  CreateProductInput,
  CreateShippingCompanyInput,
  LocalDeliveryParams,
  LocalDeliveryRow,
  ShipmentVarianceRow,
  CreateShipmentInput,
  CreateSupplierInput,
  OpenQuestionParams,
  OpenQuestionRow,
  Page,
  InboundReport,
  InboundReportParams,
  ReceivingParams,
  ReceivingRow,
  ReportShipmentOption,
  ProductCategory,
  ProductCategoryParams,
  PortPullOutRow,
  ShipmentRow,
  ShippingCompany,
  ShippingContainerNotebookParams,
  StockLogParams,
  StockLogRow,
  StockStatusParams,
  StockStatusRow,
  Supplier,
  SupplierParams,
  UpdateProductInput,
  UpdateShippingCompanyInput,
  UpdateSupplierInput,
  UpdateLocalDeliveryInput,
  VoidDeliveryInput,
  UnloadContainerInput,
  ContainerFinishResult,
  UpdateContainerStatusInput,
  MoveContainerBackInput,
  UpdateContainerDatesInput,
  UpdateContainerHaulingInput,
  VarianceParams,
  OpenContainerNumber,
  MarkShipmentContainersPaidResult,
  MarkShipmentContainersUnpaidResult,
} from "./types";

export async function getSuppliers(
  params: SupplierParams = {},
): Promise<Supplier[]> {
  return apiRequest<Supplier[]>(`/suppliers${queryString(params)}`);
}

export async function getAuditLogs(params: AuditLogParams): Promise<Page<AuditLogRow>> {
  return apiRequest<Page<AuditLogRow>>(`/audit-logs${queryString(params)}`);
}

export async function createSupplier(input: CreateSupplierInput): Promise<Supplier> {
  return apiRequest<Supplier>("/suppliers", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateSupplier(
  id: string,
  input: UpdateSupplierInput,
): Promise<Supplier> {
  return apiRequest<Supplier>(`/suppliers/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function deleteSupplier(id: string): Promise<Supplier> {
  return apiRequest<Supplier>(`/suppliers/${id}`, {
    method: "DELETE",
  });
}

export async function getShippingCompanies(): Promise<ShippingCompany[]> {
  return apiRequest<ShippingCompany[]>("/shipping-companies");
}

export async function createShippingCompany(
  input: CreateShippingCompanyInput,
): Promise<ShippingCompany> {
  return apiRequest<ShippingCompany>("/shipping-companies", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateShippingCompany(
  id: string,
  input: UpdateShippingCompanyInput,
): Promise<ShippingCompany> {
  return apiRequest<ShippingCompany>(`/shipping-companies/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function deleteShippingCompany(id: string): Promise<ShippingCompany> {
  return apiRequest<ShippingCompany>(`/shipping-companies/${id}`, {
    method: "DELETE",
  });
}

export async function getProductCategories(
  params: ProductCategoryParams = {},
): Promise<ProductCategory[]> {
  return apiRequest<ProductCategory[]>(`/products${queryString(params)}`);
}

/** The only way to correct a balance outside unloading and order slips. */
export async function adjustStock(
  input: AdjustStockInput,
): Promise<AdjustStockResult> {
  return apiRequest<AdjustStockResult>("/stock/adjustments", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ---- local deliveries -------------------------------------------

export async function getDeliveries(
  params: LocalDeliveryParams,
): Promise<Page<LocalDeliveryRow>> {
  return apiRequest<Page<LocalDeliveryRow>>(`/deliveries${queryString(params)}`);
}

/** Logs the delivery and moves its stock in one transaction. */
export async function createDelivery(
  input: CreateLocalDeliveryInput,
): Promise<string> {
  const result = await apiRequest<{ id: string }>("/deliveries", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.id;
}

/** Rewrites the delivery and moves only the difference in sacks. The API
 *  refuses with NEGATIVE_INVENTORY_CONFIRMATION_REQUIRED unless allowNegativeInventory. */
export async function updateDelivery({ id, input }: UpdateLocalDeliveryInput): Promise<string> {
  const result = await apiRequest<{ id: string }>(`/deliveries/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return result.id;
}

/** Reverses the stock the delivery added. Refused if those sacks are gone. */
export async function voidDelivery({
  id,
  reason,
}: VoidDeliveryInput): Promise<void> {
  await apiRequest(`/deliveries/${id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export async function createProduct(
  input: CreateProductInput,
): Promise<ProductCategory> {
  return apiRequest<ProductCategory>("/products", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateProduct({
  id,
  ...patch
}: UpdateProductInput): Promise<ProductCategory> {
  return apiRequest<ProductCategory>(`/products/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function getShippingContainerNotebook(
  params: ShippingContainerNotebookParams,
): Promise<Page<ShipmentRow>> {
  return apiRequest<Page<ShipmentRow>>(`/shipments${queryString(params)}`);
}

export async function getPortPullOuts(kind: "INTERNATIONAL" | "NATIONAL"): Promise<PortPullOutRow[]> {
  return apiRequest<PortPullOutRow[]>(`/port-pull-outs${queryString({ kind })}`);
}

export async function getOpenContainerNumbers(kind: "INTERNATIONAL" | "NATIONAL"): Promise<OpenContainerNumber[]> {
  return apiRequest<OpenContainerNumber[]>(`/containers/open-numbers${queryString({ kind })}`);
}

export async function getStockStatus(
  params: StockStatusParams,
): Promise<Page<StockStatusRow>> {
  return apiRequest<Page<StockStatusRow>>(`/stock${queryString(params)}`);
}

/** The append-only ledger behind every balance. */
export async function getStockLog(
  params: StockLogParams,
): Promise<Page<StockLogRow>> {
  return apiRequest<Page<StockLogRow>>(`/stock/movements${queryString(params)}`);
}

export async function getContainers(
  params: ContainerListParams,
): Promise<Page<ContainerListRow>> {
  return apiRequest<Page<ContainerListRow>>(`/containers${queryString(params)}`);
}

export async function createShipment(input: CreateShipmentInput): Promise<string> {
  const result = await apiRequest<{ id: string }>("/shipments", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.id;
}

export async function updateShipment({ id, input }: { id: string; input: CreateShipmentInput }): Promise<string> {
  const result = await apiRequest<{ id: string }>(`/shipments/${id}`, { method: "PATCH", body: JSON.stringify(input) });
  return result.id;
}

/** Hard delete. Unloaded stock is reversed; the API refuses with
 *  NEGATIVE_INVENTORY_CONFIRMATION_REQUIRED unless allowNegativeInventory. */
export async function deleteShipment({
  id,
  allowNegativeInventory = false,
}: {
  id: string;
  allowNegativeInventory?: boolean;
}): Promise<void> {
  await apiRequest(`/shipments/${id}${queryString({ allowNegativeInventory })}`, {
    method: "DELETE",
  });
}

export async function archiveShipment(id: string): Promise<void> {
  await apiRequest(`/shipments/${id}/archive`, { method: "POST" });
}

export async function restoreShipment(id: string): Promise<void> {
  await apiRequest(`/shipments/${id}/restore`, { method: "POST" });
}

export async function markShipmentContainersPaid({
  shipmentId,
  containerIds,
}: {
  shipmentId: string;
  containerIds: string[];
}): Promise<MarkShipmentContainersPaidResult> {
  return apiRequest<MarkShipmentContainersPaidResult>(`/shipments/${shipmentId}/soa/mark-paid`, {
    method: "POST",
    body: JSON.stringify({ containerIds }),
  });
}

export async function markShipmentContainersUnpaid({
  shipmentId,
  containerIds,
}: {
  shipmentId: string;
  containerIds: string[];
}): Promise<MarkShipmentContainersUnpaidResult> {
  return apiRequest<MarkShipmentContainersUnpaidResult>(`/shipments/${shipmentId}/soa/mark-unpaid`, {
    method: "POST",
    body: JSON.stringify({ containerIds }),
  });
}

export async function updateContainerStatus({
  containerId,
  status,
  dateDelivered,
  dateArrivedAtPort,
  cancellationReason,
}: UpdateContainerStatusInput) {
  if (status === "DOCUMENTED") {
    throw new Error("Containers cannot be moved backward to Documented");
  }
  if (status === "ARRIVED_AT_PORT") {
    return apiRequest(`/containers/${containerId}/arrive-at-port`, {
      method: "POST",
      body: JSON.stringify({
        date: dateArrivedAtPort,
      }),
    });
  }
  if (status === "DELIVERED") {
    return apiRequest(`/containers/${containerId}/deliver`, {
      method: "POST",
      body: JSON.stringify({ date: dateDelivered }),
    });
  }
  return apiRequest<ContainerFinishResult>(`/containers/${containerId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ reason: cancellationReason }),
  });
}

export async function updateContainerHauling({
  containerId,
  ...input
}: UpdateContainerHaulingInput) {
  return apiRequest(`/containers/${containerId}/hauling`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function updateContainerDates({
  containerId,
  ...input
}: UpdateContainerDatesInput) {
  return apiRequest(`/containers/${containerId}/dates`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function moveContainerBack({
  containerId,
  ...input
}: MoveContainerBackInput) {
  return apiRequest(`/containers/${containerId}/move-back`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function unloadContainer(input: UnloadContainerInput): Promise<ContainerFinishResult> {
  return apiRequest<ContainerFinishResult>(`/containers/${input.containerId}/unload`, {
    method: "POST",
    body: JSON.stringify({
      dateUnloaded: input.dateUnloaded,
      discrepancies: input.discrepancies,
    }),
  });
}

export async function getContainer(id: string): Promise<ContainerDetail> {
  return apiRequest<ContainerDetail>(`/containers/${id}`);
}

export async function getContainerVariance(
  params: VarianceParams,
): Promise<Page<ShipmentVarianceRow>> {
  return apiRequest<Page<ShipmentVarianceRow>>(
    `/discrepancies/variance${queryString(params)}`,
  );
}

export async function getOpenQuestions(
  params: OpenQuestionParams,
): Promise<Page<OpenQuestionRow>> {
  return apiRequest<Page<OpenQuestionRow>>(
    `/discrepancies/open-questions${queryString(params)}`,
  );
}

export async function getOpenQuestionCount(): Promise<number> {
  const result = await apiRequest<{ count: number }>(
    "/discrepancies/open-questions/count",
  );
  return result.count;
}

export interface UpdateStockInput {
  stockStatusId: string;
  remainingQty: number;
}

export async function updateStockStatus(_input: UpdateStockInput): Promise<never> {
  void _input;
  throw new Error(
    "Direct stock replacement is disabled. Create an audited stock adjustment instead.",
  );
}

// ---- reports ----------------------------------------------------

export async function getInboundReport(params: InboundReportParams): Promise<InboundReport> {
  return apiRequest<InboundReport>(`/reports/inbound${queryString(params)}`);
}

export async function getReceivingReport(params: ReceivingParams): Promise<ReceivingRow[]> {
  return apiRequest<ReceivingRow[]>(`/reports/receiving${queryString(params)}`);
}

/** IDs of the products with more than zero sacks received under these filters. */
export async function getReportProductOptions(
  params: Pick<ReceivingParams, "dateFrom" | "dateTo" | "source" | "supplierIds" | "shipmentIds">,
): Promise<string[]> {
  return apiRequest<string[]>(`/reports/product-options${queryString(params)}`);
}

export async function getReportShipmentOptions(
  params: Pick<ReceivingParams, "dateFrom" | "dateTo" | "source" | "supplierIds">,
): Promise<ReportShipmentOption[]> {
  return apiRequest<ReportShipmentOption[]>(`/reports/shipment-options${queryString(params)}`);
}
