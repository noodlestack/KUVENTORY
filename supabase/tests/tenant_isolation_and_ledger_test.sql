-- Cross-Tenant Isolation & Immutable Ledger SQL Verification Suite
CREATE OR REPLACE FUNCTION public.test_multitenant_ledger_isolation() RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant_a UUID := 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  v_tenant_b UUID := 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  v_user_a UUID := '11111111-1111-1111-1111-111111111111';
  v_user_b UUID := '22222222-2222-2222-2222-222222222222';
  v_loc_a UUID := 'aaaa1111-1111-1111-1111-111111111111';
  v_loc_b UUID := 'bbbb1111-1111-1111-1111-111111111111';
  v_item UUID := 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  v_ledger_id UUID;
  v_count INT;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_tenant_a, 'Tenant A Cafe', 'tenant-a'),
    (v_tenant_b, 'Tenant B Bistro', 'tenant-b')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.locations (id, tenant_id, code, name) VALUES
    (v_loc_a, v_tenant_a, 'MAIN-A', 'Branch A'),
    (v_loc_b, v_tenant_b, 'MAIN-B', 'Branch B')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.organization_members (tenant_id, user_id, role) VALUES
    (v_tenant_a, v_user_a, 'owner'),
    (v_tenant_b, v_user_b, 'owner')
  ON CONFLICT DO NOTHING;

  v_ledger_id := public.record_stock_movement(
    v_tenant_a, v_loc_a, v_item, 10, 'kg', 'kg', 1, 50000,
    'OPENING_STOCK', 'Seed test', 'SEED-1', v_user_a, 'idem-seed-1'
  );

  -- 1. Immutability test: UPDATE or DELETE on stock_ledger MUST fail
  BEGIN
    UPDATE public.stock_ledger SET quantity_delta = 999 WHERE id = v_ledger_id;
    RAISE EXCEPTION 'stock_ledger allowed UPDATE!';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- 2. Cross-tenant RLS isolation: User B must see 0 rows of Tenant A's ledger
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', format('{"sub":"%s"}', v_user_b), true);

  SELECT count(*) INTO v_count FROM public.stock_ledger WHERE tenant_id = v_tenant_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'Cross-tenant leak: User B saw % rows from Tenant A', v_count;
  END IF;

  PERFORM set_config('role', 'postgres', true);
END;
$$;
