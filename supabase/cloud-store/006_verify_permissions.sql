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
--
--    ملاحظة مهمة: erp_members.user_id عليه FK لـ auth.users، فمينفعش نضيف
--    عضو وهمي بـ uuid مش موجود (هيرجع erp_members_user_id_fkey). الاختبار
--    هنا بيستخدم أول عضو معتمد (المالك) وبيقلّب دوره جوه الترنزاكشن بس،
--    وفي الآخر rollback فمفيش أي تغيير بيتحفظ.
-- ---------------------------------------------------------------------------
begin;

-- العضو اللي هيتاخد للاختبار (المالك لو موجود)
select m.user_id as test_member, m.role as current_role, u.email as test_email
  from public.erp_members m
  join auth.users u on u.id = m.user_id
 where m.status = 'approved'
 order by (m.role = 'admin') desc, m.user_id
 limit 1;

-- 1) العضو بدور Viewer يحاول يضيف فاتورة مبيعات مرحّلة -> لازم يترفض
select set_config('request.jwt.claims', json_build_object(
  'sub',   (select m.user_id::text from public.erp_members m where m.status = 'approved'
             order by (m.role = 'admin') desc, m.user_id limit 1),
  'role',  'authenticated',
  'email', coalesce((select u.email from public.erp_members m join auth.users u on u.id = m.user_id
                      where m.status = 'approved' order by (m.role = 'admin') desc, m.user_id limit 1),
                    'owner@local')
)::text, true);

update public.erp_members set role = 'Viewer'
 where user_id = (select m.user_id from public.erp_members m where m.status = 'approved'
                   order by (m.role = 'admin') desc, m.user_id limit 1);

set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"upsert","base_version":0,
     "data":{"date":"2030-01-01","status":"posted","totalAmount":100}}]'::jsonb,
  'verify', false) as viewer_must_be_forbidden;
reset role;

-- 2) نفس الكتابة بدور admin -> لازم تنجح
update public.erp_members set role = 'admin'
 where user_id = (select m.user_id from public.erp_members m where m.status = 'approved'
                   order by (m.role = 'admin') desc, m.user_id limit 1);

set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"upsert","base_version":0,
     "data":{"date":"2030-01-01","status":"posted","totalAmount":100}}]'::jsonb,
  'verify', false) as admin_must_be_ok;
reset role;

-- 3) سجل التدقيق لازم يكون فيه صف للعملية اللي فاتت (إثبات إن الـ trigger بيشتغل)
select collection, record_id, op, actor, actor_email, version
  from public.erp_audit_log
 where record_id = 'verify-inv-1';

-- 4) مسح مستند مرحّل: الأدمن مسموح له بالتصميم الحالي (والسجل بيسجّل العملية)
select set_config('request.jwt.claims', json_build_object(
  'sub',   (select m.user_id::text from public.erp_members m where m.status = 'approved'
             order by (m.role = 'admin') desc, m.user_id limit 1),
  'role',  'authenticated',
  'email', coalesce((select u.email from public.erp_members m join auth.users u on u.id = m.user_id
                      where m.status = 'approved' order by (m.role = 'admin') desc, m.user_id limit 1),
                    'owner@local')
)::text, true);

set local role authenticated;
select public.erp_apply_changes(
  '[{"collection":"salesInvoices","id":"verify-inv-1","op":"delete","base_version":1}]'::jsonb,
  'verify', false) as admin_delete_result;
reset role;

-- 5) إجمالي صفوف سجل التدقيق جوه الترنزاكشن
select count(*) as audit_rows_in_txn from public.erp_audit_log;

rollback;

-- Expected:
--   viewer_must_be_forbidden -> {"status":"forbidden","reason":"action_not_permitted", …,
--                                "messageAr":"دورك الحالي مش مسموح له بعملية «إضافة» في «المبيعات والتحصيل»"}
--   admin_must_be_ok         -> {"status":"ok", …}
--   the audit query          -> one row per write above (insert / delete) with the actor uuid
--   admin_delete_result      -> "ok": admin keeps full access by design (the audit row still records it)
