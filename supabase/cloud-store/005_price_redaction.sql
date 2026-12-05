-- 005_price_redaction.sql
-- YZ-53 (بند 19/20) — قرار المستخدم: منع أسعار التكلفة من الوصول لأمين المخزن
-- من السيرفر، مش من الشاشة.
--
-- ليه: البيانات بتوصل للمتصفح كاملة (erp_load_page / erp_changes_since بترجّع
-- data كاملة لكل مجموعة), فأي إخفاء في الواجهة أو في الخدمة شكلي — أمين المخزن
-- يقدر يقرأ التكلفة من الشبكة أو من الـ snapshot في المتصفح.
--
-- الحل: الدالتين بقوا بيمرّروا data على erp_redact_prices() قبل ما ترجع، والدالة
-- دي بتصفّر حقول التكلفة لمجموعة الدور 'warehouse' بس. الكميات والحركات
-- والمستندات كلها بتفضل زي ما هي — اللي بيتصفّر هو المال: التكلفة والقيمة.
--
-- ملاحظات تشغيل:
--   * الملف idempotent (create or replace) — يتشغّل بعد 001 في أي وقت.
--   * الحجب على القراءة بس. الكتابة (erp_apply_changes) زي ما هي: أمين المخزن
--     بيسجّل حركات بتكلفتها الحقيقية، والسيرفر بيحتفظ بها كاملة — هو بس مش
--     بيقراها تاني.
--   * الحقول بتتصفّر (0) مش بتتشال، عشان أي حساب في المتصفح ما يطلعش NaN.

create or replace function public.erp_prices_hidden()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(public.erp_role() = 'warehouse', false);
$$;

create or replace function public.erp_price_fields()
returns jsonb
language sql
immutable
as $$
  select jsonb_build_object(
    'items',                  '["standardCost"]'::jsonb,
    'batches',                '["unitCost"]'::jsonb,
    'inventoryTransactions',  '["unitCost","totalCost"]'::jsonb,
    'salesInvoiceLines',      '["unitCost"]'::jsonb,
    'salesInvoices',          '["cogsTotal"]'::jsonb,
    'purchaseInvoices',       '["subtotal","vatAmount","totalAmount","totalAmountEGP"]'::jsonb,
    'purchaseInvoiceLines',   '["unitPrice","netTotal","vatAmount"]'::jsonb,
    'purchaseReturns',        '["totalAmount","totalVat","totalAmountEGP"]'::jsonb,
    'purchaseReturnLines',    '["unitPrice"]'::jsonb,
    'scrapSales',             '["unitPrice","totalValue"]'::jsonb,
    'inventoryCounts',        '["varianceValue"]'::jsonb
  );
$$;

create or replace function public.erp_redact_prices(p_collection text, p_data jsonb)
returns jsonb
language plpgsql
stable
as $$
declare
  v_fields jsonb;
  v_field  text;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    return p_data;
  end if;
  if not public.erp_prices_hidden() then
    return p_data;
  end if;

  v_fields := public.erp_price_fields() -> p_collection;
  if v_fields is null then
    return p_data;
  end if;

  for v_field in select jsonb_array_elements_text(v_fields) loop
    if p_data ? v_field then
      p_data := jsonb_set(p_data, array[v_field], '0'::jsonb, true);
    end if;
  end loop;

  return p_data;
end;
$$;

create or replace function public.erp_load_page(
  p_after_collection text   default '',
  p_after_ord        bigint default 0,
  p_limit            int    default 1000
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows jsonb;
  v_n    int;
  v_lim  int := greatest(1, least(coalesce(p_limit, 1000), 5000));
begin
  if not public.erp_is_member() then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'collection', t.collection, 'id', t.id, 'version', t.version,
           'ord', t.ord, 'data', public.erp_redact_prices(t.collection, t.data)
         ) order by t.collection, t.ord), '[]'::jsonb),
         count(*)
    into v_rows, v_n
    from (
      select r.collection, r.id, r.version, r.ord, r.data
        from public.erp_records r
       where public.erp_can(r.collection)
         and (r.collection, r.ord) > (coalesce(p_after_collection, ''), coalesce(p_after_ord, 0))
       order by r.collection, r.ord
       limit v_lim
    ) t;

  if v_n = 0 then
    return jsonb_build_object('status', 'ok', 'rows', '[]'::jsonb, 'done', true);
  end if;

  return jsonb_build_object(
    'status', 'ok', 'rows', v_rows, 'done', v_n < v_lim,
    'next', jsonb_build_object(
      'collection', (v_rows -> (v_n - 1)) ->> 'collection',
      'ord', ((v_rows -> (v_n - 1)) ->> 'ord')::bigint)
  );
end;
$$;

create or replace function public.erp_changes_since(
  p_after bigint,
  p_limit int default 500
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_head bigint;
  v_min  bigint;
  v_lim  int := greatest(1, least(coalesce(p_limit, 500), 2000));
  v_rows jsonb;
  v_last bigint;
begin
  if not public.erp_is_member() then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select coalesce(max(seq), 0), min(seq) into v_head, v_min from public.erp_changes;
  p_after := coalesce(p_after, 0);

  if p_after > v_head or (v_min is not null and p_after > 0 and p_after < v_min - 1) then
    return jsonb_build_object('status', 'reset', 'head', v_head);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'seq', c.seq, 'collection', c.collection, 'id', c.id,
           'op', case when c.op = 'delete' or r.id is null then 'delete' else 'upsert' end,
           'version', coalesce(r.version, c.version),
           'ord', r.ord,
           'data', public.erp_redact_prices(c.collection, r.data)
         ) order by c.seq), '[]'::jsonb),
         max(c.seq)
    into v_rows, v_last
    from (
      select * from public.erp_changes
       where seq > p_after and public.erp_can(collection)
       order by seq limit v_lim
    ) c
    left join public.erp_records r on r.collection = c.collection and r.id = c.id;

  -- نفس منطق 001 بالحرف: 'more' بيبص على التغييرات اللي الدور ده شايفها بس،
  -- ولما مفيش حاجة ظاهرة بيقفز للمؤشر لآخر السيرفر.
  if exists (
       select 1 from public.erp_changes c2
        where c2.seq > coalesce(v_last, p_after) and public.erp_can(c2.collection)
     ) then
    return jsonb_build_object(
      'status', 'ok', 'head', v_head, 'changes', v_rows,
      'last', coalesce(v_last, p_after), 'more', true);
  end if;
  return jsonb_build_object(
    'status', 'ok', 'head', v_head, 'changes', v_rows,
    'last', greatest(coalesce(v_last, p_after), v_head), 'more', false);
end;
$$;

grant execute on function public.erp_prices_hidden() to authenticated;
grant execute on function public.erp_price_fields() to authenticated;
grant execute on function public.erp_redact_prices(text, jsonb) to authenticated;
