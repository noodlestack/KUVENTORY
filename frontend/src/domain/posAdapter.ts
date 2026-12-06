export type PosEventKind = 'SALE' | 'RETURN' | 'VOID' | 'REFUND';

export interface ExternalPosEvent {
  provider: string;
  externalEventId: string;
  tenantId: string;
  locationId: string;
  kind: PosEventKind;
  sourceTimestamp: string;
  currency: string;
  discountMinor: number;
  taxMinor: number;
  items: Array<{
    externalSku: string;
    quantity: number;
    unitPriceMinor: number;
    modifiers?: Array<{ externalSku: string; quantity: number }>;
  }>;
}

export interface NormalizedSaleLine {
  internalItemId: string;
  deltaQty: number;
  grossMinor: number;
}

export interface NormalizedPosEvent {
  eventId: string;
  tenantId: string;
  locationId: string;
  kind: PosEventKind;
  sourceTimestamp: string;
  lines: NormalizedSaleLine[];
}

export interface DeadLetterPosEvent {
  event: ExternalPosEvent;
  error: string;
  attempts: number;
  failedAt: string;
}

export interface PosAdapter {
  readonly providerName: string;
  normalize(raw: ExternalPosEvent, menuMapping: Record<string, string>): NormalizedPosEvent;
}

export class StandardPosAdapter implements PosAdapter {
  readonly providerName: string;

  constructor(providerName: string) {
    this.providerName = providerName;
  }

  normalize(raw: ExternalPosEvent, menuMapping: Record<string, string>): NormalizedPosEvent {
    const sign = raw.kind === 'SALE' ? -1 : 1;
    const lines: NormalizedSaleLine[] = [];

    for (const item of raw.items) {
      const mapped = menuMapping[item.externalSku];
      if (!mapped) {
        throw new Error(`Unmapped POS SKU: ${item.externalSku}`);
      }
      lines.push({
        internalItemId: mapped,
        deltaQty: sign * item.quantity,
        grossMinor: item.quantity * item.unitPriceMinor,
      });

      for (const mod of item.modifiers ?? []) {
        const mappedMod = menuMapping[mod.externalSku];
        if (!mappedMod) {
          throw new Error(`Unmapped POS modifier SKU: ${mod.externalSku}`);
        }
        lines.push({
          internalItemId: mappedMod,
          deltaQty: sign * mod.quantity * item.quantity,
          grossMinor: 0,
        });
      }
    }

    return {
      eventId: `${raw.provider}:${raw.externalEventId}`,
      tenantId: raw.tenantId,
      locationId: raw.locationId,
      kind: raw.kind,
      sourceTimestamp: raw.sourceTimestamp,
      lines,
    };
  }
}

export class PosIngestionPipeline {
  private readonly processedKeys = new Set<string>();
  private readonly deadLetters: DeadLetterPosEvent[] = [];

  ingest(
    adapter: PosAdapter,
    event: ExternalPosEvent,
    menuMapping: Record<string, string>,
  ): { status: 'processed' | 'duplicate' | 'dead_letter'; normalized?: NormalizedPosEvent; error?: string } {
    const dedupKey = `${event.tenantId}::${event.provider}::${event.externalEventId}`;
    if (this.processedKeys.has(dedupKey)) {
      return { status: 'duplicate' };
    }
    try {
      const normalized = adapter.normalize(event, menuMapping);
      this.processedKeys.add(dedupKey);
      return { status: 'processed', normalized };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deadLetters.push({
        event,
        error: msg,
        attempts: 1,
        failedAt: new Date().toISOString(),
      });
      return { status: 'dead_letter', error: msg };
    }
  }

  getDeadLetters(tenantId: string): readonly DeadLetterPosEvent[] {
    return this.deadLetters.filter((d) => d.event.tenantId === tenantId);
  }
}
