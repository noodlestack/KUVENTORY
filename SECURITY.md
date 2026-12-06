# Security Policy

## Reporting a Vulnerability
Report security vulnerabilities (tenant RLS bypass, privilege escalation, or ledger integrity issues) privately via GitHub Security Advisories on `noodlestack/KUVENTORY`.

## Security Controls
- Environment files (`.env`, `.env.local`) are excluded from source control.
- Multi-tenant data isolation is enforced at the database layer via Postgres Row Level Security (`public.is_tenant_member`).
- `stock_ledger` and `audit_events` enforce append-only immutability via database `BEFORE UPDATE OR DELETE` triggers.
