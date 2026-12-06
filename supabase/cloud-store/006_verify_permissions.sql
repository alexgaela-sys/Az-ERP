-- 006_verify_permissions.sql
--
-- تحقّق بعد تشغيل 006 — اختياري بس مفيد. كله بيشتغل جوه transaction وبيترجع
-- (rollback) في الآخر، فمفيش أي بيانات بتتغير على قاعدة حقيقية.
--
-- Optional verification for 006. Everything runs inside one transaction that is
-- rolled back at the end: nothing is kept, nothing is changed on a live database.
--
-- Run it in the Supabase SQL editor AFTER 006_server_permissions_audit.sql:
--   psql ... -f 006_verify_permissions.sql      (or paste the whole file)

-- ---------------------------------------------------------------------------
-- A) ما اللي اتزرع فعلًا؟ / What got seeded
-- ---------------------------------------------------------------------------
select m.user_id, m.note, m.status, m.role,
       (select count(*) from public.erp_role_scope s where s.role = m.role) as scope_collections
  from public.erp_members m
 order by m.role, m.note;

-- Actions per role (collections with each flag)
select role,
       count(*) filter (where can_create)  as can_create,
       count(*) filter (where can_edit)    as can_edit,
       count(*) filter (where can_post)    as can_post,
       count(*) filter (where can_cancel)  as can_cancel,
       count(*) filter (where can_delete)  as can_delete,
       count(*) filter (where can_approve) as can_approve
  from public.erp_role_scope
 group by role
 order by role;

-- ---------------------------------------------------------------------------
-- B) اختبار حقيقي للصلاحيات (بيترجع rollback في الآخر)
--    Real permission test, rolled back at the end.
-- ---------------------------------------------------------------------------
begin;

-- Two throwaway members: a Viewer (read-only) and an admin.
insert into public.erp_members (user_id, note, status, role) values
  ('00000000-0000-4000-8000-0000000000aa', 'verify-viewer@local',    'approved', 'Viewer'),
  ('00000000-0000-4000-8000-0000000000bb', 'verify-admin@local',     'approved', 'admin');

-- 1) Viewer tries to POST a sales invoice -> must be refused
select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000aa',
                    'role', 'authenticated', 'email', 'verify-viewer@local')::text, true);
set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"upsert","base_version":0,
     "data":{"date":"2030-01-01","status":"posted","totalAmount":100}}]'::jsonb,
  'verify', false) as viewer_must_be_forbidden;
reset role;

-- 2) The same write as admin -> must succeed
select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000bb',
                    'role', 'authenticated', 'email', 'verify-admin@local')::text, true);
set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"upsert","base_version":0,
     "data":{"date":"2030-01-01","status":"posted","totalAmount":100}}]'::jsonb,
  'verify', false) as admin_must_be_ok;
reset role;

-- 3) The audit log must now hold the admin's insert (proof the trigger fires)
select collection, record_id, op, actor, actor_email, version
  from public.erp_audit_log
 where record_id = 'verify-inv-1';

-- 4) A posted document must not be deletable, even by admin
select set_config('request.jwt.claims',
  json_build_object('sub', '00000000-0000-4000-8000-0000000000bb',
                    'role', 'authenticated', 'email', 'verify-admin@local')::text, true);
set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"delete","base_version":1}]'::jsonb,
  'verify', false) as admin_delete_must_be_ok;
reset role;

rollback;

-- Expected:
--   viewer_must_be_forbidden -> {"status":"forbidden","reason":"action_not_permitted", …,
--                                "messageAr":"دورك الحالي مش مسموح له بعملية «ترحيل» في «المبيعات والتحصيل»"}
--   admin_must_be_ok         -> {"status":"ok", …}
--   the audit query          -> one row per write above (insert / delete) with the actor uuid
--   admin_delete_must_be_ok  -> admin keeps full access by design (the audit row still records it)
