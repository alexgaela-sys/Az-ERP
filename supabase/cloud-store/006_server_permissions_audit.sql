-- 006_server_permissions_audit.sql
--
-- الأمن على السيرفر: أدوار حقيقية + صلاحيات على مستوى العملية + قفل المستندات
-- المرحّلة والفترات المقفولة + سجل تدقيق append-only.
--
-- Server-side security: real roles, operation-level permissions, posted-document
-- and closed-period locks, and an append-only audit log.
--
-- ترتيب التشغيل / run order:
--   001_erp_store.sql → 003_platform_addons.sql → 004_fx_rates.sql
--   → 005_price_redaction.sql → 006_server_permissions_audit.sql (this file)
--
-- Idempotent: every step is create-if-not-exists / create-or-replace, the role
-- matrix and the generated erp_role_scope rows are rebuilt from scratch, and the
-- member backfill only touches rows still holding the old coarse role names.
-- Rollback: 006_server_permissions_audit_down.sql (restores the previous
-- erp_apply_changes, erp_can, erp_prices_hidden and the old scope rows).
--
-- What changes for the client:
--   * erp_members.role now holds the app's real role name ('Accountant',
--     'Warehouse Manager', …). 'admin' stays the owner/admin role.
--   * every rejection from erp_apply_changes carries messageAr in Arabic.
--   * the client reads its role from erp_stats (already called by CloudGate).

begin;

-- ---------------------------------------------------------------------------
-- 1) Module catalogue + the permission matrix (mirrors src/services/permissions.ts)
-- ---------------------------------------------------------------------------
create table if not exists public.erp_module (
  module   text primary key,
  label_ar text not null
);
alter table public.erp_module enable row level security;
revoke all on table public.erp_module from anon, authenticated;

insert into public.erp_module (module, label_ar) values
  ('dashboard',      'لوحة المعلومات'),
  ('items',          'الأصناف والبيانات الأساسية'),
  ('inventory',      'المخزون والجرد'),
  ('manufacturing',  'الإنتاج والتصنيع'),
  ('quality',        'الجودة'),
  ('costing',        'التكاليف'),
  ('sales',          'المبيعات والتحصيل'),
  ('purchasing',     'المشتريات'),
  ('customers',      'العملاء'),
  ('suppliers',      'الموردون'),
  ('representatives','المناديب والعهد'),
  ('export',         'التصدير'),
  ('treasury',       'الخزينة'),
  ('banks',          'البنوك'),
  ('cheques',        'الشيكات'),
  ('expenses',       'المصروفات والمرتبات'),
  ('accounting',     'المحاسبة والدفاتر'),
  ('reports',        'التقارير'),
  ('users',          'المستخدمون والصلاحيات'),
  ('settings',       'الإعدادات'),
  ('audit',          'سجل التدقيق'),
  ('prices',         'رؤية الأسعار والتكاليف')
on conflict (module) do update set label_ar = excluded.label_ar;

create table if not exists public.erp_module_scope (
  role   text not null,
  module text not null,
  action text not null,
  primary key (role, module, action)
);
alter table public.erp_module_scope enable row level security;
revoke all on table public.erp_module_scope from anon, authenticated;

-- Which modules a collection belongs to. A collection may belong to more than
-- one (a write is allowed when ANY of its modules grants the action) — that is
-- how a scrap sale is open to sales AND to the warehouse, exactly like the
-- service-level guards in the app.
create table if not exists public.erp_collection_module (
  collection text not null,
  module     text not null,
  is_dated   boolean not null default false,
  primary key (collection, module)
);
alter table public.erp_collection_module enable row level security;
revoke all on table public.erp_collection_module from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2) Seed the matrix (generated from src/services/permissions.ts — do not edit
--    by hand; regenerate from the TypeScript matrix if the app's roles change)
-- ---------------------------------------------------------------------------
delete from public.erp_module_scope;
insert into public.erp_module_scope (role, module, action)
select v.role, v.module, a.action
  from (values
('Super Admin', 'dashboard', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'items', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'inventory', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'manufacturing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'quality', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'costing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'sales', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'purchasing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'customers', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'suppliers', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'representatives', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'export', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'treasury', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'banks', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'cheques', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'expenses', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'accounting', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'reports', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'users', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'settings', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'audit', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Super Admin', 'prices', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('General Manager', 'dashboard', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('General Manager', 'items', array['view', 'export']),
  ('General Manager', 'inventory', array['view', 'export']),
  ('General Manager', 'manufacturing', array['view', 'export']),
  ('General Manager', 'quality', array['view', 'export', 'approve']),
  ('General Manager', 'costing', array['view', 'export']),
  ('General Manager', 'sales', array['view', 'export']),
  ('General Manager', 'purchasing', array['view', 'export']),
  ('General Manager', 'customers', array['view', 'export']),
  ('General Manager', 'suppliers', array['view', 'export']),
  ('General Manager', 'representatives', array['view', 'export']),
  ('General Manager', 'export', array['view', 'export']),
  ('General Manager', 'treasury', array['view', 'export']),
  ('General Manager', 'banks', array['view', 'export']),
  ('General Manager', 'cheques', array['view', 'export']),
  ('General Manager', 'expenses', array['view', 'export']),
  ('General Manager', 'accounting', array['view', 'export']),
  ('General Manager', 'reports', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('General Manager', 'audit', array['view', 'export']),
  ('General Manager', 'prices', array['view']),
  ('Chief Accountant', 'dashboard', array['view', 'export']),
  ('Chief Accountant', 'items', array['view']),
  ('Chief Accountant', 'inventory', array['view', 'export']),
  ('Chief Accountant', 'manufacturing', array['view']),
  ('Chief Accountant', 'quality', array['view']),
  ('Chief Accountant', 'costing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'sales', array['view', 'create', 'edit', 'export', 'approve']),
  ('Chief Accountant', 'purchasing', array['view', 'create', 'edit', 'export', 'approve']),
  ('Chief Accountant', 'customers', array['view', 'create', 'edit', 'export', 'approve']),
  ('Chief Accountant', 'suppliers', array['view', 'create', 'edit', 'export', 'approve']),
  ('Chief Accountant', 'representatives', array['view', 'export']),
  ('Chief Accountant', 'export', array['view', 'export']),
  ('Chief Accountant', 'treasury', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'banks', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'cheques', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'export']),
  ('Chief Accountant', 'expenses', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'accounting', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'reports', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Chief Accountant', 'audit', array['view', 'export']),
  ('Chief Accountant', 'prices', array['view']),
  ('Accountant', 'dashboard', array['view']),
  ('Accountant', 'items', array['view']),
  ('Accountant', 'inventory', array['view', 'export']),
  ('Accountant', 'sales', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'purchasing', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'customers', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'suppliers', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'treasury', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'banks', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'cheques', array['view', 'create', 'edit', 'export']),
  ('Accountant', 'expenses', array['view', 'create', 'edit', 'export', 'post']),
  ('Accountant', 'accounting', array['view', 'create', 'edit', 'export', 'post']),
  ('Accountant', 'reports', array['view', 'export']),
  ('Accountant', 'prices', array['view']),
  ('Cost Accountant', 'dashboard', array['view']),
  ('Cost Accountant', 'items', array['view', 'export']),
  ('Cost Accountant', 'inventory', array['view', 'export']),
  ('Cost Accountant', 'manufacturing', array['view', 'export']),
  ('Cost Accountant', 'quality', array['view']),
  ('Cost Accountant', 'costing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Cost Accountant', 'sales', array['view']),
  ('Cost Accountant', 'purchasing', array['view']),
  ('Cost Accountant', 'accounting', array['view']),
  ('Cost Accountant', 'reports', array['view', 'export']),
  ('Cost Accountant', 'prices', array['view']),
  ('Warehouse Manager', 'dashboard', array['view']),
  ('Warehouse Manager', 'items', array['view', 'create', 'edit', 'export', 'approve']),
  ('Warehouse Manager', 'inventory', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Warehouse Manager', 'manufacturing', array['view', 'create', 'edit', 'export']),
  ('Warehouse Manager', 'quality', array['view', 'create', 'edit', 'export', 'approve']),
  ('Warehouse Manager', 'purchasing', array['view', 'create', 'edit', 'export', 'approve']),
  ('Warehouse Manager', 'reports', array['view', 'export']),
  ('Warehouse Employee', 'dashboard', array['view']),
  ('Warehouse Employee', 'items', array['view']),
  ('Warehouse Employee', 'inventory', array['view', 'create', 'edit', 'export']),
  ('Warehouse Employee', 'quality', array['view']),
  ('Sales Manager', 'dashboard', array['view']),
  ('Sales Manager', 'items', array['view', 'export']),
  ('Sales Manager', 'inventory', array['view', 'export']),
  ('Sales Manager', 'sales', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Sales Manager', 'customers', array['view', 'create', 'edit', 'export', 'approve']),
  ('Sales Manager', 'representatives', array['view', 'create', 'edit', 'export', 'approve']),
  ('Sales Manager', 'export', array['view', 'create', 'edit', 'export']),
  ('Sales Manager', 'reports', array['view', 'export']),
  ('Sales Manager', 'prices', array['view']),
  ('Sales Representative', 'dashboard', array['view']),
  ('Sales Representative', 'items', array['view']),
  ('Sales Representative', 'sales', array['view', 'create']),
  ('Sales Representative', 'customers', array['view', 'create']),
  ('Sales Representative', 'representatives', array['view', 'create', 'edit']),
  ('Sales Representative', 'prices', array['view']),
  ('Purchasing Manager', 'dashboard', array['view']),
  ('Purchasing Manager', 'items', array['view', 'create', 'edit', 'export', 'approve']),
  ('Purchasing Manager', 'inventory', array['view', 'export']),
  ('Purchasing Manager', 'purchasing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Purchasing Manager', 'suppliers', array['view', 'create', 'edit', 'export', 'approve']),
  ('Purchasing Manager', 'reports', array['view', 'export']),
  ('Purchasing Manager', 'prices', array['view']),
  ('Production Manager', 'dashboard', array['view']),
  ('Production Manager', 'items', array['view', 'export']),
  ('Production Manager', 'inventory', array['view', 'create', 'edit', 'export']),
  ('Production Manager', 'manufacturing', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Production Manager', 'quality', array['view', 'create', 'edit', 'export', 'approve']),
  ('Production Manager', 'costing', array['view', 'export']),
  ('Production Manager', 'reports', array['view', 'export']),
  ('Production Manager', 'prices', array['view']),
  ('Treasury Accountant', 'dashboard', array['view']),
  ('Treasury Accountant', 'customers', array['view', 'create', 'edit', 'export']),
  ('Treasury Accountant', 'suppliers', array['view', 'create', 'edit', 'export']),
  ('Treasury Accountant', 'treasury', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Treasury Accountant', 'banks', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'cancel', 'export']),
  ('Treasury Accountant', 'cheques', array['view', 'create', 'edit', 'delete', 'approve', 'post', 'export']),
  ('Treasury Accountant', 'expenses', array['view', 'create', 'edit', 'export']),
  ('Treasury Accountant', 'accounting', array['view']),
  ('Treasury Accountant', 'reports', array['view', 'export']),
  ('Treasury Accountant', 'prices', array['view']),
  ('Viewer', 'dashboard', array['view']),
  ('Viewer', 'items', array['view']),
  ('Viewer', 'inventory', array['view']),
  ('Viewer', 'manufacturing', array['view']),
  ('Viewer', 'quality', array['view']),
  ('Viewer', 'costing', array['view']),
  ('Viewer', 'sales', array['view']),
  ('Viewer', 'purchasing', array['view']),
  ('Viewer', 'customers', array['view']),
  ('Viewer', 'suppliers', array['view']),
  ('Viewer', 'export', array['view']),
  ('Viewer', 'treasury', array['view']),
  ('Viewer', 'banks', array['view']),
  ('Viewer', 'cheques', array['view']),
  ('Viewer', 'expenses', array['view']),
  ('Viewer', 'accounting', array['view']),
  ('Viewer', 'reports', array['view']),
  ('Viewer', 'audit', array['view']),
  ('Viewer', 'prices', array['view'])
  ) as v(role, module, actions)
  cross join lateral unnest(v.actions) as a(action);

-- ---------------------------------------------------------------------------
-- 3) Collection → module map (every synced collection must appear here; the
--    sanity check at the end of this file refuses to commit otherwise)
-- ---------------------------------------------------------------------------
delete from public.erp_collection_module;
insert into public.erp_collection_module (collection, module, is_dated) values
  -- master data
  ('warehouses','items',false), ('branches','items',false), ('items','items',false),
  ('units','items',false), ('unitConversions','items',false),
  -- inventory
  ('batches','inventory',false), ('inventoryTransactions','inventory',true),
  ('inventoryCounts','inventory',true), ('inventoryCountLines','inventory',false),
  ('custodyMovements','inventory',true), ('custodyMovements','representatives',true),
  -- manufacturing
  ('boms','manufacturing',false), ('bomLines','manufacturing',false),
  ('productionOrders','manufacturing',true), ('productionConsumptions','manufacturing',false),
  ('productionWastes','manufacturing',false),
  -- quality / costing
  ('qualityInspections','quality',true), ('standardCostRates','costing',false),
  -- sales
  ('salesInvoices','sales',true), ('salesInvoiceLines','sales',false),
  ('salesReturns','sales',true), ('salesReturnLines','sales',false),
  ('scrapSales','sales',true), ('scrapSales','inventory',true),
  ('payments','sales',true), ('payments','treasury',true), ('payments','accounting',true),
  ('paymentAllocations','sales',false), ('paymentAllocations','accounting',false),
  -- purchasing
  ('purchaseInvoices','purchasing',true), ('purchaseInvoices','inventory',true),
  ('purchaseInvoiceLines','purchasing',false), ('purchaseInvoiceLines','inventory',false),
  ('purchaseReturns','purchasing',true), ('purchaseReturns','inventory',true),
  ('purchaseReturnLines','purchasing',false), ('purchaseReturnLines','inventory',false),
  -- parties
  ('customers','customers',false), ('customers','sales',false),
  ('suppliers','suppliers',false), ('suppliers','purchasing',false),
  ('salesReps','representatives',false), ('representativeCustodies','representatives',true),
  -- export
  ('exportShipments','export',true), ('exportShipments','inventory',true),
  -- money
  ('treasuryTransactions','treasury',true), ('treasuryTransactions','accounting',true),
  ('bankAccounts','banks',false), ('bankTransactions','banks',true),
  ('bankTransactions','accounting',true),
  ('cheques','cheques',true), ('cheques','accounting',true),
  ('expenses','expenses',true), ('expenses','accounting',true),
  ('payrollDistributions','expenses',true), ('payrollDistributions','accounting',true),
  ('withholdingAdjustments','accounting',true),
  -- books
  ('accounts','accounting',false), ('journalEntries','accounting',true),
  ('accountingPeriods','accounting',false), ('costCenters','accounting',false),
  ('forecasts','accounting',false), ('fxRates','accounting',false),
  -- platform
  ('users','users',false), ('auditLogs','audit',false),
  ('__singletons','settings',false), ('__singletons','accounting',false)
on conflict (collection, module) do update set is_dated = excluded.is_dated;

-- ---------------------------------------------------------------------------
-- 4) erp_role_scope: one row per (role, collection) with per-action flags,
--    generated from the matrix above. 'admin' keeps a single '*' row.
-- ---------------------------------------------------------------------------
-- The old CHECKs only knew the four coarse roles ('admin','staff','accountant',
-- 'warehouse'). Roles are now the app's own names, so both checks are replaced
-- with a shape check that accepts any role name and still rejects junk.
alter table public.erp_members drop constraint if exists erp_members_role_chk;
alter table public.erp_members add constraint erp_members_role_chk
  check (role is null or role ~ '^[A-Za-z][A-Za-z ]{1,40}$');

alter table public.erp_role_scope drop constraint if exists erp_role_scope_role_chk;
alter table public.erp_role_scope add constraint erp_role_scope_role_chk
  check (role ~ '^[A-Za-z][A-Za-z ]{1,40}$');

alter table public.erp_role_scope
  add column if not exists can_create  boolean not null default false,
  add column if not exists can_edit    boolean not null default false,
  add column if not exists can_post    boolean not null default false,
  add column if not exists can_cancel  boolean not null default false,
  add column if not exists can_delete  boolean not null default false,
  add column if not exists can_approve boolean not null default false;

delete from public.erp_role_scope;

insert into public.erp_role_scope
  (role, collection, can_create, can_edit, can_post, can_cancel, can_delete, can_approve)
select m.role, cm.collection,
       bool_or(m.action = 'create'), bool_or(m.action = 'edit'), bool_or(m.action = 'post'),
       bool_or(m.action = 'cancel'), bool_or(m.action = 'delete'), bool_or(m.action = 'approve')
  from public.erp_module_scope m
  join public.erp_collection_module cm on cm.module = m.module
 group by m.role, cm.collection;

insert into public.erp_role_scope
  (role, collection, can_create, can_edit, can_post, can_cancel, can_delete, can_approve)
values ('admin', '*', true, true, true, true, true, true);

-- ---------------------------------------------------------------------------
-- 5) Helpers
-- ---------------------------------------------------------------------------

-- The caller's role in the app's own vocabulary ('admin' is the owner role).
create or replace function public.erp_app_role()
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case public.erp_role() when 'admin' then 'Super Admin' else public.erp_role() end;
$$;

-- Arabic label of the module a collection belongs to (first match, stable order).
create or replace function public.erp_module_label(p_collection text)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
           (select mo.label_ar
              from public.erp_collection_module cm
              join public.erp_module mo on mo.module = cm.module
             where cm.collection = p_collection
             order by cm.module
             limit 1),
           p_collection);
$$;

-- Arabic sentence the UI can show verbatim when a write is refused.
create or replace function public.erp_denied_message(p_collection text, p_action text)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select 'دورك الحالي مش مسموح له بعملية «'
         || case p_action
              when 'create' then 'إضافة' when 'edit' then 'تعديل'
              when 'post' then 'ترحيل' when 'cancel' then 'إلغاء'
              when 'delete' then 'حذف' when 'approve' then 'اعتماد'
              else p_action end
         || '» في «' || public.erp_module_label(p_collection) || '»';
$$;

-- Name of the closed accounting period containing p_date, or null.
create or replace function public.erp_period_closed_on(p_date date)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(nullif(p.data ->> 'nameAr', ''), nullif(p.data ->> 'code', ''), p.id)
    from public.erp_records p
   where p.collection = 'accountingPeriods'
     and coalesce((p.data ->> 'isClosed')::boolean, false)
     and (p.data ->> 'startDate') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     and (p.data ->> 'endDate')   ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     and p_date between (p.data ->> 'startDate')::date and (p.data ->> 'endDate')::date
   limit 1;
$$;

-- May this caller touch p_collection at all? (reads, and the coarse write gate)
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
       where s.role = (select public.erp_app_role())
         and (s.collection = '*' or s.collection = p_collection)
    );
$$;

-- May this caller perform p_action ('create'|'edit'|'post'|'cancel'|'delete'|'approve')
-- on p_collection? Answered only from erp_role_scope via the caller's Auth identity.
create or replace function public.erp_can_action(p_collection text, p_action text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.erp_role_scope s
     where s.role = (select public.erp_app_role())
       and (s.collection = '*' or s.collection = p_collection)
       and case p_action
             when 'create'  then s.can_create
             when 'edit'    then s.can_edit
             when 'post'    then s.can_post
             when 'cancel'  then s.can_cancel
             when 'delete'  then s.can_delete
             when 'approve' then s.can_approve
             else false
           end
  );
$$;

-- Prices/costs are hidden from every role without the 'prices' module.
create or replace function public.erp_prices_hidden()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select not exists (
    select 1 from public.erp_module_scope m
     where m.role = (select public.erp_app_role())
       and m.module = 'prices' and m.action = 'view'
  );
$$;

revoke all on function public.erp_app_role() from public, anon;
revoke all on function public.erp_module_label(text) from public, anon;
revoke all on function public.erp_denied_message(text, text) from public, anon;
revoke all on function public.erp_period_closed_on(date) from public, anon;
revoke all on function public.erp_can_action(text, text) from public, anon;
grant execute on function public.erp_app_role() to authenticated;
grant execute on function public.erp_module_label(text) to authenticated;
grant execute on function public.erp_denied_message(text, text) to authenticated;
grant execute on function public.erp_period_closed_on(date) to authenticated;
grant execute on function public.erp_can_action(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 6) erp_apply_changes — now enforces the operation on the server
-- ---------------------------------------------------------------------------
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
  -- YZ-SEC (006): operation-level guard state
  v_is_admin   boolean := (public.erp_role() = 'admin');
  v_action     text;
  v_old        jsonb;
  v_old_status text;
  v_date       text;
  v_period     text;
  v_changed    text;
  -- fields whose value may not change on a posted document (identity + money)
  v_immutable constant text[] := array[
    'date','invoiceNumber','returnNumber','paymentNumber','receiptNumber',
    'transactionNumber','expenseNumber','custodyNumber','countNumber',
    'shipmentNumber','adjustmentNumber','docNumber','distributionNumber',
    'orderNumber','totalAmount','totalAmountEGP','subtotal','vatAmount',
    'customerId','supplierId','itemId','accountId','warehouseId'];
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
        'collection', v_coll,
        'messageAr', 'دورك الحالي مش مسموح له بالوصول لبيانات «'
                     || public.erp_module_label(v_coll) || '»');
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

    select r.version, r.data into v_cur, v_old
      from public.erp_records r
     where r.collection = v_coll and r.id = v_id;
    v_found := found;
    if not v_found then
      v_old := null;
    end if;
    v_old_status := v_old ->> 'status';

    -- ---------------------------------------------------------------------
    -- YZ-SEC (006): operation-level permissions, posted-document protection
    -- and closed-period lock. Admin (the owner) keeps full access; every other
    -- role is judged on the server, from erp_role_scope — not by the browser.
    -- ---------------------------------------------------------------------
    if not v_is_admin then
      v_action := case
                    when v_op = 'delete' then 'delete'
                    when not v_found then 'create'
                    when coalesce(v_data ->> 'status', '') = 'cancelled'
                         and coalesce(v_old_status, '') <> 'cancelled' then 'cancel'
                    when coalesce(v_data ->> 'status', '') = 'posted'
                         and coalesce(v_old_status, '') <> 'posted' then 'post'
                    else 'edit'
                  end;

      if not public.erp_can_action(v_coll, v_action) then
        return jsonb_build_object(
          'status', 'forbidden', 'reason', 'action_not_permitted',
          'collection', v_coll, 'action', v_action,
          'messageAr', public.erp_denied_message(v_coll, v_action));
      end if;

      -- A posted document may not be deleted, and its identity/money fields may
      -- not be rewritten in place: the app's own path is cancel + reissue.
      if v_found and v_old_status = 'posted' then
        if v_op = 'delete' then
          return jsonb_build_object(
            'status', 'forbidden', 'reason', 'posted_no_delete',
            'collection', v_coll, 'id', v_id,
            'messageAr', 'المستند مرحّل — لازم يتلغي الأول، مش ينمسح');
        end if;
        if v_op = 'upsert' and coalesce(v_data ->> 'status', '') = 'posted' then
          v_changed := null;
          foreach v_field in array v_immutable loop
            if (v_old ->> v_field) is distinct from (v_data ->> v_field) then
              v_changed := coalesce(v_changed || '، ', '') || v_field;
            end if;
          end loop;
          if v_changed is not null then
            return jsonb_build_object(
              'status', 'forbidden', 'reason', 'posted_immutable',
              'collection', v_coll, 'id', v_id, 'fields', v_changed,
              'messageAr', 'مش مسموح بتعديل (' || v_changed
                           || ') في مستند مرحّل — اعمل إلغاء وأعد الإصدار');
          end if;
        end if;
      end if;

      -- Nothing may be written into a closed accounting period.
      if exists (select 1 from public.erp_collection_module cm
                  where cm.collection = v_coll and cm.is_dated) then
        v_date := coalesce(nullif(v_data ->> 'date', ''), v_old ->> 'date');
        if v_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
          v_period := public.erp_period_closed_on(v_date::date);
          if v_period is not null then
            return jsonb_build_object(
              'status', 'forbidden', 'reason', 'period_closed',
              'collection', v_coll, 'id', v_id, 'period', v_period,
              'messageAr', 'الفترة المحاسبية «' || v_period
                           || '» مقفولة — مش مسموح بالحفظ فيها');
          end if;
        end if;
      end if;
    end if;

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


-- ---------------------------------------------------------------------------
-- 7) Append-only audit log (the client can never write, edit or delete it)
-- ---------------------------------------------------------------------------
create table if not exists public.erp_audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor       uuid,
  actor_email text,
  collection  text not null,
  record_id   text not null,
  op          text not null,
  version     bigint,
  old_data    jsonb,
  new_data    jsonb
);
create index if not exists erp_audit_log_record_idx on public.erp_audit_log (collection, record_id);
create index if not exists erp_audit_log_at_idx on public.erp_audit_log (at desc);

alter table public.erp_audit_log enable row level security;
-- No policies and no grants: only the service role (SQL console / owner) reads it.
revoke all on table public.erp_audit_log from anon, authenticated;

create or replace function public.erp_audit_records()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            new.collection, new.id, 'insert', new.version, null, to_jsonb(new));
  elsif tg_op = 'UPDATE' then
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            new.collection, new.id, 'update', new.version, to_jsonb(old), to_jsonb(new));
  else
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            old.collection, old.id, 'delete', old.version, to_jsonb(old), null);
  end if;
  return null;
end;
$$;

drop trigger if exists erp_records_audit on public.erp_records;
create trigger erp_records_audit
  after insert or update or delete on public.erp_records
  for each row execute function public.erp_audit_records();

-- Membership changes (who made whom an admin) are evidence too.
create or replace function public.erp_audit_members()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            '__members', new.user_id::text, 'insert', null, null, to_jsonb(new));
  elsif tg_op = 'UPDATE' then
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            '__members', new.user_id::text, 'update', null, to_jsonb(old), to_jsonb(new));
  else
    insert into public.erp_audit_log
      (actor, actor_email, collection, record_id, op, version, old_data, new_data)
    values ((select auth.uid()), (select auth.jwt() ->> 'email'),
            '__members', old.user_id::text, 'delete', null, to_jsonb(old), null);
  end if;
  return null;
end;
$$;

drop trigger if exists erp_members_audit on public.erp_members;
create trigger erp_members_audit
  after insert or update or delete on public.erp_members
  for each row execute function public.erp_audit_members();

-- ---------------------------------------------------------------------------
-- 8) Backfill: give every member its real role
--    'staff' → the role of the matching ERP user record (by email), else Viewer
--    'accountant' / 'warehouse' (old coarse names) → their real equivalents
-- ---------------------------------------------------------------------------
update public.erp_members m
   set role = case u.data ->> 'role'
                when 'Super Admin'          then 'admin'
                when 'General Manager'      then 'General Manager'
                when 'Chief Accountant'     then 'Chief Accountant'
                when 'Accountant'           then 'Accountant'
                when 'Cost Accountant'      then 'Cost Accountant'
                when 'Warehouse Manager'    then 'Warehouse Manager'
                when 'Warehouse Employee'   then 'Warehouse Employee'
                when 'Sales Manager'        then 'Sales Manager'
                when 'Sales Representative' then 'Sales Representative'
                when 'Purchasing Manager'   then 'Purchasing Manager'
                when 'Production Manager'   then 'Production Manager'
                when 'Treasury Accountant'  then 'Treasury Accountant'
                when 'Viewer'               then 'Viewer'
                else 'Viewer'
              end
  from public.erp_records u
 where u.collection = 'users'
   and lower(coalesce(u.data ->> 'email', '')) = lower(coalesce(m.note, ''))
   and lower(coalesce(u.data ->> 'email', '')) <> ''
   and m.role = 'staff';

-- Anyone still on 'staff' (no matching ERP user) gets the safe read-only role.
update public.erp_members set role = 'Viewer' where role = 'staff';

update public.erp_members set role = 'Accountant'        where role = 'accountant';
update public.erp_members set role = 'Warehouse Manager' where role = 'warehouse';

-- ---------------------------------------------------------------------------
-- 9) Sanity check: refuse to commit if a synced collection has no module
--    mapping (that would silently lock the app out of a whole screen).
-- ---------------------------------------------------------------------------
do $$
declare
  v_missing text;
begin
  select string_agg(c, ', ') into v_missing
    from (values
      ('warehouses'),('branches'),('items'),('units'),('unitConversions'),
      ('batches'),('inventoryTransactions'),('inventoryCounts'),('inventoryCountLines'),
      ('custodyMovements'),('boms'),('bomLines'),('productionOrders'),
      ('productionConsumptions'),('productionWastes'),('qualityInspections'),
      ('standardCostRates'),('salesInvoices'),('salesInvoiceLines'),('salesReturns'),
      ('salesReturnLines'),('scrapSales'),('payments'),('paymentAllocations'),
      ('purchaseInvoices'),('purchaseInvoiceLines'),('purchaseReturns'),
      ('purchaseReturnLines'),('customers'),('suppliers'),('salesReps'),
      ('representativeCustodies'),('exportShipments'),('treasuryTransactions'),
      ('bankAccounts'),('bankTransactions'),('cheques'),('expenses'),
      ('payrollDistributions'),('withholdingAdjustments'),('accounts'),
      ('journalEntries'),('accountingPeriods'),('costCenters'),('forecasts'),
      ('fxRates'),('users'),('auditLogs'),('__singletons')
    ) as t(c)
   where not exists (
     select 1 from public.erp_collection_module m where m.collection = t.c
   );
  if v_missing is not null then
    raise exception 'YZ-SEC 006: collections without a module mapping: %', v_missing;
  end if;
end $$;

commit;
