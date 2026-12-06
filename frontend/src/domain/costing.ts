export interface FifoLot {
  lotId: string;
  remainingQty: number;
  unitCostMinor: number;
}

export interface RecipeIngredientInput {
  itemId: string;
  quantity: number;
  uom: string;
  itemBaseUom: string;
  unitCostMinor: number;
  trimLossPct?: number;
  cookingLossPct?: number;
}

export interface RecipeCostResult {
  ingredientCostMinor: number;
  packagingCostMinor: number;
  totalRecipeCostMinor: number;
  perPortionCostMinor: number;
  grossMarginPct: number;
  breakdown: Array<{ itemId: string; effectiveQty: number; lineCostMinor: number }>;
}

const UOM_FACTORS: Record<string, Record<string, number>> = {
  kg: { g: 1000, kg: 1 },
  g: { kg: 0.001, g: 1 },
  l: { ml: 1000, l: 1 },
  ml: { l: 0.001, ml: 1 },
  pack: { pcs: 10, pack: 1 },
  case: { pack: 6, pcs: 60, case: 1 },
};

export function convertUom(qty: number, fromUom: string, toUom: string): number {
  const from = fromUom.toLowerCase();
  const to = toUom.toLowerCase();
  if (from === to) return qty;
  const factor = UOM_FACTORS[from]?.[to];
  if (!factor) {
    throw new Error(`Unsupported UOM conversion: ${fromUom} -> ${toUom}`);
  }
  return Number((qty * factor).toFixed(6));
}

export function roundHalfEven(value: number): number {
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const floor = Math.floor(abs);
  const frac = abs - floor;
  if (Math.abs(frac - 0.5) < 1e-9) {
    return sign * (floor % 2 === 0 ? floor : floor + 1);
  }
  return sign * Math.round(abs);
}

export function allocateLandedCostMinor(params: {
  baseLineSubtotalMinor: number;
  shippingMinor: number;
  taxMinor: number;
  discountMinor: number;
  quantity: number;
}): { totalLandedMinor: number; unitLandedMinor: number } {
  const totalLandedMinor =
    params.baseLineSubtotalMinor + params.shippingMinor + params.taxMinor - params.discountMinor;
  if (totalLandedMinor < 0 || params.quantity <= 0) {
    throw new Error('Invalid landed cost inputs');
  }
  const unitLandedMinor = roundHalfEven(totalLandedMinor / params.quantity);
  return { totalLandedMinor, unitLandedMinor };
}

export class FifoCostEngine {
  private lots: FifoLot[] = [];

  receive(lotId: string, qty: number, unitCostMinor: number): void {
    if (qty <= 0 || unitCostMinor < 0) throw new Error('Invalid FIFO lot');
    this.lots.push({ lotId, remainingQty: qty, unitCostMinor });
  }

  consume(qty: number): { cogsMinor: number; consumedLots: Array<{ lotId: string; qty: number; unitCostMinor: number }> } {
    let remaining = qty;
    let cogsMinor = 0;
    const consumedLots: Array<{ lotId: string; qty: number; unitCostMinor: number }> = [];

    for (const lot of this.lots) {
      if (remaining <= 0) break;
      if (lot.remainingQty <= 0) continue;
      const take = Math.min(lot.remainingQty, remaining);
      lot.remainingQty = Number((lot.remainingQty - take).toFixed(4));
      remaining = Number((remaining - take).toFixed(4));
      const cost = roundHalfEven(take * lot.unitCostMinor);
      cogsMinor += cost;
      consumedLots.push({ lotId: lot.lotId, qty: take, unitCostMinor: lot.unitCostMinor });
    }

    if (remaining > 0) {
      throw new Error(`Insufficient FIFO stock (short by ${remaining})`);
    }
    this.lots = this.lots.filter((l) => l.remainingQty > 0);
    return { cogsMinor, consumedLots };
  }

  inventoryValueMinor(): number {
    return this.lots.reduce((sum, lot) => sum + roundHalfEven(lot.remainingQty * lot.unitCostMinor), 0);
  }
}

export class WeightedAverageEngine {
  private totalQty = 0;
  private totalValueMinor = 0;

  receive(qty: number, unitCostMinor: number): void {
    if (qty <= 0 || unitCostMinor < 0) throw new Error('Invalid receipt');
    this.totalQty = Number((this.totalQty + qty).toFixed(4));
    this.totalValueMinor += roundHalfEven(qty * unitCostMinor);
  }

  getUnitCostMinor(): number {
    if (this.totalQty <= 0) return 0;
    return roundHalfEven(this.totalValueMinor / this.totalQty);
  }

  consume(qty: number): { cogsMinor: number; unitCostMinor: number } {
    if (qty > this.totalQty) throw new Error('Insufficient stock for weighted average consumption');
    const unitCostMinor = this.getUnitCostMinor();
    const cogsMinor = roundHalfEven(qty * unitCostMinor);
    this.totalQty = Number((this.totalQty - qty).toFixed(4));
    this.totalValueMinor = Math.max(0, this.totalValueMinor - cogsMinor);
    return { cogsMinor, unitCostMinor };
  }
}

export function calculateRecipeCost(params: {
  ingredients: RecipeIngredientInput[];
  yieldPortions: number;
  packagingCostMinor: number;
  sellingPriceMinor: number;
}): RecipeCostResult {
  let ingredientCostMinor = 0;
  const breakdown: RecipeCostResult['breakdown'] = [];

  for (const ing of params.ingredients) {
    const baseQty = convertUom(ing.quantity, ing.uom, ing.itemBaseUom);
    const trimMultiplier = 1 / (1 - (ing.trimLossPct ?? 0) / 100);
    const cookMultiplier = 1 / (1 - (ing.cookingLossPct ?? 0) / 100);
    const effectiveQty = Number((baseQty * trimMultiplier * cookMultiplier).toFixed(4));
    const lineCostMinor = roundHalfEven(effectiveQty * ing.unitCostMinor);
    ingredientCostMinor += lineCostMinor;
    breakdown.push({ itemId: ing.itemId, effectiveQty, lineCostMinor });
  }

  const totalRecipeCostMinor = ingredientCostMinor + params.packagingCostMinor;
  const perPortionCostMinor = roundHalfEven(totalRecipeCostMinor / Math.max(1, params.yieldPortions));
  const grossMarginPct =
    params.sellingPriceMinor > 0
      ? Number((((params.sellingPriceMinor - perPortionCostMinor) / params.sellingPriceMinor) * 100).toFixed(2))
      : 0;

  return {
    ingredientCostMinor,
    packagingCostMinor: params.packagingCostMinor,
    totalRecipeCostMinor,
    perPortionCostMinor,
    grossMarginPct,
    breakdown,
  };
}
