-- @spec spec://common/INFRA-006-continuous-deployment#data
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- The original migration created these tables in the selected Prisma schema.
SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(current_schema()), true);

DROP TABLE
    betting_ledger,
    betting_decisions,
    betting_bets,
    betting_events,
    betting_accounts,
    betting_sync_state
RESTRICT;

COMMIT;
