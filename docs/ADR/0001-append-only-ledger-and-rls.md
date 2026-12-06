# ADR 0001: Append-Only Stock Ledger and Multi-Tenant RLS

## Context
Mutable stock balance columns alone lose provenance, allow silent overrides, and risk race conditions under concurrent POS deductions.

## Decision
1. Model every inventory change as an immutable row in `stock_ledger` with `idempotency_key`, `previous_balance`, `resulting_balance`, `unit_cost_minor` (`BIGINT`), and optional `reversal_of_id`.
2. Enforce non-negative balances and row-locked atomic updates (`FOR UPDATE`) via `record_stock_movement`, paired with `is_tenant_member` RLS across organizations and locations.
