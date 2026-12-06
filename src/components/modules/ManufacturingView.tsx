import React, { useMemo, useState } from 'react';
import { PromptDialog } from '../PromptDialog';
import { useModuleWriteAccess } from '../../hooks/usePermissions';
import { 
  Factory, Plus, Play, CheckCircle2, AlertCircle, 
  Layers, ChevronRight, Recycle, Trash2, Calendar, PackageOpen,
  FileStack, Pencil, Power, GitBranch, Save
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { ManufacturingEngine } from '../../services/manufacturing';

/** Resolve the selected order's finished product base-unit display name. */
function productionUnitLabel(db: ReturnType<typeof erpDb.getSnapshot>, order: { productId?: string } | null): string {
  if (order?.productId) {
    const itm = db.items.find((i) => i.id === order.productId);
    if (itm?.baseUnitId) {
      const u = db.units.find((u) => u.id === itm.baseUnitId);
      if (u?.nameAr) return u.nameAr;
    }
  }
  return 'قطعة';
}
import { AuthService } from '../../services/auth';
import { PermissionService } from '../../services/permissions';
import { ProductionOrder, ProductionOrderStatus } from '../../types/erp';

export const ManufacturingView: React.FC = () => {
  const db = erpDb.getSnapshot();
  const [showCreateModal, setShowCreateModal] = useState(false);
  // QA-25: UI permission affordance (service authorization stays the real wall).
  const writeAccess = useModuleWriteAccess('manufacturing', 'الإنتاج');
  const [showDailyOutputModal, setShowDailyOutputModal] = useState<ProductionOrder | null>(null);
  const [selectedOrderDetails, setSelectedOrderDetails] = useState<ProductionOrder | null>(null);
  const [activeSection, setActiveSection] = useState<'orders' | 'bom'>('orders');
  const sessionUser = AuthService.getCurrentSession()?.user;
  const actorId = sessionUser?.id || 'usr-admin';
  const actorName = sessionUser?.name || 'مدير الإنتاج';

  // ---------- ITEM 1 — edit planned quantity (before the first issue) ----------
  const [editQtyOrder, setEditQtyOrder] = useState<ProductionOrder | null>(null);
  const [editQtyValue, setEditQtyValue] = useState(0);
  const [editQtyReason, setEditQtyReason] = useState('');
  const [editQtyError, setEditQtyError] = useState<string | null>(null);

  // ---------- ITEM 2 + 8 — staged material issue (requirement / issued / remaining) ----------
  const [issueOrder, setIssueOrder] = useState<ProductionOrder | null>(null);
  const [issueQtyByMaterial, setIssueQtyByMaterial] = useState<Record<string, number>>({});
  const [issueExtras, setIssueExtras] = useState<Array<{
    materialItemId: string; quantity: number;
    issueKind: 'substitute' | 'additional';
    substituteForMaterialItemId: string;
    reason: string;
  }>>([]);
  const [issueReason, setIssueReason] = useState('');
  const [issueError, setIssueError] = useState<string | null>(null);

  // ---------- ITEM 10 — documented raw-material recovery ----------
  const [recoverOrder, setRecoverOrder] = useState<ProductionOrder | null>(null);
  const [recoverLines, setRecoverLines] = useState<Array<{ materialItemId: string; quantity: number }>>([]);
  const [recoverReason, setRecoverReason] = useState('');
  const [recoverError, setRecoverError] = useState<string | null>(null);
  // Partial close of a production order: the reason and the material summary
  // live in one in-app dialog (see handleCloseOrder).
  const [partialClose, setPartialClose] = useState<{
    orderId: string;
    orderNumber: string;
    message: string;
    recon: Array<{ materialItemId: string; itemNameAr: string; remainderQuantity: number }>;
  } | null>(null);
  const [partialError, setPartialError] = useState<string | null>(null);

  // ---------- BOM management (F1) ----------
  const sessionRole = AuthService.getCurrentSession()?.user.role;
  const canEditBom = sessionRole ? PermissionService.canCreate(sessionRole, 'manufacturing') : true;
  const [bomProductId, setBomProductId] = useState('');
  const [bomHeader, setBomHeader] = useState({
    baseQuantity: 1000,
    unitId: 'unit-carton',
    effectiveDate: new Date().toISOString().split('T')[0],
    notes: '',
  });
  const [bomLines, setBomLines] = useState<Array<{
    materialItemId: string; quantityRequired: number; unitId: string; wastePercentage: number;
  }>>([]);
  const [bomError, setBomError] = useState<string | null>(null);
  const [bomNotice, setBomNotice] = useState<string | null>(null);

  // Form State for new production order
  const [productId, setProductId] = useState('');
  const [plannedQty, setPlannedQty] = useState(1000);
  const [targetMarket, setTargetMarket] = useState<'local' | 'export'>('local');
  const [destinationWhId, setDestinationWhId] = useState('wh-local');
  const [expectedDate, setExpectedDate] = useState(new Date().toISOString().split('T')[0]);
  const [orderNotes, setOrderNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Daily output form state
  const [goodQty, setGoodQty] = useState(500);
  const [defectiveQty, setDefectiveQty] = useState(0);
  const [scrapQty, setScrapQty] = useState(0);
  const [defectiveAction, setDefectiveAction] = useState<'to_recycling' | 'to_scrap'>('to_recycling');
  const [wasteReason, setWasteReason] = useState('معيب تغليف مع إعادة تدوير الخلطة');
  const [outputDate, setOutputDate] = useState(new Date().toISOString().split('T')[0]);

  // QA-17: actual conversion-cost capture (standard vs actual = variance).
  const [convOrderId, setConvOrderId] = useState('');
  const [convCostType, setConvCostType] = useState<'direct_labor' | 'electricity' | 'gas' | 'maintenance' | 'supervision' | 'other'>('direct_labor');
  const [convAmount, setConvAmount] = useState(0);
  const [convDate, setConvDate] = useState(new Date().toISOString().split('T')[0]);
  const [convError, setConvError] = useState<string | null>(null);
  const [convNotice, setConvNotice] = useState<string | null>(null);
  const convBreakdown = convOrderId ? ManufacturingEngine.calculateCostBreakdown(convOrderId) : null;

  const handleRecordConversionCost = () => {
    if (!writeAccess.canCreate) { setConvError(writeAccess.createDeniedTitle); return; }
    setConvError(null);
    setConvNotice(null);
    if (!convOrderId) { setConvError('اختر أمر الإنتاج أولاً'); return; }
    const res = ManufacturingEngine.recordConversionCost({
      orderId: convOrderId,
      costType: convCostType,
      amount: Number(convAmount),
      date: convDate,
      userId: 'usr-admin',
      userName: 'مدير الإنتاج',
    });
    if (!res.success) { setConvError(res.error || 'تعذر تسجيل التكلفة التحويلية'); return; }
    setConvNotice('تم تسجيل التكلفة التحويلية الفعلية وربطها بأمر الإنتاج.');
    setConvAmount(0);
  };

  const finishedProducts = db.items.filter(i => i.itemType === 'finished_product' && i.active);
  const allFinishedProducts = db.items.filter(i => i.itemType === 'finished_product');
  const materialItems = db.items.filter(i => i.itemType === 'raw_material' || i.itemType === 'packaging_material');
  const units = db.units || [];

  // Active BOM + full version history for the selected finished product.
  const bomsForProduct = useMemo(
    () => db.boms.filter(b => (b.finishedItemId || b.productId) === bomProductId)
      .sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0)),
    [db.boms, bomProductId]
  );
  const activeBom = bomsForProduct.find(b => b.active) || null;
  const linesFor = (bomId: string) => db.bomLines.filter(l => l.bomId === bomId);

  const loadBomIntoEditor = (bomId: string | null) => {
    setBomError(null);
    setBomNotice(null);
    if (!bomId) {
      setBomHeader({
        baseQuantity: 1000,
        unitId: 'unit-carton',
        effectiveDate: new Date().toISOString().split('T')[0],
        notes: '',
      });
      setBomLines([]);
      return;
    }
    const bom = db.boms.find(b => b.id === bomId);
    if (!bom) return;
    setBomHeader({
      baseQuantity: bom.baseQuantity,
      unitId: bom.unitId,
      effectiveDate: bom.effectiveDate || new Date().toISOString().split('T')[0],
      notes: bom.notes || '',
    });
    setBomLines(linesFor(bomId).map(l => ({
      materialItemId: l.materialItemId,
      quantityRequired: l.quantityRequired,
      unitId: l.unitId,
      wastePercentage: Number(l.wastePercentage) || 0,
    })));
  };

  const handleSelectBomProduct = (productId: string) => {
    setBomProductId(productId);
    const act = db.boms.find(b => (b.finishedItemId || b.productId) === productId && b.active);
    loadBomIntoEditor(act ? act.id : null);
  };

  const handleAddBomLine = () => {
    const first = materialItems[0];
    if (!first) return;
    setBomLines([...bomLines, {
      materialItemId: first.id,
      quantityRequired: 1,
      unitId: first.baseUnitId,
      wastePercentage: 0,
    }]);
  };

  const handleUpdateBomLine = (idx: number, field: string, value: any) => {
    const next = [...bomLines];
    const line = { ...next[idx] };
    if (field === 'materialItemId') {
      const itm = materialItems.find(i => i.id === value);
      if (itm) line.unitId = itm.baseUnitId;
    }
    (line as any)[field] = value;
    next[idx] = line;
    setBomLines(next);
  };

  const handleRemoveBomLine = (idx: number) => setBomLines(bomLines.filter((_, i) => i !== idx));

  const handleSaveBom = () => {
    setBomError(null);
    setBomNotice(null);
    if (!bomProductId) {
      setBomError('يرجى اختيار المنتج التام أولاً');
      return;
    }
    const payloadLines = bomLines.map(l => ({
      materialItemId: l.materialItemId,
      quantityRequired: Number(l.quantityRequired),
      unitId: l.unitId,
      wastePercentage: Number(l.wastePercentage) || undefined,
    }));

    if (activeBom) {
      const res = ManufacturingEngine.updateBom({
        bomId: activeBom.id,
        baseQuantity: Number(bomHeader.baseQuantity),
        unitId: bomHeader.unitId,
        effectiveDate: bomHeader.effectiveDate,
        notes: bomHeader.notes,
        lines: payloadLines,
        userId: 'usr-admin',
        userName: 'مدير الإنتاج',
      });
      if (!res.success) {
        setBomError(res.error || 'تعذر حفظ معادلة التصنيع');
        return;
      }
      setBomNotice('تم تحديث بنود معادلة التصنيع النشطة بنجاح');
      return;
    }

    const res = ManufacturingEngine.createBomVersion({
      finishedItemId: bomProductId,
      baseQuantity: Number(bomHeader.baseQuantity),
      unitId: bomHeader.unitId,
      effectiveDate: bomHeader.effectiveDate,
      notes: bomHeader.notes,
      lines: payloadLines,
      userId: 'usr-admin',
      userName: 'مدير الإنتاج',
    });
    if (!res.success) {
      setBomError(res.error || 'تعذر حفظ معادلة التصنيع');
      return;
    }
    setBomNotice('تم إنشاء معادلة تصنيع جديدة وتفعيلها — يمكنك الآن بناء أمر إنتاج لهذا المنتج');
    // The editor already holds exactly what was saved; the version history below
    // re-renders from the fresh snapshot, so no reload from the stale snapshot here.
  };

  const handleNewBomVersion = () => {
    setBomError(null);
    setBomNotice(null);
    if (!bomProductId) {
      setBomError('يرجى اختيار المنتج التام أولاً');
      return;
    }
    if (bomLines.length === 0) {
      setBomError('يجب تعبئة بنود الخامات قبل إنشاء نسخة جديدة');
      return;
    }
    const res = ManufacturingEngine.createBomVersion({
      finishedItemId: bomProductId,
      baseQuantity: Number(bomHeader.baseQuantity),
      unitId: bomHeader.unitId,
      effectiveDate: bomHeader.effectiveDate || new Date().toISOString().split('T')[0],
      notes: bomHeader.notes,
      lines: bomLines.map(l => ({
        materialItemId: l.materialItemId,
        quantityRequired: Number(l.quantityRequired),
        unitId: l.unitId,
        wastePercentage: Number(l.wastePercentage) || undefined,
      })),
      userId: 'usr-admin',
      userName: 'مدير الإنتاج',
    });
    if (!res.success) {
      setBomError(res.error || 'تعذر إنشاء نسخة جديدة من المعادلة');
      return;
    }
    setBomNotice('تم إنشاء نسخة جديدة وتعطيل النسخة السابقة تلقائياً (نسخة نشطة واحدة فقط لكل منتج)');
  };

  const handleToggleBomActive = (bomId: string, nextActive: boolean) => {
    setBomError(null);
    setBomNotice(null);
    const res = ManufacturingEngine.setBomActive(bomId, nextActive, 'usr-admin', 'مدير الإنتاج');
    if (!res.success) {
      setBomError(res.error || 'تعذر تغيير حالة المعادلة');
      return;
    }
    setBomNotice(nextActive ? 'تم تفعيل المعادلة.' : 'تم إيقاف المعادلة. لن يُسمح ببناء أمر إنتاج بدون معادلة نشطة.');
  };

  const handleOpenCreate = () => {
    if (!writeAccess.canCreate) { alert(writeAccess.createDeniedTitle); return; }
    if (finishedProducts.length > 0) setProductId(finishedProducts[0].id);
    setPlannedQty(1000);
    setTargetMarket('local');
    setDestinationWhId('wh-local');
    setOrderNotes('');
    setFormError(null);
    setShowCreateModal(true);
  };

  const handleSaveOrder = () => {
    setFormError(null);
    // F15: guarded service write. The "active BOM required" rule is enforced
    // inside ManufacturingEngine.createProductionOrder and is not weakened.
    const res = ManufacturingEngine.createProductionOrder({
      productId,
      plannedQuantity: plannedQty,
      targetMarket,
      destinationWarehouseId: destinationWhId,
      expectedCompletionDate: expectedDate,
      notes: orderNotes,
      userId: 'usr-admin',
      userName: 'مدير الإنتاج',
    });
    if (!res.success) {
      setFormError(res.error || 'تعذر إنشاء أمر الإنتاج');
      return;
    }
    setShowCreateModal(false);
  };

  const handleRecordOutput = () => {
    if (!showDailyOutputModal) return;
    const res = ManufacturingEngine.recordDailyProduction({
      orderId: showDailyOutputModal.id,
      goodQuantity: Number(goodQty),
      defectiveQuantity: Number(defectiveQty),
      scrapQuantity: Number(scrapQty),
      defectiveAction,
      wasteReason,
      date: outputDate,
      userId: 'usr-admin',
      userName: 'مدير الإنتاج',
    });

    if (!res.success) {
      alert(res.error || 'حدث خطأ');
      return;
    }

    setShowDailyOutputModal(null);
    if (res.warning) alert('⚠️ ' + res.warning);
  };

  // Issue BOM raw/packaging materials: replaced by the staged issue dialog
  // (ITEMS 2 + 8) which shows requirement / issued / remaining per material.

  const handleCloseOrder = (orderId: string) => {
    // FIX 2 — try a FULL close first. An order produced below its plan is
    // refused here by the engine, and is then offered the explicit partial-close
    // workflow (reason + per-material disposition of the remainder).
    const full = ManufacturingEngine.closeProductionOrder(orderId, 'usr-admin', 'مدير الإنتاج');
    if (full.success) {
      alert('تم إغلاق أمر الإنتاج بنجاح (إغلاق كامل).');
      return;
    }
    if (full.mode !== 'partial') {
      alert(full.error || 'خطأ في إغلاق أمر الإنتاج');
      return;
    }
    // Report bug 7 / recommendation 6: this used confirm() then prompt(), and the
    // native prompt dropped the reason input, so a partial close could never be
    // completed. The whole decision is one in-app dialog now: the engine's
    // message and the per-material remainder shown inline, reason required.
    const recon = ManufacturingEngine.getMaterialReconciliation(orderId)
      .filter(r => r.remainderQuantity > 0);
    setPartialError(null);
    setPartialClose({
      orderId,
      orderNumber: db.productionOrders.find(o => o.id === orderId)?.orderNumber || orderId,
      message: full.error || '',
      recon,
    });
  };

  const submitPartialClose = (reason: string) => {
    if (!partialClose) return;
    const res = ManufacturingEngine.closeProductionOrder(partialClose.orderId, 'usr-admin', 'مدير الإنتاج', {
      mode: 'partial',
      reason,
      dispositions: partialClose.recon.map(r => ({ materialItemId: r.materialItemId, returnQuantity: r.remainderQuantity })),
    });
    if (!res.success) {
      setPartialError(res.error || 'خطأ في إغلاق أمر الإنتاج');
      return;
    }
    setPartialClose(null);
    setPartialError(null);
    alert('تم الإغلاق الجزئي وإرجاع الخامات غير المستهلكة إلى تشغيلاتها الأصلية.');
  };

  // ---------- ITEM 1 — planned-quantity edit (service refuses after the first issue) ----------
  const hasAnyIssue = (orderId: string) =>
    db.productionConsumptions.some(c => c.productionOrderId === orderId);

  const openEditQtyModal = (order: ProductionOrder) => {
    setEditQtyOrder(order);
    setEditQtyValue(order.plannedQuantity);
    setEditQtyReason('');
    setEditQtyError(null);
  };

  const handleSubmitEditQty = () => {
    if (!editQtyOrder) return;
    const res = ManufacturingEngine.updateProductionOrderQuantity({
      orderId: editQtyOrder.id,
      newPlannedQuantity: Number(editQtyValue),
      reason: editQtyReason,
      userId: actorId,
      userName: actorName,
    });
    if (!res.success) { setEditQtyError(res.error || 'تعذر تعديل الكمية المخططة'); return; }
    setEditQtyOrder(null);
  };

  // ---------- ITEM 2 + 8 — open the staged issue dialog ----------
  const openIssueModal = (order: ProductionOrder) => {
    const rows = ManufacturingEngine.getMaterialIssueStatus(order.id);
    const initial: Record<string, number> = {};
    rows.filter(r => r.fromBom && r.remainingQuantity > 0).forEach(r => {
      initial[r.materialItemId] = r.remainingQuantity;
    });
    setIssueQtyByMaterial(initial);
    setIssueExtras([]);
    setIssueReason('');
    setIssueError(null);
    setIssueOrder(order);
  };

  const handleSubmitIssue = () => {
    if (!issueOrder) return;
    const rows = ManufacturingEngine.getMaterialIssueStatus(issueOrder.id);
    const bomLinesPayload = rows
      .filter(r => r.fromBom && (Number(issueQtyByMaterial[r.materialItemId]) || 0) > 0)
      .map(r => ({ materialItemId: r.materialItemId, quantity: Number(issueQtyByMaterial[r.materialItemId]) }));
    const filledExtras = issueExtras.filter(x => x.materialItemId && Number(x.quantity) > 0);
    for (const x of filledExtras) {
      if (!x.reason.trim()) {
        setIssueError('كل خامة بديلة أو إضافية خارج BOM تتطلب سببًا صريحًا يُسجَّل في التدقيق.');
        return;
      }
      if (x.issueKind === 'substitute' && !x.substituteForMaterialItemId) {
        setIssueError('اختر الخامة التي يحل محلها البديل من معادلة التصنيع.');
        return;
      }
    }
    if (bomLinesPayload.length === 0 && filledExtras.length === 0) {
      setIssueError('أدخل كمية الصرف لبند واحد على الأقل في هذه الدفعة.');
      return;
    }
    const extrasPayload = filledExtras.map(x => ({
      materialItemId: x.materialItemId,
      quantity: Number(x.quantity),
      issueKind: x.issueKind,
      substituteForMaterialItemId: x.issueKind === 'substitute' ? x.substituteForMaterialItemId : undefined,
      reason: x.reason.trim(),
    }));
    const res = ManufacturingEngine.issueMaterialsToOrder({
      orderId: issueOrder.id,
      lines: [...bomLinesPayload, ...extrasPayload],
      date: new Date().toISOString().split('T')[0],
      userId: actorId,
      userName: actorName,
      reason: issueReason.trim() || undefined,
    });
    if (!res.success) { setIssueError(res.error || 'خطأ في صرف خامات أمر الإنتاج'); return; }
    alert(`تم صرف دفعة الخامات بنجاح بتكلفة فعلية ${(res.totalActualCost || 0).toLocaleString('ar-EG')} ج.م`);
    setIssueOrder(null);
  };

  // ---------- ITEM 10 — documented raw-material recovery ----------
  const openRecoverModal = (order: ProductionOrder) => {
    setRecoverLines([{ materialItemId: materialItems[0]?.id || '', quantity: 0 }]);
    setRecoverReason('');
    setRecoverError(null);
    setRecoverOrder(order);
  };

  const handleSubmitRecovery = () => {
    if (!recoverOrder) return;
    const res = ManufacturingEngine.recordRawMaterialRecovery({
      orderId: recoverOrder.id,
      lines: recoverLines
        .filter(l => l.materialItemId && Number(l.quantity) > 0)
        .map(l => ({ materialItemId: l.materialItemId, quantity: Number(l.quantity) })),
      reason: recoverReason,
      date: new Date().toISOString().split('T')[0],
      userId: actorId,
      userName: actorName,
    });
    if (!res.success) { setRecoverError(res.error || 'تعذر تسجيل استرداد الخامات'); return; }
    alert(`تم استرداد الخامات الفعلية إلى مستودع الخامات بتكلفة ${(res.totalRecoveredCost || 0).toFixed(2)} ج.م`);
    setRecoverOrder(null);
  };

  const issueStatusRows = issueOrder ? ManufacturingEngine.getMaterialIssueStatus(issueOrder.id) : [];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">إدارة الإنتاج والتصنيع (Manufacturing)</h2>
          <p className="text-xs text-slate-500 mt-1">
            أوامر التشغيل متعددة الأيام، معادلات التصنيع (BOM)، معالجة التوالف والسكراب، وتتبع تكلفة المنتج — راجع تبويب «إدارة معادلات التصنيع (BOM)» لإنشاء/تعديل/تفعيل المعادلة قبل بناء أمر الإنتاج
          </p>
        </div>

        <div className="flex items-center gap-2">
          {activeSection === 'orders' && (
            <button
              onClick={handleOpenCreate}
              disabled={!writeAccess.canCreate}
              title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Plus className="w-4 h-4" />
              <span>أمر إنتاج جديد</span>
            </button>
          )}
        </div>
      </div>

      {/* Section switcher: production orders / BOM master data */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => setActiveSection('orders')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition ${
            activeSection === 'orders' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <Factory className="w-3.5 h-3.5" />
          أوامر الإنتاج
        </button>
        <button
          onClick={() => setActiveSection('bom')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition ${
            activeSection === 'bom' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <FileStack className="w-3.5 h-3.5" />
          إدارة معادلات التصنيع (BOM)
        </button>
      </div>

      {activeSection === 'bom' && (
        <div className="space-y-4">
          {/* Product selector + active BOM summary */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="flex-1">
                <label className="block text-xs font-bold text-slate-700 mb-1">اختر المنتج التام لإدارة معادلته</label>
                <select
                  value={bomProductId}
                  onChange={(e) => handleSelectBomProduct(e.target.value)}
                  className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
                >
                  <option value="">— اختر منتجاً تاماً —</option>
                  {allFinishedProducts.map(fp => {
                    const act = db.boms.find(b => (b.finishedItemId || b.productId) === fp.id && b.active);
                    return (
                      <option key={fp.id} value={fp.id}>
                        {fp.code} — {fp.nameAr} {act ? `(نسخة نشطة V${act.version})` : '(لا توجد معادلة نشطة)'}
                      </option>
                    );
                  })}
                </select>
              </div>
              <div className="text-xs font-sans rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5">
                {activeBom ? (
                  <span className="text-emerald-800 font-bold">
                    المعادلة النشطة: {activeBom.bomNumber || activeBom.id} (V{activeBom.version}) — ساري في {activeBom.effectiveDate}
                  </span>
                ) : bomProductId ? (
                  <span className="text-rose-700 font-bold">لا توجد معادلة نشطة — أمر الإنتاج لهذا المنتج محظور حتى إنشاء/تفعيل معادلة</span>
                ) : (
                  <span className="text-slate-500">اختر منتجاً لعرض معادلته</span>
                )}
              </div>
            </div>

            {/* Version history */}
            {bomProductId && bomsForProduct.length > 0 && (
              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-100 text-slate-700 font-bold">
                    <tr>
                      <th className="p-2.5">رقم المعادلة</th>
                      <th className="p-2.5 text-center">النسخة</th>
                      <th className="p-2.5 text-center">كمية الأساس</th>
                      <th className="p-2.5 text-center">عدد البنود</th>
                      <th className="p-2.5 text-center">ساري في</th>
                      <th className="p-2.5 text-center">الحالة</th>
                      <th className="p-2.5 text-center">إجراءات</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {bomsForProduct.map(b => (
                      <tr key={b.id} className={b.active ? 'bg-emerald-50/50' : 'hover:bg-slate-50'}>
                        <td className="p-2.5 font-mono font-bold text-slate-900">{b.bomNumber || b.id}</td>
                        <td className="p-2.5 text-center font-mono font-black text-slate-900">V{b.version}</td>
                        <td className="p-2.5 text-center font-mono">{b.baseQuantity}</td>
                        <td className="p-2.5 text-center font-mono">{linesFor(b.id).length}</td>
                        <td className="p-2.5 text-center font-mono text-slate-600">{b.effectiveDate}</td>
                        <td className="p-2.5 text-center">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                            b.active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                          }`}>
                            {b.active ? 'نشطة' : 'مؤرشفة'}
                          </span>
                        </td>
                        <td className="p-2.5">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              onClick={() => loadBomIntoEditor(b.id)}
                              disabled={!canEditBom}
                              className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg text-xs disabled:opacity-40"
                            >
                              <Pencil className="w-3 h-3 inline" /> تحرير
                            </button>
                            <button
                              onClick={() => handleToggleBomActive(b.id, !b.active)}
                              disabled={!canEditBom}
                              className={`px-2 py-1 font-bold rounded-lg text-xs disabled:opacity-40 ${
                                b.active ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              }`}
                            >
                              <Power className="w-3 h-3 inline" /> {b.active ? 'إيقاف' : 'تفعيل'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* BOM editor */}
          {bomProductId && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
              <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-bold text-xs text-slate-800">
                    {activeBom ? `تحرير بنود ${activeBom.bomNumber || 'المعادلة'} (V${activeBom.version})` : 'إنشاء معادلة تصنيع جديدة'}
                  </h3>
                  <p className="text-[11px] text-slate-500">خامات ومواد تعبئة + الكمية + الوحدة + نسبة الهالك + كمية الأساس</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={handleSaveBom}
                    disabled={!canEditBom}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs disabled:opacity-40"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {activeBom ? 'حفظ تعديلات المعادلة النشطة' : 'حفظ وتفعيل المعادلة'}
                  </button>
                  <button
                    onClick={handleNewBomVersion}
                    disabled={!canEditBom}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs disabled:opacity-40"
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                    إنشاء نسخة جديدة
                  </button>
                </div>
              </div>

              <div className="p-4 space-y-3">
                {bomError && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{bomError}</div>
                )}
                {bomNotice && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">{bomNotice}</div>
                )}
                {!canEditBom && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                    دورك الحالي لا يملك صلاحية إنشاء/تعديل معادلات التصنيع — العرض فقط
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">كمية الأساس (وحدة الإنتاج)</label>
                    <input
                      type="number" min="1"
                      value={bomHeader.baseQuantity}
                      onChange={(e) => setBomHeader({ ...bomHeader, baseQuantity: Number(e.target.value) })}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">وحدة الأساس</label>
                    <select
                      value={bomHeader.unitId}
                      onChange={(e) => setBomHeader({ ...bomHeader, unitId: e.target.value })}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                    >
                      {units.map(u => (
                        <option key={u.id} value={u.id}>{u.nameAr} ({u.code})</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ السريان</label>
                    <input
                      type="date"
                      value={bomHeader.effectiveDate}
                      onChange={(e) => setBomHeader({ ...bomHeader, effectiveDate: e.target.value })}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات المعادلة</label>
                  <input
                    type="text"
                    value={bomHeader.notes}
                    onChange={(e) => setBomHeader({ ...bomHeader, notes: e.target.value })}
                    placeholder="مثال: تركيبة محسنة بانخفاض هالك التعبئة 1%"
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>

                {/* BOM lines */}
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-100 text-slate-700 font-bold">
                      <tr>
                        <th className="p-2.5">الخامة / مادة التعبئة</th>
                        <th className="p-2.5 w-32 text-center">الكمية المطلوبة</th>
                        <th className="p-2.5 w-28 text-center">الوحدة</th>
                        <th className="p-2.5 w-28 text-center">نسبة الهالك %</th>
                        <th className="p-2.5 w-10"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {bomLines.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-slate-400">
                            لا توجد بنود — أضف خامة أو مادة تعبئة للبدء
                          </td>
                        </tr>
                      ) : (
                        bomLines.map((l, idx) => (
                          <tr key={idx}>
                            <td className="p-2">
                              <select
                                value={l.materialItemId}
                                onChange={(e) => handleUpdateBomLine(idx, 'materialItemId', e.target.value)}
                                disabled={!canEditBom}
                                className="w-full p-1.5 rounded-lg border border-slate-300 text-xs bg-white disabled:opacity-60"
                              >
                                {materialItems.map(itm => (
                                  <option key={itm.id} value={itm.id}>
                                    {itm.nameAr} [{itm.itemType === 'raw_material' ? 'خام' : 'تعبئة'}]
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="p-2">
                              <input
                                type="number" min="0" step="0.01"
                                value={l.quantityRequired}
                                onChange={(e) => handleUpdateBomLine(idx, 'quantityRequired', Number(e.target.value))}
                                disabled={!canEditBom}
                                className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono disabled:opacity-60"
                              />
                            </td>
                            <td className="p-2">
                              <select
                                value={l.unitId}
                                onChange={(e) => handleUpdateBomLine(idx, 'unitId', e.target.value)}
                                disabled={!canEditBom}
                                className="w-full p-1.5 rounded-lg border border-slate-300 text-xs bg-white disabled:opacity-60"
                              >
                                {units.map(u => (
                                  <option key={u.id} value={u.id}>{u.nameAr}</option>
                                ))}
                              </select>
                            </td>
                            <td className="p-2">
                              <input
                                type="number" min="0" max="100" step="0.1"
                                value={l.wastePercentage}
                                onChange={(e) => handleUpdateBomLine(idx, 'wastePercentage', Number(e.target.value))}
                                disabled={!canEditBom}
                                className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono disabled:opacity-60"
                              />
                            </td>
                            <td className="p-2 text-center">
                              <button
                                onClick={() => handleRemoveBomLine(idx)}
                                disabled={!canEditBom}
                                className="text-rose-500 font-bold disabled:opacity-40"
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <button
                  onClick={handleAddBomLine}
                  disabled={!canEditBom || materialItems.length === 0}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs disabled:opacity-40"
                >
                  <Plus className="w-3.5 h-3.5" />
                  إضافة خامة / مادة تعبئة
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Production Orders Table */}
      {activeSection === 'orders' && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
          <h3 className="font-bold text-xs text-slate-800">أوامر الإنتاج والتشغيل الجارية</h3>
          <span className="text-xs text-slate-500 font-semibold">
            إجمالي الأوامر: <span className="font-bold text-slate-900">{db.productionOrders.length}</span>
          </span>
        </div>

        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-3.5">رقم الأمر</th>
              <th className="p-3.5">المنتج التام</th>
              <th className="p-3.5">السوق المستهدف</th>
              <th className="p-3.5 text-center">المخطط</th>
              <th className="p-3.5 text-center">المنتج الفعلي</th>
              <th className="p-3.5 text-center">المعيب / الهالك</th>
              <th className="p-3.5 text-center">المتبقي</th>
              <th className="p-3.5 text-center">الحالة</th>
              <th className="p-3.5 text-center">إجراءات التشغيل</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {db.productionOrders.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-12 text-center text-slate-400">
                  لا توجد أوامر إنتاج مسجلة حالياً
                </td>
              </tr>
            ) : (
              db.productionOrders.map(ord => {
                const prod = db.items.find(i => i.id === ord.productId);
                const orderHasIssue = hasAnyIssue(ord.id);
                const canEditQty = ord.status !== 'completed' && ord.status !== 'cancelled' && !orderHasIssue;
                return (
                  <tr key={ord.id} className="hover:bg-slate-50/80 transition">
                    <td className="p-3.5 font-mono font-bold text-slate-900">{ord.orderNumber}</td>
                    <td className="p-3.5 font-bold text-slate-800">{prod?.nameAr || ord.productId}</td>
                    <td className="p-3.5">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        ord.targetMarket === 'export' ? 'bg-emerald-50 text-emerald-700' : 'bg-blue-50 text-blue-700'
                      }`}>
                        {ord.targetMarket === 'export' ? 'تصدير خارجي' : 'سوق محلي'}
                      </span>
                    </td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-800">{ord.plannedQuantity}</td>
                    <td className="p-3.5 text-center font-mono font-black text-emerald-700">{ord.producedQuantity}</td>
                    <td className="p-3.5 text-center font-mono text-rose-600">
                      {ord.defectiveQuantity + ord.scrapQuantity}
                    </td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-600">{ord.remainingQuantity}</td>
                    <td className="p-3.5 text-center">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        ord.status === 'completed' 
                          ? 'bg-emerald-100 text-emerald-800' 
                          : ord.status === 'in_progress' 
                          ? 'bg-amber-100 text-amber-800' 
                          : 'bg-slate-100 text-slate-700'
                      }`}>
                        {ord.status === 'completed' ? 'مكتمل ومغلق' : ord.status === 'in_progress' ? 'قيد التشغيل' : 'مطلق'}
                      </span>
                    </td>
                    <td className="p-3.5 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        {ord.status !== 'completed' && (
                          <>
                            <button
                              onClick={() => {
                                setShowDailyOutputModal(ord);
                                setGoodQty(Math.min(500, ord.remainingQuantity || 100));
                                setDefectiveQty(0);
                                setScrapQty(0);
                              }}
                              className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs"
                            >
                              تسجيل إنتاج يومي
                            </button>

                            <button
                              onClick={() => handleCloseOrder(ord.id)}
                              className="px-2.5 py-1 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-lg text-xs"
                            >
                              إغلاق واحتساب التكاليف
                            </button>
                          </>
                        )}
                        {(ord.status === 'released' || ord.status === 'in_progress' || ord.status === 'draft') && (
                          <button
                            onClick={() => openIssueModal(ord)}
                            className="px-2 py-1 bg-indigo-100 hover:bg-indigo-200 text-indigo-800 font-semibold rounded-lg text-xs flex items-center gap-1"
                            title="صرف الخامات والتعبئة من مستودع الخامات وفق BOM — دفعات جزئية متعددة"
                          >
                            <PackageOpen className="w-3 h-3" />
                            صرف خامات
                          </button>
                        )}
                        {canEditQty && (
                          <button
                            onClick={() => openEditQtyModal(ord)}
                            className="px-2 py-1 bg-sky-50 hover:bg-sky-100 text-sky-800 font-semibold rounded-lg text-xs flex items-center gap-1"
                            title="تعديل الكمية المخططة — مسموح فقط قبل أول صرف خامات"
                          >
                            <Pencil className="w-3 h-3" />
                            تعديل الكمية
                          </button>
                        )}
                        {(ord.status === 'in_progress' || ord.status === 'released') && (
                          <button
                            onClick={() => openRecoverModal(ord)}
                            className="px-2 py-1 bg-teal-50 hover:bg-teal-100 text-teal-800 font-semibold rounded-lg text-xs flex items-center gap-1"
                            title="تسجيل استرداد خامات فعلية إلى مستودع الخامات بمستند موثق"
                          >
                            <Recycle className="w-3 h-3" />
                            استرداد خامات
                          </button>
                        )}
                        <button
                          onClick={() => setSelectedOrderDetails(ord)}
                          className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg text-xs"
                        >
                          التفاصيل و BOM
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      )}

      {/* QA-17 — Standard vs Actual conversion cost (real actuals, never fabricated) */}
      <div data-price className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 space-y-3">
        <div>
          <h3 className="font-bold text-xs text-slate-800">التكلفة التحويلية: المعياري مقابل الفعلي</h3>
          <p className="text-[11px] text-slate-500">
            سجّل المصروفات الفعلية (أجور/كهرباء/غاز/صيانة/إشراف) على أمر الإنتاج، وسيظهر الفرق تلقائياً
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">أمر الإنتاج</label>
            <select
              value={convOrderId}
              onChange={(e) => { setConvOrderId(e.target.value); setConvError(null); setConvNotice(null); }}
              className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
            >
              <option value="">— اختر أمر الإنتاج —</option>
              {db.productionOrders.map(o => (
                <option key={o.id} value={o.id}>
                  {o.orderNumber} — {db.items.find(i => i.id === o.productId)?.nameAr || o.productId}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">نوع البند</label>
            <select
              value={convCostType}
              onChange={(e) => setConvCostType(e.target.value as typeof convCostType)}
              className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
            >
              <option value="direct_labor">أجور عمالة مباشرة</option>
              <option value="electricity">كهرباء</option>
              <option value="gas">غاز</option>
              <option value="maintenance">صيانة</option>
              <option value="supervision">إشراف</option>
              <option value="other">أخرى</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ الفعلي (ج.م)</label>
            <input
              type="number" min="0" step="0.01"
              value={convAmount}
              onChange={(e) => setConvAmount(Number(e.target.value))}
              className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">التاريخ</label>
            <div className="flex gap-2">
              <input
                type="date"
                value={convDate}
                onChange={(e) => setConvDate(e.target.value)}
                className="flex-1 p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              />
              <button
                onClick={handleRecordConversionCost}
                disabled={!convOrderId || !(convAmount > 0) || !writeAccess.canCreate}
                title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
                className="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs disabled:opacity-40 whitespace-nowrap"
              >
                تسجيل
              </button>
            </div>
          </div>
        </div>

        {convError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{convError}</div>
        )}
        {convNotice && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">{convNotice}</div>
        )}

        {convBreakdown && (
          <div className="border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-100 text-slate-700 font-bold">
                <tr>
                  <th className="p-2.5">البند</th>
                  <th className="p-2.5 text-center">معياري</th>
                  <th className="p-2.5 text-center">فعلي</th>
                  <th className="p-2.5 text-center">الفرق</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {[
                  { label: 'خامات ومواد تعبئة', std: convBreakdown.standardMaterialCost, act: convBreakdown.actualMaterialCost, varr: convBreakdown.materialQuantityVariance },
                  { label: 'أجور عمالة مباشرة', std: convBreakdown.standardLaborCost, act: convBreakdown.actualLaborCost, varr: convBreakdown.laborVariance },
                  { label: 'كهرباء', std: convBreakdown.standardElectricityCost, act: convBreakdown.actualElectricityCost, varr: convBreakdown.electricityVariance },
                  { label: 'غاز', std: convBreakdown.standardGasCost, act: convBreakdown.actualGasCost, varr: convBreakdown.gasVariance },
                  { label: 'صيانة', std: convBreakdown.standardMaintenanceCost, act: convBreakdown.actualMaintenanceCost, varr: convBreakdown.maintenanceVariance },
                  { label: 'إشراف', std: convBreakdown.standardSupervisionCost, act: convBreakdown.actualSupervisionCost, varr: convBreakdown.supervisionVariance },
                ].map((row, i) => (
                  <tr key={i} className="hover:bg-slate-50">
                    <td className="p-2.5 font-sans font-bold text-slate-800">{row.label}</td>
                    <td className="p-2.5 text-center">{row.std.toFixed(2)}</td>
                    <td className="p-2.5 text-center">{row.act.toFixed(2)}</td>
                    <td className={`p-2.5 text-center font-bold ${row.varr > 0.01 ? 'text-rose-700' : row.varr < -0.01 ? 'text-emerald-700' : 'text-slate-400'}`}>
                      {row.varr.toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-100 font-black text-slate-900 border-t-2 border-slate-300 font-mono">
                <tr>
                  <td className="p-2.5 font-sans">إجمالي تكلفة الإنتاج</td>
                  <td className="p-2.5 text-center">{convBreakdown.totalStandardCost.toFixed(2)}</td>
                  <td className="p-2.5 text-center">{convBreakdown.totalActualCost.toFixed(2)}</td>
                  <td className={`p-2.5 text-center ${convBreakdown.totalProductionVariance > 0.01 ? 'text-rose-700' : convBreakdown.totalProductionVariance < -0.01 ? 'text-emerald-700' : ''}`}>
                    {convBreakdown.totalProductionVariance.toFixed(2)}
                  </td>
                </tr>
              </tfoot>
            </table>
            <p className="p-2.5 text-[10px] text-slate-500">
              الفرق الموجب = غير مواتٍ (فعلي أعلى من المعياري)، السالب = مواتٍ. القيم الفعلية مأخوذة من المصروفات المسجلة فعلياً على الأمر فقط.
            </p>
          </div>
        )}
      </div>

      {/* Create Order Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">إصدار أمر إنتاج وتشغيل جديد</h3>
              <button onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            {formError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                {formError.includes('معادلة تصنيع') && (
                  <button
                    onClick={() => {
                      setShowCreateModal(false);
                      setActiveSection('bom');
                      handleSelectBomProduct(productId);
                    }}
                    className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-lg text-[10px]"
                  >
                    الذهاب إلى إدارة معادلات التصنيع (BOM)
                  </button>
                )}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">المنتج التام (أحد الـ 11 صنفاً)</label>
                <select
                  value={productId}
                  onChange={(e) => setProductId(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {finishedProducts.map(fp => (
                    <option key={fp.id} value={fp.id}>
                      {fp.nameAr} [{fp.productFamily} - {fp.flavor || ''}]
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الكمية المخططة (كرتونة)</label>
                  <input
                    type="number"
                    min="1"
                    value={plannedQty}
                    onChange={(e) => setPlannedQty(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">السوق المستهدف</label>
                  <select
                    value={targetMarket}
                    onChange={(e) => {
                      const tm = e.target.value as 'local' | 'export';
                      setTargetMarket(tm);
                      setDestinationWhId(tm === 'export' ? 'wh-export' : 'wh-local');
                    }}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="local">سوق محلي (مستودع المنتج المحلي)</option>
                    <option value="export">تصدير خارجي (مستودع التصدير)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الانتهاء المتوقع</label>
                <input
                  type="date"
                  value={expectedDate}
                  onChange={(e) => setExpectedDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات التشغيل والوردية</label>
                <input
                  type="text"
                  placeholder="مثال: تشغيل بناءً على توقعات مبيعات الشهر"
                  value={orderNotes}
                  onChange={(e) => setOrderNotes(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveOrder}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
              >
                اعتماد وإطلاق أمر الإنتاج
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Record Daily Production Modal */}
      {showDailyOutputModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                تسجيل إنتاج يومي: {showDailyOutputModal.orderNumber}
              </h3>
              <button onClick={() => setShowDailyOutputModal(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">كمية الإنتاج التام السليم ({productionUnitLabel(db, showDailyOutputModal)})</label>
                <input
                  type="number"
                  min="0"
                  value={goodQty}
                  onChange={(e) => setGoodQty(Number(e.target.value))}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold text-emerald-800"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">كمية الإنتاج المعيب ({productionUnitLabel(db, showDailyOutputModal)})</label>
                  <input
                    type="number"
                    min="0"
                    value={defectiveQty}
                    onChange={(e) => setDefectiveQty(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">كمية الهالك والسكراب ({productionUnitLabel(db, showDailyOutputModal)})</label>
                  <input
                    type="number"
                    min="0"
                    value={scrapQty}
                    onChange={(e) => setScrapQty(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono text-rose-700"
                  />
                </div>
              </div>

              {defectiveQty > 0 && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">توجيه الإنتاج المعيب</label>
                  <select
                    value={defectiveAction}
                    onChange={(e) => setDefectiveAction(e.target.value as any)}
                    className="w-full p-2 rounded-xl bg-amber-50 border border-amber-300 text-xs font-bold text-amber-900"
                  >
                    <option value="to_recycling">إعادة تدوير (يرجع لمستودع الخامات كمادة خام)</option>
                    <option value="to_scrap">تحويل لمستودع الهالك والسكراب للبيع المنفصل</option>
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">سبب التوالف / الهالك</label>
                <input
                  type="text"
                  value={wasteReason}
                  onChange={(e) => setWasteReason(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التشغيل</label>
                <input
                  type="date"
                  value={outputDate}
                  onChange={(e) => setOutputDate(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowDailyOutputModal(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={handleRecordOutput}
                className="px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-xs shadow-md"
              >
                تأكيد واستلام الإنتاج بالمستودع
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BOM Requirements & Costing Details Modal */}
      {selectedOrderDetails && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                معادلة التصنيع (BOM) واحتياجات الخامات لأمر: {selectedOrderDetails.orderNumber}
              </h3>
              <button onClick={() => setSelectedOrderDetails(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            {/* BOM Requirements List */}
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <table className="w-full text-right text-xs">
                <thead className="bg-slate-100 text-slate-700">
                  <tr>
                    <th className="p-2.5">المادة الخام / التعبئة</th>
                    <th className="p-2.5 text-center">الكمية المطلوبة</th>
                    <th className="p-2.5 text-center">المتاح بمستودع الخامات</th>
                    <th className="p-2.5 text-center">حالة الكفاية</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ManufacturingEngine.calculateBomRequirements(
                    selectedOrderDetails.bomId, 
                    selectedOrderDetails.plannedQuantity
                  ).map((req, idx) => (
                    <tr key={idx}>
                      <td className="p-2.5 font-bold text-slate-800">{req.itemNameAr}</td>
                      <td className="p-2.5 text-center font-mono font-bold">{req.requiredQuantity} {req.unitNameAr}</td>
                      <td className="p-2.5 text-center font-mono">{req.availableStock} {req.unitNameAr}</td>
                      <td className="p-2.5 text-center">
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                          req.sufficient ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                        }`}>
                          {req.sufficient ? 'كافٍ للتشغيل' : 'عجز بالمخزون'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end pt-2">
              <button
                onClick={() => setSelectedOrderDetails(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 text-white font-bold text-xs"
              >
                إغلاق
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ITEM 1 — Edit planned quantity (blocked after the first issue by the service) */}
      {editQtyOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تعديل الكمية المخططة — {editQtyOrder.orderNumber}</h3>
              <button onClick={() => setEditQtyOrder(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>
            <div className="p-3 rounded-xl bg-sky-50 border border-sky-200 text-sky-900 text-[11px] font-semibold leading-relaxed">
              يُسمح بتعديل الكمية المخططة فقط <b>قبل تسجيل أول صرف خامات</b> لأمر الإنتاج. بعد أول صرف تُجمَّد الكمية
              حمايةً لتاريخ الإنتاج، ويُسجَّل كل تعديل في سجل تدقيق (من/إلى/السبب/المستخدم/التاريخ).
            </div>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الكمية الحالية</label>
                  <input
                    type="number"
                    value={editQtyOrder.plannedQuantity}
                    disabled
                    className="w-full p-2 rounded-xl bg-slate-100 border border-slate-200 text-xs font-mono text-slate-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الكمية الجديدة المخططة</label>
                  <input
                    type="number"
                    min="1"
                    value={editQtyValue}
                    onChange={(e) => setEditQtyValue(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">سبب التعديل (إلزامي)</label>
                <textarea
                  rows={2}
                  value={editQtyReason}
                  onChange={(e) => setEditQtyReason(e.target.value)}
                  placeholder="مثال: تصحيح تخطيط خط الإنتاج قبل بدء الصرف"
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>
            </div>
            {editQtyError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{editQtyError}</div>
            )}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setEditQtyOrder(null)} className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs">إلغاء</button>
              <button
                onClick={handleSubmitEditQty}
                disabled={!editQtyReason.trim() || !(editQtyValue > 0)}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md disabled:opacity-40"
              >
                حفظ التعديل
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ITEM 2 + 8 — staged material issue dialog (requirement / issued / remaining + substitutes) */}
      {issueOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl p-6 text-right space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">صرف خامات — أمر {issueOrder.orderNumber} (دفعات جزئية متعددة)</h3>
              <button onClick={() => setIssueOrder(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead className="bg-slate-100 text-slate-700 font-bold">
                  <tr>
                    <th className="p-2.5">المادة</th>
                    <th className="p-2.5 text-center">احتياج BOM (الخطة)</th>
                    <th className="p-2.5 text-center">المصروف سابقاً (صافي)</th>
                    <th className="p-2.5 text-center">المتبقي</th>
                    <th className="p-2.5 text-center">رصيد WH-01</th>
                    <th className="p-2.5 text-center">صرف هذه الدفعة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {issueStatusRows.map(row => (
                    <tr key={row.materialItemId} className={row.fromBom ? '' : 'bg-teal-50/40'}>
                      <td className="p-2.5 font-bold text-slate-800">
                        {row.itemNameAr}
                        {!row.fromBom && (
                          <span className="mr-1.5 text-[9px] px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 font-bold">
                            {row.issueKind === 'substitute' ? 'بديلة' : 'إضافية'} خارج BOM
                          </span>
                        )}
                      </td>
                      <td className="p-2.5 text-center font-mono">{row.fromBom ? row.requiredQuantity : '—'}</td>
                      <td className="p-2.5 text-center font-mono">{row.issuedQuantity}</td>
                      <td className="p-2.5 text-center font-mono font-bold">{row.fromBom ? row.remainingQuantity : '—'}</td>
                      <td className={`p-2.5 text-center font-mono ${row.stockBalance <= 0 ? 'text-rose-600 font-bold' : 'text-slate-600'}`}>
                        {row.stockBalance} {row.unitNameAr}
                      </td>
                      <td className="p-2.5 text-center">
                        {row.fromBom ? (
                          <input
                            type="number"
                            min="0"
                            step="0.001"
                            value={issueQtyByMaterial[row.materialItemId] ?? 0}
                            onChange={(e) => setIssueQtyByMaterial(prev => ({
                              ...prev,
                              [row.materialItemId]: Math.max(0, Number(e.target.value)),
                            }))}
                            className="w-28 p-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-center"
                          />
                        ) : (
                          <span className="font-mono text-slate-500">{row.issuedQuantity}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {issueStatusRows.length === 0 && (
                    <tr><td colSpan={6} className="py-6 text-center text-slate-400">لا توجد مواد مسجلة لهذا الأمر بعد</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="text-[10px] text-slate-500 leading-relaxed">
              يمكن تنفيذ عدة دفعات جزئية حتى استكمال الاحتياج المسموح. يمنع النظام أي صرف يتجاوز خطة BOM أو يجعل الرصيد سالبًا،
              ويُسجَّل كل سطر صرف مرتبطًا بأمر الإنتاج والمستخدم والتاريخ بتكلفة FIFO فعلية.
            </p>

            {/* ITEM 8 — substitute / additional materials outside the BOM */}
            <div className="border border-teal-200 rounded-xl p-3 space-y-2 bg-teal-50/40">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-xs text-teal-900">خامات بديلة / إضافية خارج معادلة التصنيع</h4>
                <button
                  onClick={() => setIssueExtras(prev => [...prev, {
                    materialItemId: materialItems[0]?.id || '', quantity: 0,
                    issueKind: 'additional', substituteForMaterialItemId: '', reason: '',
                  }])}
                  className="px-2.5 py-1 bg-teal-600 hover:bg-teal-700 text-white font-bold rounded-lg text-[10px]"
                >
                  + إضافة بند
                </button>
              </div>
              <p className="text-[10px] text-teal-800">
                يتطلب سببًا وصلاحية اعتماد. لاستبدال قطعة بها مشكلة: اختر نفس الخامة كـ«إضافية» واذكر السبب (يمكن تكرارها). كمية البديل لا تُضاف إلى احتياجات الخامة الأصلية (لا ازدواج استهلاك).
              </p>
              {issueExtras.map((ex, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-3">
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">الخامة</label>
                    <select
                      value={ex.materialItemId}
                      onChange={(e) => setIssueExtras(prev => prev.map((x, i) => i === idx ? { ...x, materialItemId: e.target.value } : x))}
                      className="w-full p-1.5 rounded-lg bg-white border border-slate-300 text-[11px]"
                    >
                      {materialItems.map(mi => <option key={mi.id} value={mi.id}>{mi.nameAr}</option>)}
                    </select>
                  </div>
                  <div className="col-span-2">
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">النوع</label>
                    <select
                      value={ex.issueKind}
                      onChange={(e) => setIssueExtras(prev => prev.map((x, i) => i === idx ? { ...x, issueKind: e.target.value as 'substitute' | 'additional' } : x))}
                      className="w-full p-1.5 rounded-lg bg-white border border-slate-300 text-[11px]"
                    >
                      <option value="additional">إضافية</option>
                      <option value="substitute">بديلة</option>
                    </select>
                  </div>
                  {ex.issueKind === 'substitute' && (
                    <div className="col-span-3">
                      <label className="block text-[10px] font-bold text-slate-600 mb-1">تحل محل</label>
                      <select
                        value={ex.substituteForMaterialItemId}
                        onChange={(e) => setIssueExtras(prev => prev.map((x, i) => i === idx ? { ...x, substituteForMaterialItemId: e.target.value } : x))}
                        className="w-full p-1.5 rounded-lg bg-white border border-slate-300 text-[11px]"
                      >
                        <option value="">— اختر خامة BOM —</option>
                        {issueStatusRows.filter(r => r.fromBom).map(r => (
                          <option key={r.materialItemId} value={r.materialItemId}>{r.itemNameAr}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className={ex.issueKind === 'substitute' ? 'col-span-2' : 'col-span-3'}>
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">الكمية (وحدة الأساس)</label>
                    <input
                      type="number" min="0" step="0.001"
                      value={ex.quantity}
                      onChange={(e) => setIssueExtras(prev => prev.map((x, i) => i === idx ? { ...x, quantity: Number(e.target.value) } : x))}
                      className="w-full p-1.5 rounded-lg bg-white border border-slate-300 text-[11px] font-mono"
                    />
                  </div>
                  <div className={ex.issueKind === 'substitute' ? 'col-span-2' : 'col-span-3'}>
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">السبب (إلزامي)</label>
                    <input
                      type="text"
                      value={ex.reason}
                      onChange={(e) => setIssueExtras(prev => prev.map((x, i) => i === idx ? { ...x, reason: e.target.value } : x))}
                      placeholder="سبب الاستبدال/الإضافة"
                      className="w-full p-1.5 rounded-lg bg-white border border-slate-300 text-[11px]"
                    />
                  </div>
                  <div className="col-span-1">
                    <button
                      onClick={() => setIssueExtras(prev => prev.filter((_, i) => i !== idx))}
                      className="w-full p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold text-[11px]"
                      title="حذف البند"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {issueError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{issueError}</div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setIssueOrder(null)} className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs">إلغاء</button>
              <button
                onClick={handleSubmitIssue}
                className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs shadow-md"
              >
                تنفيذ الصرف (FIFO فعلي)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ITEM 10 — documented raw-material recovery (real items / units / quantities only) */}
      {recoverOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">استرداد خامات فعلية — أمر {recoverOrder.orderNumber}</h3>
              <button onClick={() => setRecoverOrder(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>
            <div className="p-3 rounded-xl bg-teal-50 border border-teal-200 text-teal-900 text-[11px] font-semibold leading-relaxed">
              يُسجَّل الأصناف والوحدات والكميات الحقيقية المستردة فقط — لا نسب ولا قيم مخترعة. المنتج التام لا يُدخل مخزن الخامات أبدًا.
              إن كان للاسترداد تكلفة دفترية يُرحَّل قيد متوازن (مدين 1108 / دائن 5104) لدعم زيادة المخزون.
            </div>
            <div className="space-y-2">
              {recoverLines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-7">
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">المادة المستردة</label>
                    <select
                      value={line.materialItemId}
                      onChange={(e) => setRecoverLines(prev => prev.map((l, i) => i === idx ? { ...l, materialItemId: e.target.value } : l))}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                    >
                      {materialItems.map(mi => <option key={mi.id} value={mi.id}>{mi.nameAr} ({mi.baseUnitId})</option>)}
                    </select>
                  </div>
                  <div className="col-span-4">
                    <label className="block text-[10px] font-bold text-slate-600 mb-1">الكمية (وحدة الأساس)</label>
                    <input
                      type="number" min="0" step="0.001"
                      value={line.quantity}
                      onChange={(e) => setRecoverLines(prev => prev.map((l, i) => i === idx ? { ...l, quantity: Number(e.target.value) } : l))}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                    />
                  </div>
                  <div className="col-span-1">
                    <button
                      onClick={() => setRecoverLines(prev => prev.filter((_, i) => i !== idx))}
                      className="w-full p-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold text-xs"
                    >✕</button>
                  </div>
                </div>
              ))}
              <button
                onClick={() => setRecoverLines(prev => [...prev, { materialItemId: materialItems[0]?.id || '', quantity: 0 }])}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg text-[11px]"
              >
                + إضافة مادة مستردة
              </button>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">سبب الاسترداد والعملية (إلزامي)</label>
              <textarea
                rows={2}
                value={recoverReason}
                onChange={(e) => setRecoverReason(e.target.value)}
                placeholder="مثال: استرداد مواد سليمة من تشغيلة معيبة X بعد فحص الجودة"
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              />
            </div>
            {recoverError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">{recoverError}</div>
            )}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setRecoverOrder(null)} className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs">إلغاء</button>
              <button
                onClick={handleSubmitRecovery}
                disabled={!recoverReason.trim() || recoverLines.every(l => !(l.quantity > 0))}
                className="px-5 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 text-white font-bold text-xs shadow-md disabled:opacity-40"
              >
                اعتماد الاسترداد
              </button>
            </div>
          </div>
        </div>
      )}

      <PromptDialog
        open={!!partialClose}
        title={`إغلاق جزئي لأمر الإنتاج ${partialClose?.orderNumber || ''}`}
        description={
          <>
            <p className="text-rose-700 font-semibold">{partialClose?.message}</p>
            <p>الأمر هيتقفل بكمية إنتاج أقل من المخطط، والخامات غير المستهلكة هترجع لتشغيلاتها الأصلية:</p>
            {partialClose && partialClose.recon.length > 0 ? (
              <ul className="list-disc pr-5 space-y-0.5">
                {partialClose.recon.map(r => (
                  <li key={r.materialItemId}>
                    {r.itemNameAr}: إرجاع {r.remainderQuantity} من وحدة الأساس
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">مفيش خامات متبقية محتاجة إرجاع.</p>
            )}
          </>
        }
        label="سبب الإغلاق الجزئي (إلزامي ويُحفظ بسجل الأمر)"
        required
        multiline
        confirmLabel="تأكيد الإغلاق الجزئي"
        error={partialError}
        onSubmit={submitPartialClose}
        onCancel={() => { setPartialClose(null); setPartialError(null); }}
      />
    </div>
  );
};
