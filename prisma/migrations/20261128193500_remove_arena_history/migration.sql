-- @spec spec://common/INFRA-006-continuous-deployment#data
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DROP TABLE
    public.betting_ledger,
    public.betting_decisions,
    public.betting_bets,
    public.betting_events,
    public.betting_accounts,
    public.betting_sync_state
RESTRICT;

COMMIT;
