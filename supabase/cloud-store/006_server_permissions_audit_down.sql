-- 006_server_permissions_audit_down.sql
--
-- إرجاع الأمن للسيرفر للحالة القديمة (rollback) — لو حصلت مشكلة بعد تشغيل 006.
-- Rollback for 006: restores erp_can, erp_prices_hidden and erp_apply_changes
-- exactly as they were, and puts every member back on the old coarse roles so
-- nobody is locked out. The extra tables/columns are left in place (the old
-- code ignores them) — dropping them is optional and commented at the bottom.
--
-- تنبيه: الجزء اللي بيمسح erp_audit_log بيمسح سجل التدقيق نفسه. لو عايز تحتفظ
-- بيه، علّق السطر بتاع drop table.
-- WARNING: the DROP TABLE below deletes the audit history itself.

begin;

-- 1) stop the audit triggers
drop trigger if exists erp_records_audit on public.erp_records;
drop trigger if exists erp_members_audit on public.erp_members;
drop function if exists public.erp_audit_records();
drop function if exists public.erp_audit_members();

-- 2) restore the old write path and gates
create or replace function public.erp_can(p_collection text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    p_collection is not null
    and not exists (
      select 1 from public.erp_blocked_collection b where b.collection = p_collection
    )
    and exists (
      select 1
        from public.erp_role_scope s
       where s.role = (select public.erp_role())
         and (s.collection = '*' or s.collection = p_collection)
    );
$$;

create or replace function public.erp_prices_hidden()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(public.erp_role() = 'warehouse', false);
$$;

create or replace function public.erp_apply_changes(
  p_changes   jsonb,
  p_client_id text    default null,
  p_bulk      boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid       uuid := (select auth.uid());
  v_item      jsonb;
  v_coll      text;
  v_id        text;
  v_op        text;
  v_base      bigint;
  v_data      jsonb;
  v_cur       bigint;
  v_found     boolean;
  v_field     text;
  v_numval    text;
  v_key       text;
  v_new       bigint;
  v_head      bigint;
  v_conflicts jsonb := '[]'::jsonb;
  v_versions  jsonb := '[]'::jsonb;
  v_seen_keys text[] := '{}';
  v_seen_nums text[] := '{}';
  -- document-number field per collection (same fields the app numbers with)
  v_numfields constant jsonb := jsonb_build_object(
    'salesInvoices',          'invoiceNumber',
    'purchaseInvoices',       'invoiceNumber',
    'salesReturns',           'returnNumber',
    'purchaseReturns',        'returnNumber',
    'payments',               'paymentNumber',
    'treasuryTransactions',   'receiptNumber',
    'bankTransactions',       'transactionNumber',
    'expenses',               'expenseNumber',
    'representativeCustodies','custodyNumber',
    'inventoryCounts',        'countNumber',
    'exportShipments',        'shipmentNumber',
    'withholdingAdjustments', 'adjustmentNumber',
    'scrapSales',             'docNumber',
    'payrollDistributions',   'distributionNumber',
    'productionOrders',       'orderNumber'
  );
begin
  if v_uid is null or not public.erp_is_member() then
    return jsonb_build_object('status', 'forbidden');
  end if;

  if p_bulk and public.erp_role() is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'reason', 'bulk_requires_admin');
  end if;

  if p_changes is null or jsonb_typeof(p_changes) <> 'array' then
    return jsonb_build_object('status', 'invalid', 'reason', 'changes_must_be_array');
  end if;

  if jsonb_array_length(p_changes) = 0 then
    return jsonb_build_object(
      'status', 'ok', 'versions', '[]'::jsonb,
      'head', (select coalesce(max(seq), 0) from public.erp_changes)
    );
  end if;

  if jsonb_array_length(p_changes) > 2000 then
    return jsonb_build_object('status', 'invalid', 'reason', 'too_many_changes');
  end if;

  -- One writer at a time: makes conflict checks race-free and keeps the change
  -- feed order identical to commit order (no device can miss a change).
  perform pg_advisory_xact_lock(7311201);

  -- Phase 1: validate everything and collect every conflict (nothing written yet).
  for v_item in select * from jsonb_array_elements(p_changes) loop
    v_coll := v_item ->> 'collection';
    v_id   := v_item ->> 'id';
    v_op   := v_item ->> 'op';
    v_data := v_item -> 'data';

    if v_coll is null or v_coll !~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$'
       or v_id is null or length(v_id) not between 1 and 200
       or v_op is null or v_op not in ('upsert', 'delete')
       or (v_item ->> 'base_version') is null
       or (v_item ->> 'base_version') !~ '^[0-9]{1,15}$' then
      return jsonb_build_object('status', 'invalid', 'reason', 'bad_change_shape');
    end if;
    v_base := (v_item ->> 'base_version')::bigint;

    -- Role gate on writes: scoped exactly like reads, answered from
    -- erp_role_scope via the caller's Auth identity. 'users' belongs to no
    -- role's scope, so nobody can push login records (or any collection
    -- outside their role) into the store.
    if not public.erp_can(v_coll) then
      return jsonb_build_object(
        'status', 'forbidden', 'reason', 'collection_not_permitted',
        'collection', v_coll);
    end if;

    if v_op = 'upsert' and (v_data is null or jsonb_typeof(v_data) <> 'object') then
      return jsonb_build_object('status', 'invalid', 'reason', 'data_must_be_object');
    end if;

    -- ERP user records decide who may do what inside the app, so only an admin may
    -- change them (nobody can promote themselves), and a password may never be stored.
    if v_coll = 'users' then
      if public.erp_role() is distinct from 'admin' then
        return jsonb_build_object(
          'status', 'forbidden', 'reason', 'users_admin_only', 'collection', v_coll);
      end if;
      if v_op = 'upsert' and v_data ? 'password' then
        return jsonb_build_object('status', 'invalid', 'reason', 'password_not_allowed');
      end if;
    end if;
    if v_op = 'upsert' and octet_length(v_data::text) > 10485760 then
      return jsonb_build_object('status', 'invalid', 'reason', 'record_too_large');
    end if;
    if p_bulk and (v_op <> 'upsert' or v_base <> 0) then
      return jsonb_build_object('status', 'invalid', 'reason', 'bulk_allows_inserts_only');
    end if;

    v_key := v_coll || E'\u0001' || v_id;
    if v_key = any (v_seen_keys) then
      return jsonb_build_object('status', 'invalid', 'reason', 'duplicate_key_in_batch');
    end if;
    v_seen_keys := v_seen_keys || v_key;

    select r.version into v_cur
      from public.erp_records r
     where r.collection = v_coll and r.id = v_id;
    v_found := found;

    if v_op = 'upsert' then
      if v_base = 0 and v_found then
        v_conflicts := v_conflicts || jsonb_build_object(
          'collection', v_coll, 'id', v_id, 'reason', 'exists', 'current_version', v_cur);
      elsif v_base > 0 and not v_found then
        v_conflicts := v_conflicts || jsonb_build_object(
          'collection', v_coll, 'id', v_id, 'reason', 'deleted');
      elsif v_base > 0 and v_cur <> v_base then
        v_conflicts := v_conflicts || jsonb_build_object(
          'collection', v_coll, 'id', v_id, 'reason', 'stale', 'current_version', v_cur);
      elsif not p_bulk and v_numfields ? v_coll then
        v_field  := v_numfields ->> v_coll;
        v_numval := v_data ->> v_field;
        if v_numval is not null and v_numval <> '' then
          if exists (
               select 1 from public.erp_records r
                where r.collection = v_coll and r.data ->> v_field = v_numval and r.id <> v_id
             ) or (v_coll || E'\u0001' || v_numval) = any (v_seen_nums) then
            v_conflicts := v_conflicts || jsonb_build_object(
              'collection', v_coll, 'id', v_id, 'reason', 'duplicate_number', 'number', v_numval);
          else
            v_seen_nums := v_seen_nums || (v_coll || E'\u0001' || v_numval);
          end if;
        end if;
      end if;
    else -- delete
      if v_found and v_cur <> v_base then
        v_conflicts := v_conflicts || jsonb_build_object(
          'collection', v_coll, 'id', v_id, 'reason', 'stale', 'current_version', v_cur);
      end if;
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object('status', 'conflict', 'conflicts', v_conflicts);
  end if;

  -- Phase 2: apply (still inside the same transaction).
  for v_item in select * from jsonb_array_elements(p_changes) loop
    v_coll := v_item ->> 'collection';
    v_id   := v_item ->> 'id';
    v_op   := v_item ->> 'op';
    v_base := (v_item ->> 'base_version')::bigint;
    v_data := v_item -> 'data';

    if v_op = 'upsert' then
      insert into public.erp_records as r (collection, id, version, data, updated_by)
      values (v_coll, v_id, 1, v_data, v_uid)
      on conflict (collection, id) do update
        set data = excluded.data,
            version = r.version + 1,
            updated_at = now(),
            updated_by = v_uid
      returning r.version into v_new;

      insert into public.erp_changes (collection, id, op, version, client_id)
      values (v_coll, v_id, 'upsert', v_new, p_client_id);

      v_versions := v_versions || jsonb_build_object(
        'collection', v_coll, 'id', v_id, 'version', v_new);
    else
      v_new := null;
      delete from public.erp_records r
       where r.collection = v_coll and r.id = v_id
      returning r.version into v_new;

      if v_new is not null then
        insert into public.erp_changes (collection, id, op, version, client_id)
        values (v_coll, v_id, 'delete', v_new + 1, p_client_id);
      end if;
    end if;
  end loop;

  select coalesce(max(seq), 0) into v_head from public.erp_changes;
  return jsonb_build_object('status', 'ok', 'head', v_head, 'versions', v_versions);
end;
$$;

-- 3) restore the old role scopes
delete from public.erp_role_scope;
insert into public.erp_role_scope (role, collection) values
  ('admin', '*'),
  ('staff', '*'),

  ('accountant', '__singletons'),
  ('accountant', 'accounts'),
  ('accountant', 'journalEntries'),
  ('accountant', 'accountingPeriods'),
  ('accountant', 'payments'),
  ('accountant', 'paymentAllocations'),
  ('accountant', 'cheques'),
  ('accountant', 'bankAccounts'),
  ('accountant', 'bankTransactions'),
  ('accountant', 'treasuryTransactions'),
  ('accountant', 'expenses'),
  ('accountant', 'costCenters'),
  ('accountant', 'standardCostRates'),
  ('accountant', 'forecasts'),
  ('accountant', 'payrollDistributions'),
  ('accountant', 'withholdingAdjustments'),
  ('accountant', 'auditLogs'),
  ('accountant', 'salesInvoices'),
  ('accountant', 'salesInvoiceLines'),
  ('accountant', 'salesReturns'),
  ('accountant', 'salesReturnLines'),
  ('accountant', 'purchaseInvoices'),
  ('accountant', 'accountMappings'),

  ('warehouse', '__singletons'),
  ('warehouse', 'custodyMovements'),
  ('warehouse', 'inventoryTransactions'),
  ('warehouse', 'inventoryCounts'),
  ('warehouse', 'inventoryCountLines'),
  ('warehouse', 'purchaseInvoiceLines'),
  ('warehouse', 'purchaseReturns'),
  ('warehouse', 'exportShipments'),
  ('warehouse', 'scrapSales'),
  ('warehouse', 'salesInvoices'),
  ('warehouse', 'salesInvoiceLines'),
  ('warehouse', 'salesReturns'),
  ('warehouse', 'salesReturnLines'),
  ('warehouse', 'purchaseInvoices')
on conflict (role, collection) do nothing;

-- 4) put members back on the old coarse roles (otherwise they have no scope
--    rows under the old seeds and cannot use the system at all)
update public.erp_members set role = 'staff' where role is distinct from 'admin';

-- 5) drop the helper functions added by 006
drop function if exists public.erp_can_action(text, text);
drop function if exists public.erp_period_closed_on(date);
drop function if exists public.erp_denied_message(text, text);
drop function if exists public.erp_module_label(text);
drop function if exists public.erp_app_role();

-- 6) restore the original role CHECK constraints (must come after the member
--    update above, otherwise real role names would violate them)
alter table public.erp_members drop constraint if exists erp_members_role_chk;
alter table public.erp_members add constraint erp_members_role_chk
  check (role is null or role in ('admin', 'staff', 'accountant', 'warehouse'));

alter table public.erp_role_scope drop constraint if exists erp_role_scope_role_chk;
alter table public.erp_role_scope add constraint erp_role_scope_role_chk
  check (role in ('admin', 'staff', 'accountant', 'warehouse'));

commit;

-- Optional (destructive, not part of the normal rollback):
-- drop table if exists public.erp_audit_log;
-- drop table if exists public.erp_collection_module;
-- drop table if exists public.erp_module_scope;
-- drop table if exists public.erp_module;
-- alter table public.erp_role_scope
--   drop column if exists can_create, drop column if exists can_edit,
--   drop column if exists can_post,   drop column if exists can_cancel,
--   drop column if exists can_delete, drop column if exists can_approve;
