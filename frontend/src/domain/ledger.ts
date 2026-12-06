export type MovementType =
  | 'OPENING_STOCK'
  | 'PURCHASE_RECEIPT'
  | 'SALE_DEDUCTION'
  | 'SALE_RETURN'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN'
  | 'WASTE_SPOILAGE'
  | 'COUNT_ADJUSTMENT'
  | 'REVERSAL';

export type PurchaseStatus =
  | 'draft'
  | 'sent'
  | 'partially_received'
  | 'received'
  | 'cancelled'
  | 'closed';

export type VarianceAttribution =
  | 'theft'
  | 'spoilage'
  | 'miscount'
  | 'recording_error'
  | 'unknown';

export type WasteKind = 'estimated' | 'actual';

export interface StockMovement {
  id: string;
  tenantId: string;
  locationId: string;
  itemId: string;
  quantity: number;
  sourceUom: string;
  destinationUom: string;
  conversionFactor: number;
  unitCostMinor: number;
  previousBalance: number;
  resultingBalance: number;
  eventType: MovementType;
  reason: string;
  referenceId: string;
  actor: string;
  idempotencyKey: string;
  timestamp: string;
  reversalOfId?: string;
  wasteKind?: WasteKind;
}

export interface QuarantinedMovement {
  id: string;
  tenantId: string;
  locationId: string;
  itemId: string;
  attemptedDelta: number;
  currentBalance: number;
  idempotencyKey: string;
  reason: string;
  timestamp: string;
}

export interface MovementInput {
  tenantId: string;
  locationId: string;
  itemId: string;
  quantity: number;
  sourceUom: string;
  destinationUom: string;
  conversionFactor?: number;
  unitCostMinor: number;
  eventType: MovementType;
  reason: string;
  referenceId: string;
  actor: string;
  idempotencyKey: string;
  timestamp?: string;
  reversalOfId?: string;
  wasteKind?: WasteKind;
}

export interface PurchaseOrderLine {
  itemId: string;
  orderedQty: number;
  receivedQty: number;
  invoicedQty: number;
  unitCostMinor: number;
  uom: string;
}

export interface PurchaseOrder {
  id: string;
  tenantId: string;
  locationId: string;
  supplierId: string;
  status: PurchaseStatus;
  lines: PurchaseOrderLine[];
  invoiceNumbers: string[];
}

export interface TransferRecord {
  id: string;
  tenantId: string;
  fromLocationId: string;
  toLocationId: string;
  itemId: string;
  quantity: number;
  transitRemaining: number;
  uom: string;
  status: 'in_transit' | 'received' | 'cancelled';
}

export interface StockCountInput {
  tenantId: string;
  locationId: string;
  mode: 'blind' | 'visible';
  thresholdPct: number;
  actor: string;
  lines: Array<{
    itemId: string;
    countedQty: number;
    attribution: VarianceAttribution;
  }>;
}

export interface StockCountLineResult {
  itemId: string;
  expectedQty: number | null;
  countedQty: number;
  varianceQty: number;
  variancePct: number;
  exceedsThreshold: boolean;
  attribution: VarianceAttribution;
}

function keyOf(tenantId: string, locationId: string, itemId: string): string {
  return `${tenantId}::${locationId}::${itemId}`;
}

export function getServiceDateInTimezone(isoTimestamp: string, timeZone: string): string {
  const dt = new Date(isoTimestamp);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

export class InventoryLedger {
  private readonly movements: StockMovement[] = [];
  private readonly quarantined: QuarantinedMovement[] = [];
  private readonly balances = new Map<string, number>();
  private readonly idempotencyIndex = new Map<string, StockMovement>();
  private readonly purchaseOrders = new Map<string, PurchaseOrder>();
  private readonly supplierInvoices = new Set<string>();
  private readonly transfers = new Map<string, TransferRecord>();
  private seq = 0;

  recordMovement(input: MovementInput): {
    accepted: boolean;
    replayed: boolean;
    movement?: StockMovement;
    quarantined?: QuarantinedMovement;
  } {
    const idemKey = `${input.tenantId}::${input.idempotencyKey}`;
    const existing = this.idempotencyIndex.get(idemKey);
    if (existing) {
      return { accepted: true, replayed: true, movement: existing };
    }

    const factor = input.conversionFactor ?? 1;
    if (factor <= 0) {
      throw new Error('conversionFactor must be > 0');
    }
    const normalizedDelta = Number((input.quantity * factor).toFixed(4));
    const balKey = keyOf(input.tenantId, input.locationId, input.itemId);
    const prev = this.balances.get(balKey) ?? 0;
    const next = Number((prev + normalizedDelta).toFixed(4));
    const ts = input.timestamp ?? new Date().toISOString();

    if (next < 0) {
      this.seq += 1;
      const q: QuarantinedMovement = {
        id: `QRN-${this.seq}`,
        tenantId: input.tenantId,
        locationId: input.locationId,
        itemId: input.itemId,
        attemptedDelta: normalizedDelta,
        currentBalance: prev,
        idempotencyKey: input.idempotencyKey,
        reason: `Negative stock rejected (current=${prev}, delta=${normalizedDelta})`,
        timestamp: ts,
      };
      this.quarantined.push(q);
      return { accepted: false, replayed: false, quarantined: q };
    }

    this.seq += 1;
    const movement: StockMovement = {
      id: `MOV-${this.seq}`,
      tenantId: input.tenantId,
      locationId: input.locationId,
      itemId: input.itemId,
      quantity: normalizedDelta,
      sourceUom: input.sourceUom,
      destinationUom: input.destinationUom,
      conversionFactor: factor,
      unitCostMinor: input.unitCostMinor,
      previousBalance: prev,
      resultingBalance: next,
      eventType: input.eventType,
      reason: input.reason,
      referenceId: input.referenceId,
      actor: input.actor,
      idempotencyKey: input.idempotencyKey,
      timestamp: ts,
      reversalOfId: input.reversalOfId,
      wasteKind: input.wasteKind,
    };

    this.balances.set(balKey, next);
    this.movements.push(movement);
    this.idempotencyIndex.set(idemKey, movement);
    return { accepted: true, replayed: false, movement };
  }

  reverseMovement(
    tenantId: string,
    movementId: string,
    actor: string,
    idempotencyKey: string,
    reason: string,
  ): { accepted: boolean; replayed: boolean; movement?: StockMovement } {
    const target = this.movements.find((m) => m.id === movementId && m.tenantId === tenantId);
    if (!target) {
      throw new Error(`Movement ${movementId} not found for tenant ${tenantId}`);
    }
    return this.recordMovement({
      tenantId,
      locationId: target.locationId,
      itemId: target.itemId,
      quantity: -target.quantity,
      sourceUom: target.destinationUom,
      destinationUom: target.destinationUom,
      conversionFactor: 1,
      unitCostMinor: target.unitCostMinor,
      eventType: 'REVERSAL',
      reason,
      referenceId: target.id,
      actor,
      idempotencyKey,
      reversalOfId: target.id,
    });
  }

  createPurchaseOrder(po: Omit<PurchaseOrder, 'invoiceNumbers'>): PurchaseOrder {
    const created: PurchaseOrder = { ...po, invoiceNumbers: [] };
    this.purchaseOrders.set(`${po.tenantId}::${po.id}`, created);
    return created;
  }

  receivePurchaseOrder(params: {
    tenantId: string;
    poId: string;
    supplierInvoiceNumber: string;
    actor: string;
    idempotencyKeyPrefix: string;
    receivedLines: Array<{ itemId: string; qty: number; invoicedQty?: number; unitCostMinor?: number }>;
  }): PurchaseOrder {
    const po = this.purchaseOrders.get(`${params.tenantId}::${params.poId}`);
    if (!po) {
      throw new Error('Purchase order not found');
    }
    if (po.status === 'cancelled' || po.status === 'closed') {
      throw new Error(`Cannot receive PO in status ${po.status}`);
    }
    const invoiceKey = `${params.tenantId}::${po.supplierId}::${params.supplierInvoiceNumber.trim().toLowerCase()}`;
    if (this.supplierInvoices.has(invoiceKey)) {
      throw new Error(`Duplicate supplier invoice number: ${params.supplierInvoiceNumber}`);
    }

    for (const rec of params.receivedLines) {
      const line = po.lines.find((l) => l.itemId === rec.itemId);
      if (!line) throw new Error(`Item ${rec.itemId} not on PO`);
      const res = this.recordMovement({
        tenantId: params.tenantId,
        locationId: po.locationId,
        itemId: rec.itemId,
        quantity: rec.qty,
        sourceUom: line.uom,
        destinationUom: line.uom,
        unitCostMinor: rec.unitCostMinor ?? line.unitCostMinor,
        eventType: 'PURCHASE_RECEIPT',
        reason: `PO ${po.id} receipt (${params.supplierInvoiceNumber})`,
        referenceId: po.id,
        actor: params.actor,
        idempotencyKey: `${params.idempotencyKeyPrefix}-${rec.itemId}`,
      });
      if (!res.accepted) {
        throw new Error('Failed to post PO receipt movement');
      }
      line.receivedQty = Number((line.receivedQty + rec.qty).toFixed(4));
      line.invoicedQty = Number((line.invoicedQty + (rec.invoicedQty ?? rec.qty)).toFixed(4));
    }

    this.supplierInvoices.add(invoiceKey);
    po.invoiceNumbers.push(params.supplierInvoiceNumber);
    const allReceived = po.lines.every((l) => l.receivedQty >= l.orderedQty);
    po.status = allReceived ? 'received' : 'partially_received';
    return po;
  }

  initiateTransfer(params: {
    tenantId: string;
    transferId: string;
    fromLocationId: string;
    toLocationId: string;
    itemId: string;
    quantity: number;
    uom: string;
    unitCostMinor: number;
    actor: string;
    idempotencyKey: string;
  }): TransferRecord {
    const out = this.recordMovement({
      tenantId: params.tenantId,
      locationId: params.fromLocationId,
      itemId: params.itemId,
      quantity: -params.quantity,
      sourceUom: params.uom,
      destinationUom: params.uom,
      unitCostMinor: params.unitCostMinor,
      eventType: 'TRANSFER_OUT',
      reason: `Transfer ${params.transferId} to ${params.toLocationId}`,
      referenceId: params.transferId,
      actor: params.actor,
      idempotencyKey: params.idempotencyKey,
    });
    if (!out.accepted) {
      throw new Error(`Transfer outbound rejected: ${out.quarantined?.reason}`);
    }
    const transfer: TransferRecord = {
      id: params.transferId,
      tenantId: params.tenantId,
      fromLocationId: params.fromLocationId,
      toLocationId: params.toLocationId,
      itemId: params.itemId,
      quantity: params.quantity,
      transitRemaining: params.quantity,
      uom: params.uom,
      status: 'in_transit',
    };
    this.transfers.set(`${params.tenantId}::${params.transferId}`, transfer);
    return transfer;
  }

  receiveTransfer(params: {
    tenantId: string;
    transferId: string;
    receivedQty: number;
    unitCostMinor: number;
    actor: string;
    idempotencyKey: string;
  }): TransferRecord {
    const transfer = this.transfers.get(`${params.tenantId}::${params.transferId}`);
    if (!transfer) throw new Error('Transfer not found');
    if (transfer.status !== 'in_transit') {
      throw new Error(`Transfer ${params.transferId} already ${transfer.status}`);
    }
    if (params.receivedQty > transfer.transitRemaining) {
      throw new Error('Cannot receive more than transit quantity (prevents double-credit/deduction)');
    }
    this.recordMovement({
      tenantId: params.tenantId,
      locationId: transfer.toLocationId,
      itemId: transfer.itemId,
      quantity: params.receivedQty,
      sourceUom: transfer.uom,
      destinationUom: transfer.uom,
      unitCostMinor: params.unitCostMinor,
      eventType: 'TRANSFER_IN',
      reason: `Receive transfer ${transfer.id} from ${transfer.fromLocationId}`,
      referenceId: transfer.id,
      actor: params.actor,
      idempotencyKey: params.idempotencyKey,
    });
    transfer.transitRemaining = Number((transfer.transitRemaining - params.receivedQty).toFixed(4));
    if (transfer.transitRemaining === 0) {
      transfer.status = 'received';
    }
    return transfer;
  }

  evaluateStockCount(input: StockCountInput): {
    requiresApproval: boolean;
    lines: StockCountLineResult[];
  } {
    const lines: StockCountLineResult[] = input.lines.map((line) => {
      const expected = this.getBalance(input.tenantId, input.locationId, line.itemId);
      const varianceQty = Number((line.countedQty - expected).toFixed(4));
      const variancePct =
        expected === 0 ? (line.countedQty === 0 ? 0 : 100) : Math.abs((varianceQty / expected) * 100);
      return {
        itemId: line.itemId,
        expectedQty: input.mode === 'blind' ? null : expected,
        countedQty: line.countedQty,
        varianceQty,
        variancePct: Number(variancePct.toFixed(2)),
        exceedsThreshold: variancePct > input.thresholdPct,
        attribution: line.attribution,
      };
    });

    return {
      requiresApproval: lines.some((l) => l.exceedsThreshold),
      lines,
    };
  }

  getBalance(tenantId: string, locationId: string, itemId: string): number {
    return this.balances.get(keyOf(tenantId, locationId, itemId)) ?? 0;
  }

  getMovements(
    tenantId: string,
    opts?: { locationId?: string; itemId?: string; timeZone?: string; serviceDate?: string },
  ): readonly StockMovement[] {
    return this.movements.filter((m) => {
      if (m.tenantId !== tenantId) return false;
      if (opts?.locationId && m.locationId !== opts.locationId) return false;
      if (opts?.itemId && m.itemId !== opts.itemId) return false;
      if (opts?.serviceDate && opts?.timeZone) {
        if (getServiceDateInTimezone(m.timestamp, opts.timeZone) !== opts.serviceDate) {
          return false;
        }
      }
      return true;
    });
  }

  getQuarantined(tenantId: string): readonly QuarantinedMovement[] {
    return this.quarantined.filter((q) => q.tenantId === tenantId);
  }
}
