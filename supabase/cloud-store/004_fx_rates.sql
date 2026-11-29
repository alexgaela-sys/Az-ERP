-- 004_fx_rates.sql
-- ---------------------------------------------------------------------------
-- YZ-ERP — smart-analyst exchange-rate addendum. A real, standalone table
-- (NOT part of the generic erp_records/erp_changes collection-sync store —
-- same reasoning as app_licenses/app_backups in 003_platform_addons.sql):
-- the official daily USD/EGP rate (CBE, via Frankfurter), published by the
-- server only, read by every device directly via PostgREST.
--
-- Idempotent: safe to run more than once. Run AFTER 001_erp_store.sql and
-- 003_platform_addons.sql.
--
-- Pairs with the fetch-fx-rate Edge Function (supabase/functions/
-- fetch-fx-rate) and FxRateCheckService (src/services/fxRateCheck.ts) on
-- the client. See docs/new-customer-provisioning.md for the full picture.
-- ---------------------------------------------------------------------------

begin;

-- Unlike app_licenses/app_backups, SELECT is open (using (true)): an EGP/USD
-- reference rate is not sensitive, carries no customer or business data, and
-- every device (including one that hasn't finished onboarding/sign-in yet)
-- needs to read it. INSERT/UPDATE/DELETE have NO policies at all, so only
-- the service-role key (used exclusively inside the fetch-fx-rate Edge
-- Function) can ever write a row.
create table if not exists public.fx_rates (
  rate_date date primary key,
  rate numeric(12,6) not null check (rate > 0),
  source text not null default 'frankfurter_cbe',
  fetched_at timestamptz not null default now()
);

alter table public.fx_rates enable row level security;

drop policy if exists fx_rates_public_read on public.fx_rates;
create policy fx_rates_public_read on public.fx_rates
  for select
  using (true);

commit;

-- Daily trigger for fetch-fx-rate: pg_net's call is fire-and-forget from
-- cron's point of view — the Edge Function writes to fx_rates itself, so
-- this job never needs to read the HTTP response.
--
-- IMPORTANT for a new customer deployment (see docs/new-customer-
-- provisioning.md): replace both the project-ref in the URL below and the
-- anon key with THAT customer's own project's values before running this
-- block. The anon key is safe to embed here — it is already public, shipped
-- in every browser build of the app — but it must be the correct project's
-- key, or the job will call someone else's Edge Function (or simply 401).
do $$
begin
  perform cron.unschedule('fx-rate-daily-fetch');
exception when others then
  null; -- job didn't exist yet — fine on first run
end $$;

select cron.schedule(
  'fx-rate-daily-fetch',
  '0 7 * * *', -- 07:00 UTC ≈ 09:00 Cairo time
  $cron$
  select net.http_post(
    url := 'https://<PROJECT_REF>.supabase.co/functions/v1/fetch-fx-rate',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <PROJECT_ANON_KEY>'
    ),
    body := '{}'::jsonb
  );
  $cron$
);

-- Take one fetch right now, so there's already today's rate rather than
-- waiting for the first scheduled run (same reasoning as
-- 003_platform_addons.sql's immediate take_erp_backup() call) — replace the
-- same two placeholders here as above before running on a new project.
select net.http_post(
  url := 'https://<PROJECT_REF>.supabase.co/functions/v1/fetch-fx-rate',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer <PROJECT_ANON_KEY>'
  ),
  body := '{}'::jsonb
);
