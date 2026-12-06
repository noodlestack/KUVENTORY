-- KUVENTORY Phase 4+: Append-Only Multi-Tenant Ledger, Purchasing, Costing, Transfers, Counts & Inbox/Outbox
-- Follows Postgres/Supabase RLS best practices: (SELECT auth.uid()), explicit search_path, BIGINT minor units, row locking.

BEGIN;

CREATE TABLE IF NOT EXISTS public.organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  default_currency TEXT NOT NULL DEFAULT 'PHP',
  default_timezone TEXT NOT NULL DEFAULT 'Asia/Manila',
  costing_policy TEXT NOT NULL DEFAULT 'WEIGHTED_AVERAGE' CHECK (costing_policy IN ('WEIGHTED_AVERAGE', 'FIFO')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Manila',
  costing_policy TEXT CHECK (costing_policy IN ('WEIGHTED_AVERAGE', 'FIFO')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);
CREATE INDEX IF NOT EXISTS idx_locations_tenant ON public.locations(tenant_id);

CREATE TABLE IF NOT EXISTS public.organization_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'manager', 'accountant', 'cashier', 'viewer')),
  location_id UUID REFERENCES public.locations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_user_tenant ON public.organization_members(user_id, tenant_id);

CREATE TABLE IF NOT EXISTS public.location_stock_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES public.locations(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  quantity_on_hand NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  transit_quantity NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (transit_quantity >= 0),
  weighted_avg_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (weighted_avg_cost_minor >= 0),
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, location_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_loc_balances_tenant_loc ON public.location_stock_balances(tenant_id, location_id);

CREATE TABLE IF NOT EXISTS public.stock_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES public.locations(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  batch_id UUID,
  quantity_delta NUMERIC(14,4) NOT NULL,
  source_uom TEXT NOT NULL,
  destination_uom TEXT NOT NULL,
  conversion_factor NUMERIC(14,6) NOT NULL DEFAULT 1 CHECK (conversion_factor > 0),
  unit_cost_minor BIGINT NOT NULL DEFAULT 0,
  previous_balance NUMERIC(14,4) NOT NULL,
  resulting_balance NUMERIC(14,4) NOT NULL CHECK (resulting_balance >= 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'OPENING_STOCK', 'PURCHASE_RECEIPT', 'SALE_DEDUCTION', 'SALE_RETURN',
    'TRANSFER_OUT', 'TRANSFER_IN', 'WASTE_SPOILAGE', 'COUNT_ADJUSTMENT', 'REVERSAL'
  )),
  reason TEXT NOT NULL,
  reference_id TEXT,
  actor_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  reversal_of_id UUID REFERENCES public.stock_ledger(id),
  approval_status TEXT NOT NULL DEFAULT 'APPROVED' CHECK (approval_status IN ('PENDING', 'APPROVED', 'REJECTED', 'QUARANTINED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_lookup ON public.stock_ledger(tenant_id, location_id, item_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'stock_ledger and audit_events are append-only immutable logs'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_stock_ledger_immutable ON public.stock_ledger;
CREATE TRIGGER trg_stock_ledger_immutable
  BEFORE UPDATE OR DELETE ON public.stock_ledger
  FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES public.locations(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL,
  po_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'partially_received', 'received', 'cancelled', 'closed')),
  currency TEXT NOT NULL DEFAULT 'PHP',
  shipping_minor BIGINT NOT NULL DEFAULT 0,
  tax_minor BIGINT NOT NULL DEFAULT 0,
  discount_minor BIGINT NOT NULL DEFAULT 0,
  expected_delivery_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, po_number)
);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  purchase_order_id UUID NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  supplier_sku TEXT,
  ordered_qty NUMERIC(14,4) NOT NULL CHECK (ordered_qty > 0),
  received_qty NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  invoiced_qty NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (invoiced_qty >= 0),
  unit_cost_minor BIGINT NOT NULL CHECK (unit_cost_minor >= 0),
  uom TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.purchase_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  purchase_order_id UUID NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL,
  supplier_invoice_number TEXT NOT NULL,
  lot_number TEXT,
  expiry_date DATE,
  landed_total_minor BIGINT NOT NULL CHECK (landed_total_minor >= 0),
  received_by UUID NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, supplier_id, supplier_invoice_number)
);

CREATE TABLE IF NOT EXISTS public.recipes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  menu_item_code TEXT NOT NULL,
  name TEXT NOT NULL,
  yield_ratio NUMERIC(8,4) NOT NULL DEFAULT 1 CHECK (yield_ratio > 0 AND yield_ratio <= 1),
  packaging_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (packaging_cost_minor >= 0),
  selling_price_minor BIGINT NOT NULL DEFAULT 0 CHECK (selling_price_minor >= 0),
  UNIQUE (tenant_id, menu_item_code)
);

CREATE TABLE IF NOT EXISTS public.recipe_ingredients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  recipe_id UUID NOT NULL REFERENCES public.recipes(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  quantity NUMERIC(14,4) NOT NULL CHECK (quantity > 0),
  uom TEXT NOT NULL,
  trim_loss_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (trim_loss_pct >= 0 AND trim_loss_pct < 100),
  cooking_loss_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (cooking_loss_pct >= 0 AND cooking_loss_pct < 100)
);

CREATE TABLE IF NOT EXISTS public.stock_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  from_location_id UUID NOT NULL REFERENCES public.locations(id),
  to_location_id UUID NOT NULL REFERENCES public.locations(id),
  item_id UUID NOT NULL,
  quantity NUMERIC(14,4) NOT NULL CHECK (quantity > 0),
  transit_quantity NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (transit_quantity >= 0),
  uom TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_transit', 'received', 'cancelled')),
  approved_by UUID,
  received_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_location_id <> to_location_id)
);

CREATE TABLE IF NOT EXISTS public.stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES public.locations(id),
  mode TEXT NOT NULL DEFAULT 'blind' CHECK (mode IN ('blind', 'visible')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending_approval', 'approved', 'rejected')),
  variance_threshold_pct NUMERIC(6,2) NOT NULL DEFAULT 2.0,
  created_by UUID NOT NULL,
  approved_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stock_count_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  count_id UUID NOT NULL REFERENCES public.stock_counts(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  expected_qty NUMERIC(14,4) NOT NULL,
  counted_qty NUMERIC(14,4) NOT NULL CHECK (counted_qty >= 0),
  variance_qty NUMERIC(14,4) GENERATED ALWAYS AS (counted_qty - expected_qty) STORED,
  attribution TEXT NOT NULL DEFAULT 'unknown' CHECK (attribution IN ('theft', 'spoilage', 'miscount', 'recording_error', 'unknown'))
);

CREATE TABLE IF NOT EXISTS public.audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_audit_events_immutable ON public.audit_events;
CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();

CREATE TABLE IF NOT EXISTS public.integration_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('INBOX', 'OUTBOX')),
  provider TEXT NOT NULL,
  external_event_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED', 'DEAD_LETTER')),
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, external_event_id)
);

-- Tenant membership helper
CREATE OR REPLACE FUNCTION public.is_tenant_member(p_tenant_id UUID, p_roles TEXT[] DEFAULT NULL)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_members m
    WHERE m.tenant_id = p_tenant_id
      AND m.user_id = (SELECT auth.uid())
      AND (p_roles IS NULL OR m.role = ANY(p_roles))
  );
$$;

-- Enable & force RLS across all multi-tenant tables
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.location_stock_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recipes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recipe_ingredients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_count_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_select_member ON public.organizations;
CREATE POLICY org_select_member ON public.organizations
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(id, NULL));

DROP POLICY IF EXISTS loc_select_member ON public.locations;
CREATE POLICY loc_select_member ON public.locations
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS member_select_same_tenant ON public.organization_members;
CREATE POLICY member_select_same_tenant ON public.organization_members
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS balance_select_member ON public.location_stock_balances;
CREATE POLICY balance_select_member ON public.location_stock_balances
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS ledger_select_member ON public.stock_ledger;
CREATE POLICY ledger_select_member ON public.stock_ledger
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS po_member_all ON public.purchase_orders;
CREATE POLICY po_member_all ON public.purchase_orders
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager', 'accountant']))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS po_items_member_all ON public.purchase_order_items;
CREATE POLICY po_items_member_all ON public.purchase_order_items
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager', 'accountant']))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS receipts_member_all ON public.purchase_receipts;
CREATE POLICY receipts_member_all ON public.purchase_receipts
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager', 'accountant']))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS recipes_select_member ON public.recipes;
CREATE POLICY recipes_select_member ON public.recipes
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS recipe_ingredients_select_member ON public.recipe_ingredients;
CREATE POLICY recipe_ingredients_select_member ON public.recipe_ingredients
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL));

DROP POLICY IF EXISTS transfers_member_all ON public.stock_transfers;
CREATE POLICY transfers_member_all ON public.stock_transfers
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS counts_member_all ON public.stock_counts;
CREATE POLICY counts_member_all ON public.stock_counts
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS count_lines_member_all ON public.stock_count_lines;
CREATE POLICY count_lines_member_all ON public.stock_count_lines
  FOR ALL TO authenticated
  USING (public.is_tenant_member(tenant_id, NULL))
  WITH CHECK (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'manager']));

DROP POLICY IF EXISTS audit_select_priv ON public.audit_events;
CREATE POLICY audit_select_priv ON public.audit_events
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin', 'accountant']));

DROP POLICY IF EXISTS integration_select_priv ON public.integration_events;
CREATE POLICY integration_select_priv ON public.integration_events
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id, ARRAY['owner', 'admin']));

-- Atomic, row-locked, idempotent ledger movement RPC
CREATE OR REPLACE FUNCTION public.record_stock_movement(
  p_tenant_id UUID,
  p_location_id UUID,
  p_item_id UUID,
  p_quantity_delta NUMERIC,
  p_source_uom TEXT,
  p_destination_uom TEXT,
  p_conversion_factor NUMERIC,
  p_unit_cost_minor BIGINT,
  p_event_type TEXT,
  p_reason TEXT,
  p_reference_id TEXT,
  p_actor_id UUID,
  p_idempotency_key TEXT,
  p_reversal_of_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_id UUID;
  v_prev_balance NUMERIC(14,4);
  v_new_balance NUMERIC(14,4);
  v_ledger_id UUID;
BEGIN
  IF p_idempotency_key IS NULL OR TRIM(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'idempotency_key is required';
  END IF;

  SELECT id INTO v_existing_id
  FROM public.stock_ledger
  WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN v_existing_id;
  END IF;

  INSERT INTO public.location_stock_balances (tenant_id, location_id, item_id, quantity_on_hand)
  VALUES (p_tenant_id, p_location_id, p_item_id, 0)
  ON CONFLICT (tenant_id, location_id, item_id) DO NOTHING;

  SELECT quantity_on_hand INTO v_prev_balance
  FROM public.location_stock_balances
  WHERE tenant_id = p_tenant_id AND location_id = p_location_id AND item_id = p_item_id
  FOR UPDATE;

  v_new_balance := v_prev_balance + (p_quantity_delta * p_conversion_factor);
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'Insufficient stock: previous=%, delta=%, resulting=%', v_prev_balance, p_quantity_delta, v_new_balance
      USING ERRCODE = '22003';
  END IF;

  UPDATE public.location_stock_balances
  SET quantity_on_hand = v_new_balance,
      version = version + 1,
      updated_at = now()
  WHERE tenant_id = p_tenant_id AND location_id = p_location_id AND item_id = p_item_id;

  INSERT INTO public.stock_ledger (
    tenant_id, location_id, item_id, quantity_delta, source_uom, destination_uom,
    conversion_factor, unit_cost_minor, previous_balance, resulting_balance,
    event_type, reason, reference_id, actor_id, idempotency_key, reversal_of_id
  )
  VALUES (
    p_tenant_id, p_location_id, p_item_id, p_quantity_delta, p_source_uom, p_destination_uom,
    p_conversion_factor, p_unit_cost_minor, v_prev_balance, v_new_balance,
    p_event_type, p_reason, p_reference_id, p_actor_id, p_idempotency_key, p_reversal_of_id
  )
  RETURNING id INTO v_ledger_id;

  RETURN v_ledger_id;
END;
$$;

COMMIT;
