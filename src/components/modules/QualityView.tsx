import React, { useState } from 'react';
import { 
  ShieldCheck, Plus, CheckCircle2, XCircle, 
  AlertTriangle, Filter, Search, Clock, Settings2
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { useDbVersion } from '../../hooks/useDbVersion';
import { AuthService } from '../../services/auth';
import { AuthorizationService } from '../../services/authorization';
import { WorkflowService } from '../../services/workflows';
import { SettingsService } from '../../services/settings';
import { InventoryEngine } from '../../services/inventory';
import { QualityResult, QualityDestination, ItemType, Batch } from '../../types/erp';

export const QualityView: React.FC = () => {
  const db = erpDb.getSnapshot();
  // erpDb.mutate edits the snapshot in place, so the screen must re-render on
  // every write — otherwise a batch that was just inspected stays in «مفتوح».
  useDbVersion();
  const [showAddModal, setShowAddModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  /** YZ-58 — «مفتوح» = تشغيلات مستنية فحص جودة (أو مرفوضة ولسه محتاجة تسوية). */
  const [tab, setTab] = useState<'open' | 'records'>('open');
  const [openItemFilter, setOpenItemFilter] = useState('');
  const [openWhFilter, setOpenWhFilter] = useState('');
  const [openMinDays, setOpenMinDays] = useState('');
  /** YZ-60 — نوع الفحص: استلام خامة / إنتاج تام. */
  const [openKind, setOpenKind] = useState('');
  const [showQcSettings, setShowQcSettings] = useState(false);
  const [qcTypes, setQcTypes] = useState<ItemType[]>(() => SettingsService.getQcRequiredItemTypes());

  // Form State
  const [documentType, setDocumentType] = useState<'purchase_receipt' | 'production_output' | 'sales_return'>('production_output');
  const [sourceWh, setSourceWh] = useState('wh-local');
  const [documentNumber, setDocumentNumber] = useState('');
  const [itemId, setItemId] = useState('');
  const [batchNumber, setBatchNumber] = useState('');
  const [inspectedQty, setInspectedQty] = useState(100);
  // BUG-4 fix: the inspector printed on the report and written to the audit log
  // is the person actually signed in. It used to be a hard-coded
  // "م. طارق كمال (مراقب الجودة)" whatever user issued the inspection.
  const currentUser = AuthService.getCurrentSession()?.user;
  const inspectorName = currentUser?.name || currentUser?.username || '';
  const [result, setResult] = useState<QualityResult>('passed');
  const [destination, setDestination] = useState<QualityDestination>('saleable');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');

  const items = db.items;
  const whMap = new Map(db.warehouses.map(w => [w.id, w.nameAr]));
  // BUG-3 fix: the batch is picked from the REAL batches of the chosen item in
  // the source warehouse instead of a hand-typed number that never matched any
  // batch (which is why a rejected inspection could not be issued to scrap).
  const availableBatches = db.batches.filter(
    b => b.itemId === itemId && b.warehouseId === sourceWh && (b.quantity || 0) > 0
  );

  const handleOpenAdd = () => {
    const firstItem = items.find(i => documentType === 'purchase_receipt' ? i.itemType !== 'finished_product' : i.itemType === 'finished_product') || items[0];
    if (firstItem) setItemId(firstItem.id);
    const openWh = documentType === 'purchase_receipt' ? 'wh-raw' : 'wh-local';
    setSourceWh(openWh);
    setDocumentNumber(`DOC-${Date.now().toString().slice(-4)}`);
    const firstBatch = db.batches.find(
      b => b.itemId === (firstItem?.id || '') && b.warehouseId === openWh && (b.quantity || 0) > 0
    );
    setBatchNumber(firstBatch?.batchNumber || '');
    setReason('');
    setNotes('');
    setShowAddModal(true);
  };

  const handleSaveInspection = () => {
    if (!itemId) {
      alert('يرجى اختيار الصنف');
      return;
    }
    if (!documentNumber.trim()) {
      alert('يرجى إدخال رقم المستند المرجعي');
      return;
    }

    // Routing-enabled inspection: rejected/conditional quantities physically move out of
    // saleable inventory to the destination warehouse with an accounting reclassification.
    const res = WorkflowService.recordQualityInspectionWithRouting({
      documentType,
      documentNumber: documentNumber.trim(),
      itemId,
      batchNumber,
      inspectedQuantity: Number(inspectedQty),
      date: new Date().toISOString().split('T')[0],
      inspectorName,
      userId: currentUser?.id,
      userName: currentUser?.name || currentUser?.username,
      result,
      destination,
      sourceWarehouseId: sourceWh,
      reason: reason.trim() || undefined,
      notes: notes.trim() || undefined,
    });

    if (!res.success) {
      alert(res.error || 'خطأ في حفظ الفحص');
      return;
    }

    setShowAddModal(false);
  };

  /**
   * YZ-58 — the QC gate's work list: every batch that is still awaiting an
   * approved inspection ('pending') or was rejected and still sits in stock.
   * Only the item categories in the QC setting are gated, so raw materials never
   * show up here.
   */
  const qcRequiredTypes = SettingsService.getQcRequiredItemTypes();
  const daysWaiting = (productionDate: string) => {
    const start = new Date(String(productionDate || '').slice(0, 10)).getTime();
    if (!Number.isFinite(start)) return 0;
    return Math.max(0, Math.floor((Date.now() - start) / 86400000));
  };
  // A batch already routed to the damaged/scrap warehouse has been dealt with —
  // it is not part of the QC work list any more (it can only leave through an
  // inspection or a write-off).
  const quarantineWarehouseIds = db.warehouses
    .filter(w => w.type === 'damaged' || w.type === 'scrap')
    .map(w => w.id);
  const openBatches = db.batches
    .filter(b => (b.quantity || 0) > 0)
    .filter(b => !quarantineWarehouseIds.includes(b.warehouseId))
    .filter(b => b.qualityStatus === 'pending' || b.qualityStatus === 'rejected')
    .filter(b => InventoryEngine.requiresQualityInspection(items.find(i => i.id === b.itemId)))
    .map(b => ({
      batch: b as Batch,
      itemNameAr: items.find(i => i.id === b.itemId)?.nameAr || b.itemId,
      warehouseNameAr: whMap.get(b.warehouseId) || b.warehouseId,
      days: daysWaiting(b.productionDate),
      kind: b.originMovementType === 'purchase_receipt' ? 'استلام خامة'
        : b.originMovementType === 'production_output' ? 'إنتاج تام'
        : 'أخرى',
    }))
    .filter(r => (openKind ? r.kind === openKind : true))
    .filter(r => (openItemFilter ? r.batch.itemId === openItemFilter : true))
    .filter(r => (openWhFilter ? r.batch.warehouseId === openWhFilter : true))
    .filter(r => (openMinDays.trim() ? r.days >= Number(openMinDays) : true))
    .sort((a, b) => b.days - a.days);

  const openTotalCount = db.batches
    .filter(b => (b.quantity || 0) > 0 && !quarantineWarehouseIds.includes(b.warehouseId)
      && (b.qualityStatus === 'pending' || b.qualityStatus === 'rejected'))
    .filter(b => InventoryEngine.requiresQualityInspection(items.find(i => i.id === b.itemId)))
    .length;

  /** Managers only: quality:approve governs both the QC setting and the override. */
  const canApproveQc = AuthorizationService.enforce('quality', 'approve').allowed;

  /** Open the inspection form pre-filled from a real awaiting batch. */
  const handleOpenAddFor = (b: Batch) => {
    setDocumentType(b.originMovementType === 'purchase_receipt' ? 'purchase_receipt' : 'production_output');
    setSourceWh(b.warehouseId);
    setItemId(b.itemId);
    setBatchNumber(b.batchNumber);
    setInspectedQty(b.quantity);
    // The reference document IS the production batch number, so the inspection
    // stays traceable to the production order that created the stock.
    setDocumentNumber(b.batchNumber);
    setResult('passed');
    setDestination('saleable');
    setReason('');
    setNotes('');
    setShowAddModal(true);
  };

  const handleSaveQcSettings = () => {
    const res = SettingsService.setQcRequiredItemTypes({
      itemTypes: qcTypes,
      userId: currentUser?.id,
      userName: currentUser?.name || currentUser?.username,
    });
    if (!res.success) {
      alert(res.error || 'تعذر حفظ إعداد فحص الجودة');
      return;
    }
    setQcTypes(res.value || qcTypes);
    alert('تم حفظ أنواع الأصناف التي تحتاج فحص جودة معتمد قبل الخروج من المخزن');
  };

  const itemTypeLabels: Array<{ type: ItemType; label: string }> = [
    { type: 'finished_product', label: 'منتج تام' },
    { type: 'raw_material', label: 'خامات' },
    { type: 'packaging_material', label: 'مواد تعبئة' },
    { type: 'recyclable', label: 'قابل لإعادة التدوير' },
    { type: 'damaged', label: 'توالف ومعيب' },
    { type: 'scrap', label: 'هالك / سكراب' },
  ];

  const destinationNameMap: Record<QualityDestination, string> = {
    saleable: 'مستودع المنتج الصالح للبيع (WH-02)',
    raw_materials: 'مستودع الخامات ومواد التعبئة (WH-01)',
    damaged: 'مستودع التوالف والمعيب (WH-04)',
    scrap: 'مستودع الهالك / السكراب (WH-05)',
    recycling: 'إعادة تدوير (يعاد لمستودع الخامات)',
  };

  const filteredInspections = db.qualityInspections.filter(i => {
    const itm = items.find(x => x.id === i.itemId);
    const text = `${i.documentNumber} ${i.batchNumber} ${itm?.nameAr || ''}`.toLowerCase();
    return text.includes(searchQuery.toLowerCase());
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة ومراقبة الجودة (Quality Inspection)</h2>
          <p className="text-xs text-slate-500 mt-1">
            فحص الخامات الواردة، مخرجات خطوط الإنتاج، وتحديد وجهة المعيب والتوالف والهالك
          </p>
        </div>

        <button
          onClick={handleOpenAdd}
          className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition"
        >
          <Plus className="w-4 h-4" />
          <span>تسجيل محضر فحص جودة</span>
        </button>
      </div>

      {/* YZ-58 — tabs: open QC work list / the inspection records */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setTab('open')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            tab === 'open' ? 'bg-slate-900 text-white shadow-md' : 'bg-white text-slate-700 border border-slate-200'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <Clock className="w-4 h-4" />
            مفتوح — تشغيلات مستنية فحص
            <span className={`px-2 py-0.5 rounded-full text-[10px] ${openTotalCount > 0 ? 'bg-rose-500 text-white' : 'bg-emerald-100 text-emerald-800'}`}>
              {openTotalCount}
            </span>
          </span>
        </button>
        <button
          onClick={() => setTab('records')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
            tab === 'records' ? 'bg-slate-900 text-white shadow-md' : 'bg-white text-slate-700 border border-slate-200'
          }`}
        >
          محاضر الفحص المسجلة
        </button>
        {canApproveQc && (
          <button
            onClick={() => setShowQcSettings(v => !v)}
            className="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-xs font-bold inline-flex items-center gap-2"
          >
            <Settings2 className="w-4 h-4" />
            إعداد الفحص الإلزامي
          </button>
        )}
      </div>

      {/* YZ-58 — which item categories the gate covers (managers only) */}
      {canApproveQc && showQcSettings && (
        <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
          <div>
            <h3 className="font-bold text-xs text-slate-800">أنواع الأصناف التي تحتاج فحص جودة معتمد قبل الخروج من المخزن</h3>
            <p className="text-[11px] text-slate-500 mt-1">
              الأنواع المختارة هنا هي الافتراضي لكل صنف جديد. العلم الفعلي على مستوى الصنف نفسه من بطاقة الصنف
              («يتطلب فحص جودة عند الاستلام»)، فتغييره لصنف معيّن بيلغي هذا الافتراضي له. أي صنف عليه العلم بيتولد رصيده
              «مفتوح» وممنوع من البيع/الاستهلاك/التحويل/التصدير لحد ما يتسجل محضر فحص معتمد.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            {itemTypeLabels.map(t => (
              <label key={t.type} className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
                <input
                  type="checkbox"
                  checked={qcTypes.includes(t.type)}
                  onChange={(e) => setQcTypes(prev => e.target.checked ? [...prev, t.type] : prev.filter(x => x !== t.type))}
                />
                {t.label}
              </label>
            ))}
          </div>
          <button
            onClick={handleSaveQcSettings}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs"
          >
            حفظ إعداد الفحص الإلزامي
          </button>
        </div>
      )}

      {/* YZ-58 — the «مفتوح» tab: batches awaiting an approved inspection */}
      {tab === 'open' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap justify-between items-center gap-3">
            <h3 className="font-bold text-xs text-slate-800">تشغيلات إنتاج مفتوحة — مستنية اعتماد فحص الجودة</h3>
            <span className="text-xs text-slate-500 font-semibold">
              إجمالي المفتوح: <span className="font-bold text-slate-900">{openTotalCount}</span>
              {' '}— المعروض: <span className="font-bold text-slate-900">{openBatches.length}</span>
            </span>
          </div>

          <div className="p-3 border-b border-slate-200 grid grid-cols-1 sm:grid-cols-4 gap-2 bg-white">
            <select
              value={openKind}
              onChange={(e) => setOpenKind(e.target.value)}
              className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
            >
              <option value="">كل أنواع الفحص</option>
              <option value="إنتاج تام">إنتاج تام</option>
              <option value="استلام خامة">استلام خامة</option>
              <option value="أخرى">أخرى</option>
            </select>
            <select
              value={openItemFilter}
              onChange={(e) => setOpenItemFilter(e.target.value)}
              className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
            >
              <option value="">كل الأصناف</option>
              {items.filter(i => InventoryEngine.requiresQualityInspection(i)).map(i => (
                <option key={i.id} value={i.id}>{i.nameAr} [{i.code}]</option>
              ))}
            </select>
            <select
              value={openWhFilter}
              onChange={(e) => setOpenWhFilter(e.target.value)}
              className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
            >
              <option value="">كل المخازن</option>
              {db.warehouses.map(w => (
                <option key={w.id} value={w.id}>{w.nameAr}</option>
              ))}
            </select>
            <input
              type="number"
              min="0"
              value={openMinDays}
              onChange={(e) => setOpenMinDays(e.target.value)}
              placeholder="مستنية فحص من كام يوم أو أكتر"
              className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
            />
          </div>

          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3.5">نوع الفحص</th>
                <th className="p-3.5">الصنف</th>
                <th className="p-3.5">رقم التشغيلة</th>
                <th className="p-3.5">المخزن</th>
                <th className="p-3.5 text-center">الكمية</th>
                <th className="p-3.5 text-center">تاريخ الإنتاج</th>
                <th className="p-3.5 text-center">أيام الانتظار</th>
                <th className="p-3.5 text-center">الحالة</th>
                <th className="p-3.5 text-center">إجراء</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {openBatches.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-400">
                    لا توجد تشغيلات مستنية فحص جودة — كل التشغيلات المعتمدة مفتوحة للبيع
                  </td>
                </tr>
              ) : (
                openBatches.map(r => (
                  <tr key={r.batch.id} className="hover:bg-slate-50">
                    <td className="p-3.5">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        r.kind === 'استلام خامة' ? 'bg-sky-100 text-sky-800' : 'bg-violet-100 text-violet-800'
                      }`}>{r.kind}</span>
                    </td>
                    <td className="p-3.5 font-bold text-slate-800">{r.itemNameAr}</td>
                    <td className="p-3.5 font-mono text-slate-900">{r.batch.batchNumber}</td>
                    <td className="p-3.5 text-slate-700">{r.warehouseNameAr}</td>
                    <td className="p-3.5 text-center font-mono font-bold">{r.batch.quantity}</td>
                    <td className="p-3.5 text-center font-mono text-slate-600">{String(r.batch.productionDate || '').slice(0, 10)}</td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-900">{r.days}</td>
                    <td className="p-3.5 text-center">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        r.batch.qualityStatus === 'rejected' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                      }`}>
                        {r.batch.qualityStatus === 'rejected' ? 'مرفوضة — محتاجة توجيه/تسوية' : 'مستنية فحص'}
                      </span>
                    </td>
                    <td className="p-3.5 text-center">
                      <button
                        onClick={() => handleOpenAddFor(r.batch)}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px]"
                      >
                        تسجيل فحص
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Table */}
      {tab === 'records' && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
          <h3 className="font-bold text-xs text-slate-800">سجل محاضر فحص الجودة وتوجيهات المستودعات</h3>
          <span className="text-xs text-slate-500 font-semibold">
            عدد المحاضر: <span className="font-bold text-slate-900">{filteredInspections.length}</span>
          </span>
        </div>

        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-3.5">نوع المستند</th>
              <th className="p-3.5">رقم المستند</th>
              <th className="p-3.5">الصنف</th>
              <th className="p-3.5">رقم التشغيلة</th>
              <th className="p-3.5 text-center">الكمية المفحوصة</th>
              <th className="p-3.5 text-center">النتيجة</th>
              <th className="p-3.5">التوجيه المخزني المعتمد</th>
              <th className="p-3.5">الفاحص المعتمد</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredInspections.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-12 text-center text-slate-400">
                  لا توجد محاضر فحص جودة مسجلة حالياً
                </td>
              </tr>
            ) : (
              filteredInspections.map(qi => {
                const itm = items.find(i => i.id === qi.itemId);
                return (
                  <tr key={qi.id} className="hover:bg-slate-50">
                    <td className="p-3.5 text-slate-700">
                      {qi.documentType === 'purchase_receipt' ? 'استلام خامات' : qi.documentType === 'production_output' ? 'إنتاج مصنع' : 'مرتجع مبيعات'}
                    </td>
                    <td className="p-3.5 font-mono font-bold text-slate-900">{qi.documentNumber}</td>
                    <td className="p-3.5 font-bold text-slate-800">{itm?.nameAr || qi.itemId}</td>
                    <td className="p-3.5 font-mono text-slate-600">{qi.batchNumber}</td>
                    <td className="p-3.5 text-center font-mono font-bold">{qi.inspectedQuantity}</td>
                    <td className="p-3.5 text-center">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        qi.result === 'passed' ? 'bg-emerald-100 text-emerald-800' : qi.result === 'conditional' ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800'
                      }`}>
                        {qi.result === 'passed' ? 'مطابق / قبول' : qi.result === 'conditional' ? 'قبول مشروط' : 'مرفوض'}
                      </span>
                    </td>
                    <td className="p-3.5 font-semibold text-slate-800">
                      {destinationNameMap[qi.destination] || qi.destination}
                    </td>
                    <td className="p-3.5 text-slate-600">{qi.inspectorName}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      )}

      {/* Add Inspection Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل محضر فحص جودة جديد</h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">نوع المستند المفحوص</label>
                  <select
                    value={documentType}
                    onChange={(e) => {
                      const t = e.target.value as 'purchase_receipt' | 'production_output' | 'sales_return';
                      setDocumentType(t);
                      // the source warehouse follows the document: raw-material receipts sit in the raw warehouse
                      setSourceWh(t === 'purchase_receipt' ? 'wh-raw' : 'wh-local');
                      if (t === 'purchase_receipt') setDestination('raw_materials');
                      else if (destination === 'raw_materials') setDestination('saleable');
                      const first = db.items.find(i => t === 'purchase_receipt' ? i.itemType !== 'finished_product' : i.itemType === 'finished_product');
                      if (first) setItemId(first.id);
                    }}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="production_output">إنتاج خط التصنيع</option>
                    <option value="purchase_receipt">استلام مشتريات خامات</option>
                    <option value="sales_return">مرتجع مبيعات من عميل</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">رقم المستند / التشغيلة</label>
                  <input
                    type="text"
                    value={documentNumber}
                    onChange={(e) => setDocumentNumber(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">مخزن المصدر (الموجود به الكمية المفحوصة)</label>
                <select
                  value={sourceWh}
                  onChange={(e) => setSourceWh(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {db.warehouses.filter(w => w.active !== false).map(w => (
                    <option key={w.id} value={w.id}>{w.nameAr}</option>
                  ))}
                </select>
                <p className="text-[11px] text-slate-500 mt-1">
                  الرصيد المتاح من الصنف المختار بهذا المخزن: <span className="font-mono font-bold">{db.batches.filter(b => b.itemId === itemId && b.warehouseId === sourceWh).reduce((t, b) => t + (Number(b.quantity) || 0), 0)}</span>
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الصنف المراد فحصه</label>
                <select
                  value={itemId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setItemId(id);
                    const firstBatch = db.batches.find(
                      b => b.itemId === id && b.warehouseId === sourceWh && (b.quantity || 0) > 0
                    );
                    setBatchNumber(firstBatch?.batchNumber || '');
                  }}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {items.filter(i => documentType === 'purchase_receipt' ? i.itemType !== 'finished_product' : i.itemType === 'finished_product').map(i => (
                    <option key={i.id} value={i.id}>{i.nameAr} [{i.code}]</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التشغيلة المفحوصة (من المخزن المختار)</label>
                <select
                  value={batchNumber}
                  onChange={(e) => setBatchNumber(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                >
                  <option value="">— بدون تشغيلة (يُصرف FIFO من أقدم تشغيلة) —</option>
                  {availableBatches.map(b => (
                    <option key={b.id} value={b.batchNumber}>
                      {b.batchNumber} — متاح {b.quantity} — تكلفة {b.unitCost}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-slate-500 mt-1">
                  {availableBatches.length === 0
                    ? 'لا توجد تشغيلات بها رصيد لهذا الصنف في هذا المخزن — الفحص سيسجل محضرًا بدون حركة مخزنية.'
                    : `تشغيلات متاحة: ${availableBatches.length} — الرصيد الإجمالي ${availableBatches.reduce((t, b) => t + (b.quantity || 0), 0)}`}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الكمية المفحوصة</label>
                  <input
                    type="number"
                    min="1"
                    value={inspectedQty}
                    onChange={(e) => setInspectedQty(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">نتيجة الفحص</label>
                  <select
                    value={result}
                    onChange={(e) => setResult(e.target.value as any)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
                  >
                    <option value="passed">مطابق للمواصفات القياسية (قبول)</option>
                    <option value="rejected">غير مطابق (رفض)</option>
                    <option value="conditional">قبول مشروط بفرز</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">قرار التوجيه المخزني المعتمد</label>
                <select
                  value={destination}
                  onChange={(e) => setDestination(e.target.value as any)}
                  className="w-full p-2 rounded-xl bg-amber-50 border border-amber-300 text-xs font-bold text-amber-900"
                >
                  <option value="saleable">مستودع المنتج التام الصالح للبيع (WH-02)</option>
                  <option value="raw_materials">مستودع الخامات ومواد التعبئة (WH-01)</option>
                  <option value="damaged">مستودع التوالف والمعيب للعزل (WH-04)</option>
                  <option value="scrap">مستودع الهالك والسكراب للبيع المنفصل (WH-05)</option>
                  <option value="recycling">إعادة تدوير وإرجاع للخامات (WH-01)</option>
                </select>
              </div>

              <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-600">
                المفتش المسجَّل على المحضر وسجل العمليات:{' '}
                <span className="font-bold text-slate-800">{inspectorName || '—'}</span>{' '}
                <span className="text-slate-500">(المستخدم الحالي — غير قابل للتعديل)</span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات وتقرير الفحص الفني</label>
                <input
                  type="text"
                  placeholder="بيان أسباب الرفض أو التوجيه"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveInspection}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                اعتماد محضر الفحص وتوجيه البضاعة
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
