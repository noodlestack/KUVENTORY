import { describe, expect, it } from 'vitest';
import {
  allocateLandedCostMinor,
  calculateRecipeCost,
  convertUom,
  FifoCostEngine,
  roundHalfEven,
  WeightedAverageEngine,
} from '../costing';
import { getServiceDateInTimezone, InventoryLedger } from '../ledger';
import { PosIngestionPipeline, StandardPosAdapter } from '../posAdapter';

describe('KUVENTORY Domain QA Suite (14 Fixture Scenarios + Ledger Invariants)', () => {
  const tenantA = 'tenant-kape-uno';
  const tenantB = 'tenant-other-bistro';
  const locMain = 'loc-main';
  const locKiosk = 'loc-kiosk';

  it('1. Opening stock & 4. Idempotent concurrent deductions', () => {
    const ledger = new InventoryLedger();
    const open = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'beans-arabica',
      quantity: 20,
      sourceUom: 'kg',
      destinationUom: 'kg',
      unitCostMinor: 85000,
      eventType: 'OPENING_STOCK',
      reason: 'Opening count',
      referenceId: 'OPEN-1',
      actor: 'manager-1',
      idempotencyKey: 'open-1',
    });
    expect(open.accepted).toBe(true);
    expect(ledger.getBalance(tenantA, locMain, 'beans-arabica')).toBe(20);

    const sale1 = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'beans-arabica',
      quantity: -2.5,
      sourceUom: 'kg',
      destinationUom: 'kg',
      unitCostMinor: 85000,
      eventType: 'SALE_DEDUCTION',
      reason: 'POS batch',
      referenceId: 'SALE-1',
      actor: 'pos-sync',
      idempotencyKey: 'sale-batch-1',
    });
    const replay = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'beans-arabica',
      quantity: -2.5,
      sourceUom: 'kg',
      destinationUom: 'kg',
      unitCostMinor: 85000,
      eventType: 'SALE_DEDUCTION',
      reason: 'POS batch',
      referenceId: 'SALE-1',
      actor: 'pos-sync',
      idempotencyKey: 'sale-batch-1',
    });

    expect(sale1.accepted).toBe(true);
    expect(replay.replayed).toBe(true);
    expect(ledger.getBalance(tenantA, locMain, 'beans-arabica')).toBe(17.5);
  });

  it('2. Partial receiving, backorders & duplicate supplier invoice rejection', () => {
    const ledger = new InventoryLedger();
    ledger.createPurchaseOrder({
      id: 'PO-100',
      tenantId: tenantA,
      locationId: locMain,
      supplierId: 'sup-roaster',
      status: 'sent',
      lines: [{ itemId: 'milk-oat', orderedQty: 24, receivedQty: 0, invoicedQty: 0, unitCostMinor: 15000, uom: 'l' }],
    });

    const partial = ledger.receivePurchaseOrder({
      tenantId: tenantA,
      poId: 'PO-100',
      supplierInvoiceNumber: 'INV-ROAST-01',
      actor: 'receiver-1',
      idempotencyKeyPrefix: 'rec-1',
      receivedLines: [{ itemId: 'milk-oat', qty: 10 }],
    });
    expect(partial.status).toBe('partially_received');
    expect(ledger.getBalance(tenantA, locMain, 'milk-oat')).toBe(10);

    expect(() =>
      ledger.receivePurchaseOrder({
        tenantId: tenantA,
        poId: 'PO-100',
        supplierInvoiceNumber: 'INV-ROAST-01',
        actor: 'receiver-1',
        idempotencyKeyPrefix: 'rec-dup',
        receivedLines: [{ itemId: 'milk-oat', qty: 14 }],
      }),
    ).toThrow(/Duplicate supplier invoice/);

    const final = ledger.receivePurchaseOrder({
      tenantId: tenantA,
      poId: 'PO-100',
      supplierInvoiceNumber: 'INV-ROAST-02',
      actor: 'receiver-1',
      idempotencyKeyPrefix: 'rec-2',
      receivedLines: [{ itemId: 'milk-oat', qty: 14 }],
    });
    expect(final.status).toBe('received');
    expect(ledger.getBalance(tenantA, locMain, 'milk-oat')).toBe(24);
  });

  it('3. Returns & reversible compensating movements', () => {
    const ledger = new InventoryLedger();
    const rec = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'syrup-vanilla',
      quantity: 12,
      sourceUom: 'bottle',
      destinationUom: 'bottle',
      unitCostMinor: 35000,
      eventType: 'PURCHASE_RECEIPT',
      reason: 'Initial delivery',
      referenceId: 'PO-1',
      actor: 'staff-1',
      idempotencyKey: 'init-syrup',
    });

    const deduct = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'syrup-vanilla',
      quantity: -4,
      sourceUom: 'bottle',
      destinationUom: 'bottle',
      unitCostMinor: 35000,
      eventType: 'SALE_DEDUCTION',
      reason: 'Accidental duplicate entry',
      referenceId: 'SALE-ERR',
      actor: 'cashier-1',
      idempotencyKey: 'deduct-err',
    });

    expect(rec.accepted && deduct.accepted).toBe(true);
    expect(ledger.getBalance(tenantA, locMain, 'syrup-vanilla')).toBe(8);

    const rev = ledger.reverseMovement(
      tenantA,
      deduct.movement!.id,
      'manager-1',
      'rev-deduct-err',
      'Compensating reversal of erroneous deduction',
    );
    expect(rev.accepted).toBe(true);
    expect(ledger.getBalance(tenantA, locMain, 'syrup-vanilla')).toBe(12);
  });

  it('5. Negative balance rejection & quarantine + 6. Waste & count discrepancy attribution', () => {
    const ledger = new InventoryLedger();
    ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'croissant',
      quantity: 5,
      sourceUom: 'pcs',
      destinationUom: 'pcs',
      unitCostMinor: 4500,
      eventType: 'OPENING_STOCK',
      reason: 'Morning bake',
      referenceId: 'BAKE-1',
      actor: 'baker',
      idempotencyKey: 'bake-1',
    });

    const badSale = ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'croissant',
      quantity: -9,
      sourceUom: 'pcs',
      destinationUom: 'pcs',
      unitCostMinor: 4500,
      eventType: 'SALE_DEDUCTION',
      reason: 'Oversell attempt',
      referenceId: 'POS-99',
      actor: 'pos',
      idempotencyKey: 'pos-99',
    });
    expect(badSale.accepted).toBe(false);
    expect(ledger.getBalance(tenantA, locMain, 'croissant')).toBe(5);
    expect(ledger.getQuarantined(tenantA)).toHaveLength(1);

    ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'croissant',
      quantity: -1,
      sourceUom: 'pcs',
      destinationUom: 'pcs',
      unitCostMinor: 4500,
      eventType: 'WASTE_SPOILAGE',
      reason: 'Dropped tray',
      referenceId: 'WST-1',
      actor: 'staff-1',
      idempotencyKey: 'wst-1',
      wasteKind: 'actual',
    });

    const blindCount = ledger.evaluateStockCount({
      tenantId: tenantA,
      locationId: locMain,
      mode: 'blind',
      thresholdPct: 5,
      actor: 'manager',
      lines: [{ itemId: 'croissant', countedQty: 3, attribution: 'spoilage' }],
    });
    expect(blindCount.requiresApproval).toBe(true);
    expect(blindCount.lines[0]?.expectedQty).toBeNull();
    expect(blindCount.lines[0]?.varianceQty).toBe(-1);
    expect(blindCount.lines[0]?.attribution).toBe('spoilage');
  });

  it('7. Inter-location transfers track transit without double deduction', () => {
    const ledger = new InventoryLedger();
    ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'cups-12oz',
      quantity: 100,
      sourceUom: 'pcs',
      destinationUom: 'pcs',
      unitCostMinor: 500,
      eventType: 'OPENING_STOCK',
      reason: 'Main stock',
      referenceId: 'OPEN',
      actor: 'admin',
      idempotencyKey: 'open-cups',
    });

    const tr = ledger.initiateTransfer({
      tenantId: tenantA,
      transferId: 'TR-1',
      fromLocationId: locMain,
      toLocationId: locKiosk,
      itemId: 'cups-12oz',
      quantity: 40,
      uom: 'pcs',
      unitCostMinor: 500,
      actor: 'manager',
      idempotencyKey: 'tr-out-1',
    });
    expect(tr.status).toBe('in_transit');
    expect(ledger.getBalance(tenantA, locMain, 'cups-12oz')).toBe(60);
    expect(ledger.getBalance(tenantA, locKiosk, 'cups-12oz')).toBe(0);

    const rec = ledger.receiveTransfer({
      tenantId: tenantA,
      transferId: 'TR-1',
      receivedQty: 40,
      unitCostMinor: 500,
      actor: 'kiosk-lead',
      idempotencyKey: 'tr-in-1',
    });
    expect(rec.status).toBe('received');
    expect(ledger.getBalance(tenantA, locKiosk, 'cups-12oz')).toBe(40);

    expect(() =>
      ledger.receiveTransfer({
        tenantId: tenantA,
        transferId: 'TR-1',
        receivedQty: 1,
        unitCostMinor: 500,
        actor: 'kiosk-lead',
        idempotencyKey: 'tr-in-dup',
      }),
    ).toThrow(/already received/);
  });

  it('8. Unit conversions, 9. Recipe yield loss, 10. Supplier landed cost & 11. FIFO/WeightedAvg rounding', () => {
    expect(convertUom(2.5, 'kg', 'g')).toBe(2500);
    expect(convertUom(1, 'case', 'pcs')).toBe(60);

    const landed = allocateLandedCostMinor({
      baseLineSubtotalMinor: 100_000,
      shippingMinor: 5_000,
      taxMinor: 12_000,
      discountMinor: 2_000,
      quantity: 10,
    });
    expect(landed.totalLandedMinor).toBe(115_000);
    expect(landed.unitLandedMinor).toBe(11_500);
    expect(roundHalfEven(12.5)).toBe(12);

    const recipe = calculateRecipeCost({
      ingredients: [
        {
          itemId: 'beef-brisket',
          quantity: 180,
          uom: 'g',
          itemBaseUom: 'kg',
          unitCostMinor: 50_000,
          trimLossPct: 10,
          cookingLossPct: 20,
        },
      ],
      yieldPortions: 1,
      packagingCostMinor: 1_500,
      sellingPriceMinor: 35_000,
    });
    expect(recipe.ingredientCostMinor).toBe(12_500);
    expect(recipe.totalRecipeCostMinor).toBe(14_000);
    expect(recipe.grossMarginPct).toBe(60);

    const fifo = new FifoCostEngine();
    fifo.receive('LOT-1', 5, 10_000);
    fifo.receive('LOT-2', 5, 12_000);
    const fifoOut = fifo.consume(7);
    expect(fifoOut.cogsMinor).toBe(74_000);
    expect(fifo.inventoryValueMinor()).toBe(36_000);

    const wavg = new WeightedAverageEngine();
    wavg.receive(5, 10_000);
    wavg.receive(5, 12_000);
    expect(wavg.getUnitCostMinor()).toBe(11_000);
    expect(wavg.consume(4).cogsMinor).toBe(44_000);
  });

  it('12. Multi-tenant isolation, 13. Replayed POS webhooks & dead-letter, 14. Timezone boundaries', () => {
    const ledger = new InventoryLedger();
    ledger.recordMovement({
      tenantId: tenantA,
      locationId: locMain,
      itemId: 'espresso',
      quantity: 10,
      sourceUom: 'kg',
      destinationUom: 'kg',
      unitCostMinor: 70_000,
      eventType: 'OPENING_STOCK',
      reason: 'Tenant A stock',
      referenceId: 'A-1',
      actor: 'a-admin',
      idempotencyKey: 'a-open',
      timestamp: '2026-12-06T16:30:00Z', // 2026-12-07 00:30 in Asia/Manila (UTC+8)!
    });

    expect(ledger.getBalance(tenantB, locMain, 'espresso')).toBe(0);
    expect(ledger.getMovements(tenantB)).toHaveLength(0);
    expect(getServiceDateInTimezone('2026-12-06T16:30:00Z', 'UTC')).toBe('2026-12-06');
    expect(getServiceDateInTimezone('2026-12-06T16:30:00Z', 'Asia/Manila')).toBe('2026-12-07');
    expect(
      ledger.getMovements(tenantA, { timeZone: 'Asia/Manila', serviceDate: '2026-12-07' }),
    ).toHaveLength(1);

    const pos = new PosIngestionPipeline();
    const adapter = new StandardPosAdapter('toast');
    const mapping = { LATTE_REG: 'espresso', OAT_ADDON: 'milk-oat' };
    const event = {
      provider: 'toast',
      externalEventId: 'evt-777',
      tenantId: tenantA,
      locationId: locMain,
      kind: 'SALE' as const,
      sourceTimestamp: '2026-12-06T16:30:00Z',
      currency: 'PHP',
      discountMinor: 0,
      taxMinor: 1200,
      items: [
        {
          externalSku: 'LATTE_REG',
          quantity: 2,
          unitPriceMinor: 18000,
          modifiers: [{ externalSku: 'OAT_ADDON', quantity: 1 }],
        },
      ],
    };

    const first = pos.ingest(adapter, event, mapping);
    const replay = pos.ingest(adapter, event, mapping);
    expect(first.status).toBe('processed');
    expect(replay.status).toBe('duplicate');

    const bad = pos.ingest(
      adapter,
      { ...event, externalEventId: 'evt-bad', items: [{ externalSku: 'UNKNOWN_ITEM', quantity: 1, unitPriceMinor: 1000 }] },
      mapping,
    );
    expect(bad.status).toBe('dead_letter');
    expect(pos.getDeadLetters(tenantA)).toHaveLength(1);
    expect(pos.getDeadLetters(tenantB)).toHaveLength(0);
  });

  it('Property-based invariant: ledger deltas always equal final balance and never go negative', () => {
    const ledger = new InventoryLedger();
    let seed = 42;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let step = 0; step < 50; step += 1) {
      const qty = nextRand() > 0.45 ? Math.ceil(nextRand() * 10) : -Math.ceil(nextRand() * 8);
      ledger.recordMovement({
        tenantId: tenantA,
        locationId: locMain,
        itemId: 'prop-item',
        quantity: qty,
        sourceUom: 'pcs',
        destinationUom: 'pcs',
        unitCostMinor: 1000,
        eventType: qty >= 0 ? 'PURCHASE_RECEIPT' : 'SALE_DEDUCTION',
        reason: 'Property step',
        referenceId: `PROP-${step}`,
        actor: 'prop-runner',
        idempotencyKey: `prop-key-${step}`,
      });
    }

    const acceptedMovements = ledger.getMovements(tenantA, { itemId: 'prop-item' });
    const sumDeltas = acceptedMovements.reduce((sum, m) => sum + m.quantity, 0);
    const balance = ledger.getBalance(tenantA, locMain, 'prop-item');
    expect(balance).toBeGreaterThanOrEqual(0);
    expect(balance).toBe(Number(sumDeltas.toFixed(4)));
  });
});
