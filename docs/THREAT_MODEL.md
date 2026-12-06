# KUVENTORY Threat Model

| Surface | Threat | Mitigation |
| :--- | :--- | :--- |
| Multi-tenant Postgres tables | Cross-tenant read/write leak | `ENABLE ROW LEVEL SECURITY` + `is_tenant_member(tenant_id, roles)` policies + `supabase/tests/tenant_isolation_and_ledger_test.sql` |
| Stock ledger history | Silent tampering with past stock adjustments | `trg_stock_ledger_immutable` & `trg_audit_events_immutable` raise `ERRCODE = '42501'` on UPDATE/DELETE |
| Concurrent deductions | Race condition causing negative balances | Row-level `FOR UPDATE` locking + `CHECK (quantity_on_hand >= 0)` + idempotency keys |
| Secrets in repo | `.env.local` tracked in Git | Untracked via `git rm --cached`; ignored in root & `frontend/.gitignore` |
