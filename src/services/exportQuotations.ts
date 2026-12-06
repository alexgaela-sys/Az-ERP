// Export quotations (عروض أسعار التصدير) — YZ-68، بند 14/د من البروسيس التصديري.
//
// The export cycle started at the shipment: a USD price was agreed with the
// buyer on paper, and the system only learned about it when the invoice was
// already issued — so nothing could be planned from an offer, and a production
// order for an export deal had to be raised by hand with no link back to what
// the customer actually agreed to.
//
// The rules here:
//  - a quotation is a document per export customer: dated, valid until a date,
//    priced in USD at the rate of the day, with a line per finished product;
//  - it moves draft → sent → accepted/rejected, and an accepted (or draft/sent)
//    quotation converts into one production order per line, targeting the
//    export finished-goods warehouse;
//  - the conversion is refused as a whole when any line's product has no active
//    BOM — nothing is half created;
//  - a quotation converts once. Nothing is deleted, and every step is audited.
import { erpDb, generateErpId } from './db';
import { AuthorizationService, GuardOptions } from './authorization';
import { ManufacturingEngine } from './manufacturing';
import type { ExportQuotation, ExportQuotationLine, ExportQuotationStatus } from '../types/erp';

export interface ExportQuotationOptions extends GuardOptions {
  reason?: string;
}

export interface ExportQuotationResult {
  success: boolean;
  error?: string;
  message?: string;
  quotation?: ExportQuotation;
}

export interface ExportQuotationLineInput {
  itemId: string;
  quantity: number;
  unitPriceUsd: number;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const STATUS_AR: Record<ExportQuotationStatus, string> = {
  draft: 'مسودة',
  sent: 'مرسل للعميل',
  accepted: 'مقبول',
  rejected: 'مرفوض',
  converted: 'تحوّل لأوامر إنتاج',
};

export class ExportQuotationService {
  public static list(): ExportQuotation[] {
    return (erpDb.getSnapshot().exportQuotations || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  /** العروض المفتوحة (لسه ما اتحولتش ولا اترفضت) — اللي ممكن تتعلق بيها دفعة مقدمة. */
  public static openFor(customerId: string): ExportQuotation[] {
    return this.list().filter(q => q.customerId === customerId && (q.status === 'draft' || q.status === 'sent' || q.status === 'accepted'));
  }

  public static statusLabel(status: ExportQuotationStatus): string {
    return STATUS_AR[status] || status;
  }

  public static create(params: {
    customerId: string;
    date: string;
    validUntil: string;
    exchangeRate: number;
    lines: ExportQuotationLineInput[];
    notes?: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): ExportQuotationResult {
    const guard = AuthorizationService.enforce('export', 'create', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const customer = db.customers.find(c => c.id === params.customerId);
    if (!customer) return { success: false, error: 'العميل غير موجود' };
    if (customer.customerType !== 'export') {
      return { success: false, error: `العميل ${customer.name} مش عميل تصدير — عروض أسعار التصدير لعملاء التصدير بس` };
    }
    if (!DATE_RE.test(params.date || '')) return { success: false, error: 'تاريخ العرض مطلوب بصيغة YYYY-MM-DD' };
    if (!DATE_RE.test(params.validUntil || '')) return { success: false, error: 'تاريخ صلاحية العرض مطلوب بصيغة YYYY-MM-DD' };
    if (params.validUntil < params.date) return { success: false, error: 'تاريخ الصلاحية قبل تاريخ العرض — راجع التواريخ' };
    const rate = r2(params.exchangeRate);
    if (!(rate > 0)) return { success: false, error: 'سعر الصرف مطلوب — العرض بالدولار ومحتاج سعر اليوم' };
    if (!Array.isArray(params.lines) || params.lines.length === 0) return { success: false, error: 'أضف بند واحد على الأقل للعرض' };

    const lines: ExportQuotationLine[] = [];
    for (const raw of params.lines) {
      const item = db.items.find(i => i.id === raw.itemId);
      if (!item) return { success: false, error: 'في بند منتجه مش موجود في الأصناف' };
      const qty = Number(raw.quantity);
      if (!(qty > 0)) return { success: false, error: `كمية ${item.nameAr} لازم تكون أكبر من صفر` };
      const price = r2(raw.unitPriceUsd);
      if (!(price > 0)) return { success: false, error: `سعر ${item.nameAr} بالدولار لازم يكون أكبر من صفر` };
      lines.push({
        id: generateErpId('exql'),
        itemId: item.id,
        itemCode: item.code,
        itemName: item.nameAr,
        quantity: qty,
        unitPriceUsd: price,
        totalUsd: r2(qty * price),
      });
    }

    const totalUsd = r2(lines.reduce((s, l) => s + l.totalUsd, 0));
    const seq = (db.exportQuotations || []).length + 1;
    const quotationNumber = `EXP-QT-${params.date.slice(0, 4)}-${String(seq).padStart(4, '0')}`;
    const id = generateErpId('exq');
    const quotation: ExportQuotation = {
      id,
      quotationNumber,
      customerId: customer.id,
      customerName: customer.name,
      date: params.date,
      validUntil: params.validUntil,
      exchangeRate: rate,
      lines,
      totalUsd,
      totalEgp: r2(totalUsd * rate),
      status: 'draft',
      notes: (params.notes || '').trim() || undefined,
      productionOrders: [],
      isTest: params.isTest,
      createdByName: guard.userName,
      createdAt: new Date().toISOString(),
    };

    erpDb.mutate(draft => {
      draft.exportQuotations = [...(draft.exportQuotations || []), quotation];
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'create',
        recordId: id,
        description: `عرض سعر تصدير ${quotationNumber} للعميل ${customer.name}: ${totalUsd.toLocaleString('ar-EG')}$ بسعر ${rate} (${lines.length} بند)`,
      });
    });

    return { success: true, quotation, message: `تم تسجيل عرض السعر ${quotationNumber} — ${totalUsd.toLocaleString('ar-EG')}$` };
  }

  /** تغيير حالة العرض (مسودة/مرسل/مقبول/مرفوض) — التحويل ليه مساره. */
  public static setStatus(params: {
    quotationId: string;
    status: ExportQuotationStatus;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): ExportQuotationResult {
    const guard = AuthorizationService.enforce('export', 'edit', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    if (params.status === 'converted') {
      return { success: false, error: 'التحويل لأمر إنتاج بيتم من زرار «تحويل لأمر إنتاج» مش من تغيير الحالة' };
    }
    const db = erpDb.getSnapshot();
    const q = (db.exportQuotations || []).find(x => x.id === params.quotationId);
    if (!q) return { success: false, error: 'عرض السعر غير موجود' };
    if (q.status === 'converted') {
      return { success: false, error: `العرض ${q.quotationNumber} اتحوّل بالفعل لأوامر إنتاج — حالته مش بتتغير بعد كده` };
    }
    if (q.status === params.status) return { success: true, quotation: q, message: 'الحالة زي ما هي' };

    erpDb.mutate(draft => {
      const target = (draft.exportQuotations || []).find(x => x.id === q.id);
      if (target) target.status = params.status;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: new Date().toISOString(),
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'update',
        recordId: q.id,
        description: `عرض سعر تصدير ${q.quotationNumber}: ${STATUS_AR[q.status]} ← ${STATUS_AR[params.status]}`,
      });
    });

    return { success: true, quotation: { ...q, status: params.status }, message: `العرض ${q.quotationNumber} بقى ${STATUS_AR[params.status]}` };
  }

  /**
   * تحويل العرض لأوامر إنتاج: أمر لكل بند على مخزن التام التصديري.
   * العرض بيتحول مرة واحدة، ولو أي منتج مالوش معادلة نشطة بيتقفل التحويل كله.
   */
  public static convertToProductionOrders(params: {
    quotationId: string;
    expectedCompletionDate: string;
    userId?: string;
    userName?: string;
    isTest?: boolean;
  }): ExportQuotationResult {
    const guard = AuthorizationService.enforce('manufacturing', 'create', params);
    if (!guard.allowed) return { success: false, error: guard.error };

    const db = erpDb.getSnapshot();
    const q = (db.exportQuotations || []).find(x => x.id === params.quotationId);
    if (!q) return { success: false, error: 'عرض السعر غير موجود' };
    if (q.status === 'converted') {
      return { success: false, error: `العرض ${q.quotationNumber} اتحوّل بالفعل — الأوامر: ${(q.productionOrders || []).map(o => o.orderNumber).join(' / ') || '—'}` };
    }
    if (q.status === 'rejected') return { success: false, error: `العرض ${q.quotationNumber} مرفوض — مفيش تحويل لأمر إنتاج` };
    if (!DATE_RE.test(params.expectedCompletionDate || '')) {
      return { success: false, error: 'تاريخ التسليم المتوقع مطلوب بصيغة YYYY-MM-DD' };
    }

    const warehouse = db.warehouses.find(w => w.type === 'export_finished' && w.active)
      || db.warehouses.find(w => w.type === 'export_finished');
    if (!warehouse) return { success: false, error: 'مفيش مخزن تام تصديري — اعمل مخزن نوعه «تام تصديري» الأول' };

    // كل البنود لازم يكون لها معادلة نشطة قبل ما ننشئ أي أمر — مفيش تحويل نصّه.
    const missing = q.lines.filter(l => !db.boms.some(b => (b.finishedItemId || b.productId) === l.itemId && b.active));
    if (missing.length > 0) {
      return {
        success: false,
        error: `مفيش معادلة تصنيع نشطة لـ ${missing.map(m => m.itemName).join(' / ')} — التحويل اتقفل كله، مفيش أمر إنتاج اتفتح`,
      };
    }

    const created: Array<{ id: string; orderNumber: string; itemName: string; quantity: number }> = [];
    for (const l of q.lines) {
      const res = ManufacturingEngine.createProductionOrder({
        productId: l.itemId,
        plannedQuantity: l.quantity,
        targetMarket: 'export',
        destinationWarehouseId: warehouse.id,
        expectedCompletionDate: params.expectedCompletionDate,
        notes: `من عرض سعر تصدير ${q.quotationNumber} — ${q.customerName}`,
        userId: guard.userId,
        userName: guard.userName,
        isTest: params.isTest,
      });
      if (!res.success || !res.order) {
        return {
          success: false,
          error: `تعذر فتح أمر إنتاج لـ ${l.itemName}: ${res.error || 'خطأ غير معروف'}${created.length ? ` — الأوامر اللي اتفتحت: ${created.map(c => c.orderNumber).join(' / ')}` : ''}`,
        };
      }
      created.push({ id: res.order.id, orderNumber: res.order.orderNumber, itemName: l.itemName, quantity: l.quantity });
    }

    const convertedAt = new Date().toISOString();
    erpDb.mutate(draft => {
      const target = (draft.exportQuotations || []).find(x => x.id === q.id);
      if (target) {
        target.status = 'converted';
        target.productionOrders = created;
        target.convertedAt = convertedAt;
        target.convertedByName = guard.userName;
      }
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: convertedAt,
        userId: guard.userId,
        userName: guard.userName,
        module: 'التصدير',
        action: 'update',
        recordId: q.id,
        description: `عرض سعر تصدير ${q.quotationNumber} اتحوّل لأوامر إنتاج: ${created.map(c => `${c.orderNumber} (${c.itemName} × ${c.quantity})`).join(' / ')}`,
      });
    });

    return {
      success: true,
      quotation: { ...q, status: 'converted', productionOrders: created, convertedAt },
      message: `اتفتح ${created.length} أمر إنتاج من ${q.quotationNumber}: ${created.map(c => c.orderNumber).join(' / ')}`,
    };
  }
}
