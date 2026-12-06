import React, { useState, useMemo } from 'react';
import { 
  BookOpen, Plus, RotateCcw, AlertTriangle, 
  CheckCircle2, Lock, Unlock, Search, Layers, FileText,
  Printer, Download, Calendar, Filter
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { AccountingEngine } from '../../services/accounting';
import { MasterDataService } from '../../services/masterData';
import { YearCloseService } from '../../services/yearClose';
import { FixedAssetService } from '../../services/fixedAssets';
import { PartnerService } from '../../services/partners';
import type { PartnerMovementType } from '../../types/erp';
import { AuthService } from '../../services/auth';
import { JournalEntry, Account, AccountingPeriod, isDebitNatureCategory, AccountCategory } from '../../types/erp';
import { printDocument } from '../printUtils';
import { usePagination } from '../usePagination';
import { Pager } from '../ui';
import { useDbVersion } from '../../hooks/useDbVersion';
import type { Drilldown } from '../../services/drilldown';

interface DrilldownProps {
  drilldown?: Drilldown | null;
  onClearDrilldown?: () => void;
}

export const AccountingView: React.FC<DrilldownProps> = ({ drilldown, onClearDrilldown }) => {
  const db = erpDb.getSnapshot();
  // erpDb mutates this same object in place, so memo dependencies on db arrays
  // never change on their own — the version is what makes them recompute.
  const dbVersion = useDbVersion();
  const [activeTab, setActiveTab] = useState<'journals' | 'ledger' | 'chart' | 'periods' | 'fixed_assets' | 'partners'>('journals');
  const [showAddJvModal, setShowAddJvModal] = useState(false);
  const [selectedJvDetails, setSelectedJvDetails] = useState<JournalEntry | null>(null);

  // Smart-Analyst drilldown: only the journal entries the note was about.
  const drillIds = drilldown && drilldown.tab === 'accounting' && drilldown.kind === 'journal_entry'
    ? new Set(drilldown.ids)
    : new Set<string>();
  const drillActive = drillIds.size > 0;

  // Fix 1 (speed-fix list): journal entries, newest-first, memoized + paged.
  const reversedJournalEntries = useMemo(() => {
    const list = db.journalEntries.slice().reverse();
    return drillIds.size > 0 ? list.filter(jv => drillIds.has(jv.id)) : list;
  }, [db.journalEntries, dbVersion, drilldown]);
  const { pageItems: pagedJournalEntries, page: journalsPage, setPage: setJournalsPage, pageCount: journalsPageCount } = usePagination(reversedJournalEntries, 50);

  // General Ledger Filters (Requirement 6)
  const nonHeaderAccounts = useMemo(() => db.accounts.filter(a => !a.isHeader), [db.accounts]);
  const [ledgerAccountId, setLedgerAccountId] = useState<string>(() => nonHeaderAccounts[0]?.id || 'acc-1101');
  const [ledgerFromDate, setLedgerFromDate] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().split('T')[0];
  });
  const [ledgerToDate, setLedgerToDate] = useState(() => new Date().toISOString().split('T')[0]);

  // Manual Journal Entry Form State
  const [jvDate, setJvDate] = useState(new Date().toISOString().split('T')[0]);
  const [jvRef, setJvRef] = useState('');
  const [jvDesc, setJvDesc] = useState('');
  const [lines, setLines] = useState<Array<{
    accountId: string;
    debit: number;
    credit: number;
    description: string;
  }>>([
    { accountId: 'acc-1101', debit: 1000, credit: 0, description: '' },
    { accountId: 'acc-4101', debit: 0, credit: 1000, description: '' },
  ]);

  const [formError, setFormError] = useState<string | null>(null);

  // BUG-1 of the 2026-12-06 live test report: the chart-of-accounts tree had no
  // way to add an account at all — not even for the Super Admin — so a company
  // could never extend its chart from the UI.
  const [showAddAccount, setShowAddAccount] = useState(false);
  const [newAccCode, setNewAccCode] = useState('');
  const [newAccNameAr, setNewAccNameAr] = useState('');
  const [newAccNameEn, setNewAccNameEn] = useState('');
  const [newAccCategory, setNewAccCategory] = useState<AccountCategory>('Assets');
  const [newAccParentId, setNewAccParentId] = useState('');
  const [newAccIsHeader, setNewAccIsHeader] = useState(false);
  const [addAccError, setAddAccError] = useState<string | null>(null);

  const resetAddAccountForm = () => {
    setNewAccCode('');
    setNewAccNameAr('');
    setNewAccNameEn('');
    setNewAccCategory('Assets');
    setNewAccParentId('');
    setNewAccIsHeader(false);
    setAddAccError(null);
  };

  const handleCreateAccount = () => {
    const session = AuthService.getCurrentSession();
    const res = MasterDataService.createAccount({
      code: newAccCode,
      nameAr: newAccNameAr,
      nameEn: newAccNameEn,
      category: newAccCategory,
      parentId: newAccParentId || undefined,
      isHeader: newAccIsHeader,
      userId: session?.user.id,
      userName: session?.user.name,
    });
    if (!res.success) {
      setAddAccError(res.error || 'تعذر إضافة الحساب');
      return;
    }
    resetAddAccountForm();
    setShowAddAccount(false);
  };

  // YZ open-items #6: a brand-new company with no chart of accounts can't post
  // anything (every posting path references fixed account IDs like acc-1101),
  // and there's no in-app way to fix that other than this one-time action.
  const [bootstrapBusy, setBootstrapBusy] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const handleLoadDefaultChart = () => {
    setBootstrapBusy(true);
    setBootstrapError(null);
    const res = AccountingEngine.loadDefaultChartOfAccountsAndPeriod();
    setBootstrapBusy(false);
    if (!res.success) {
      setBootstrapError(res.error || 'تعذر تحميل دليل الحسابات الافتراضي');
      return;
    }
    alert(`تم تحميل دليل الحسابات الافتراضي (${res.accountsAdded} حساب)${res.periodsAdded ? ` وفتح فترة محاسبية (${res.periodsAdded})` : ''} بنجاح.`);
  };

  // Reversal state
  // BUG-5 fix (bug 7 of the 2026-12-06 report): the reversal reason was asked
  // through a native window.prompt, which closed itself before the reason could
  // be typed, so a journal could not be reversed from the UI at all. It is an
  // in-app dialog now, and the reversal is recorded against the signed-in user
  // instead of a hard-coded 'usr-admin' / 'رئيس الحسابات'.
  const [reverseTargetId, setReverseTargetId] = useState<string | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseError, setReverseError] = useState<string | null>(null);
  const [reverseNotice, setReverseNotice] = useState<string | null>(null);

  const openReverseJv = (jvId: string) => {
    setReverseTargetId(jvId);
    setReverseReason('');
    setReverseError(null);
  };

  const confirmReverseJv = () => {
    const jvId = reverseTargetId;
    if (!jvId) return;
    const reason = reverseReason.trim();
    if (!reason) {
      setReverseError('سبب الإلغاء إلزامي — يُحفظ في سجل التدقيق مع القيد العكسي.');
      return;
    }
    const session = AuthService.getCurrentSession();
    const res = AccountingEngine.reverseJournal(jvId, reason, session?.user.id, session?.user.name);
    if (!res.success) {
      setReverseError(res.error || 'فشل إجراء القيد العكسي');
      return;
    }
    setReverseTargetId(null);
    setReverseNotice('تم إنشاء القيد العكسي وإلغاء القيد الأصلي وتعديل الأرصدة بنجاح.');
  };

  const addLine = () => {
    setLines([...lines, { accountId: 'acc-1101', debit: 0, credit: 0, description: '' }]);
  };

  const removeLine = (idx: number) => {
    setLines(lines.filter((_, i) => i !== idx));
  };

  const updateLine = (idx: number, field: string, val: any) => {
    const updated = [...lines];
    updated[idx] = { ...updated[idx], [field]: val };
    setLines(updated);
  };

  const totalDebit = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const diff = Math.abs(totalDebit - totalCredit);
  const isBalanced = diff < 0.01 && totalDebit > 0;

  const handleSaveJv = () => {
    setFormError(null);
    const submittableLines = lines.map(l => {
      const acc = db.accounts.find(a => a.id === l.accountId);
      return {
        id: '',
        journalEntryId: '',
        accountId: l.accountId,
        accountCode: acc?.code || '',
        accountNameAr: acc?.nameAr || '',
        debit: Number(l.debit) || 0,
        credit: Number(l.credit) || 0,
        currency: 'EGP' as const,
        originalAmount: (Number(l.debit) || 0) + (Number(l.credit) || 0),
        exchangeRate: 1,
        description: l.description || jvDesc,
      };
    });

    const res = AccountingEngine.postJournal({
      date: jvDate,
      reference: jvRef,
      description: jvDesc,
      sourceDocumentType: 'manual_journal',
      lines: submittableLines,
    }, 'usr-admin', 'رئيس الحسابات');

    if (!res.success) {
      setFormError(res.error || 'حدث خطأ في ترحيل القيد');
      return;
    }

    setShowAddJvModal(false);
  };

  // YZ-41: opening a new period. The posting rule now rejects any date that no
  // period covers, so this is the way out — pick a month and open it.
  const [newPeriodMonth, setNewPeriodMonth] = useState<string>(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const handleCreatePeriod = () => {
    const [y, m] = newPeriodMonth.split('-').map(Number);
    if (!y || !m) { alert('اختر الشهر أولاً'); return; }
    const lastDay = new Date(y, m, 0).getDate();
    const res = AccountingEngine.createAccountingPeriod({
      startDate: `${newPeriodMonth}-01`,
      endDate: `${newPeriodMonth}-${String(lastDay).padStart(2, '0')}`,
      userId: 'usr-admin',
      userName: 'رئيس الحسابات',
    });
    if (!res.success) alert(res.error || 'تعذر فتح الفترة المالية');
  };

  const handleTogglePeriod = (periodId: string) => {
    // F15: period close/open goes through the guarded AccountingEngine API
    // (AuthorizationService 'accounting:cancel'), never a direct UI mutation.
    const period = db.accountingPeriods.find(x => x.id === periodId);
    if (!period) return;
    const res = AccountingEngine.setPeriodClosed(periodId, !period.isClosed, 'usr-admin', 'رئيس الحسابات');
    if (!res.success) {
      alert(res.error || 'تعذر تغيير حالة الفترة المالية');
    }
  };

  // YZ-64 — إقفال السنة المالية وترحيل الأرباح المحتجزة.
  // الشاشة بتعرض المعاينة قبل أي ترحيل، وسبب مكتوب إلزامي، والقيد بيتعمل في
  // YearCloseService (محمي بصلاحية المحاسبة ومحدود بالمشرف العام).
  const [fiscalYear, setFiscalYear] = useState<number>(() => new Date().getFullYear() - 1);
  const [closeReason, setCloseReason] = useState('');
  const [reopenReason, setReopenReason] = useState('');
  const [closeMsg, setCloseMsg] = useState<string | null>(null);
  const [closeErr, setCloseErr] = useState<string | null>(null);
  const fiscalYears = useMemo(() => {
    const years = YearCloseService.availableYears();
    return years.includes(fiscalYear) ? years : [...years, fiscalYear].sort((a, b) => b - a);
  }, [dbVersion, fiscalYear]);
  const yearPreview = useMemo(() => YearCloseService.preview(fiscalYear), [fiscalYear, dbVersion]);
  const yearCloses = useMemo(() => YearCloseService.listCloses(), [dbVersion]);
  const sessionUser = AuthService.getCurrentSession()?.user;

  const handleCloseYear = () => {
    setCloseMsg(null);
    setCloseErr(null);
    const res = YearCloseService.closeYear(fiscalYear, {
      reason: closeReason,
      userId: sessionUser?.id,
      userName: sessionUser?.name,
    });
    if (!res.success) { setCloseErr(res.error || 'تعذر إقفال السنة'); return; }
    setCloseReason('');
    setCloseMsg(res.message || 'تم إقفال السنة');
  };

  const handleReopenYear = (year: number) => {
    setCloseMsg(null);
    setCloseErr(null);
    const res = YearCloseService.reopenYear(year, {
      reason: reopenReason,
      userId: sessionUser?.id,
      userName: sessionUser?.name,
    });
    if (!res.success) { setCloseErr(res.error || 'تعذر إعادة فتح السنة'); return; }
    setReopenReason('');
    setCloseMsg(res.message || 'تم إعادة فتح السنة');
  };

  // YZ-65 — الأصول الثابتة والإهلاك: السجل، تشغيل الإهلاك الشهري، والاستبعاد.
  const fixedAssets = useMemo(() => FixedAssetService.list(), [dbVersion]);
  const [showFaModal, setShowFaModal] = useState(false);
  const [faName, setFaName] = useState('');
  const [faAccountId, setFaAccountId] = useState('acc-1210');
  const [faDate, setFaDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [faCost, setFaCost] = useState('');
  const [faSalvage, setFaSalvage] = useState('0');
  const [faLife, setFaLife] = useState('60');
  const [faPayFrom, setFaPayFrom] = useState<'cash' | 'bank' | 'none'>('cash');
  const [faBankId, setFaBankId] = useState('');
  const [faMsg, setFaMsg] = useState<string | null>(null);
  const [faErr, setFaErr] = useState<string | null>(null);
  const [faDepDate, setFaDepDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [disposeAssetId, setDisposeAssetId] = useState<string | null>(null);
  const [disposeDate, setDisposeDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [disposeProceeds, setDisposeProceeds] = useState('0');
  const [disposeMethod, setDisposeMethod] = useState<'sale' | 'scrap'>('sale');
  const [disposeReason, setDisposeReason] = useState('');
  const faAssetAccounts = db.accounts.filter(a => !a.isHeader && a.category === 'Assets' && a.parentId === 'acc-12');

  const handleCreateAsset = () => {
    setFaMsg(null); setFaErr(null);
    const res = FixedAssetService.create({
      nameAr: faName, assetAccountId: faAccountId, purchaseDate: faDate,
      cost: Number(faCost) || 0, salvageValue: Number(faSalvage) || 0,
      usefulLifeMonths: Number(faLife) || 0,
      payFrom: faPayFrom, bankAccountId: faPayFrom === 'bank' ? faBankId : undefined,
      userId: sessionUser?.id, userName: sessionUser?.name,
    });
    if (!res.success) { setFaErr(res.error || 'تعذر تسجيل الأصل'); return; }
    setShowFaModal(false);
    setFaName(''); setFaCost(''); setFaSalvage('0');
    setFaMsg(res.message || 'تم تسجيل الأصل');
  };

  const handleDepreciate = () => {
    setFaMsg(null); setFaErr(null);
    const res = FixedAssetService.depreciateDue({ asOfDate: faDepDate, userId: sessionUser?.id, userName: sessionUser?.name });
    if (!res.success) { setFaErr(res.error || 'تعذر ترحيل الإهلاك'); return; }
    setFaMsg(res.message || 'تم الإهلاك');
  };

  const handleDispose = () => {
    if (!disposeAssetId) return;
    setFaMsg(null); setFaErr(null);
    const res = FixedAssetService.dispose({
      assetId: disposeAssetId, date: disposeDate, proceeds: Number(disposeProceeds) || 0,
      method: disposeMethod, reason: disposeReason,
      userId: sessionUser?.id, userName: sessionUser?.name,
    });
    if (!res.success) { setFaErr(res.error || 'تعذر استبعاد الأصل'); return; }
    setDisposeAssetId(null); setDisposeReason(''); setDisposeProceeds('0');
    setFaMsg(res.message || 'تم الاستبعاد');
  };

  // YZ-66 — الشركاء وجاري حساباتهم والمسحوبات.
  const partnerRows = useMemo(() => PartnerService.balances(), [dbVersion]);
  const partnerMovements = useMemo(() => (db.partnerMovements || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 12), [dbVersion]);
  const [showPartnerModal, setShowPartnerModal] = useState(false);
  const [partnerName, setPartnerName] = useState('');
  const [partnerShare, setPartnerShare] = useState('0');
  const [partnerPhone, setPartnerPhone] = useState('');
  const [movePartnerId, setMovePartnerId] = useState<string | null>(null);
  const [moveType, setMoveType] = useState<PartnerMovementType>('deposit');
  const [moveDate, setMoveDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [moveAmount, setMoveAmount] = useState('');
  const [moveMethod, setMoveMethod] = useState<'cash' | 'bank'>('cash');
  const [moveBankId, setMoveBankId] = useState('');
  const [moveDesc, setMoveDesc] = useState('');
  const [partnerMsg, setPartnerMsg] = useState<string | null>(null);
  const [partnerErr, setPartnerErr] = useState<string | null>(null);

  const handleCreatePartner = () => {
    setPartnerMsg(null); setPartnerErr(null);
    const res = PartnerService.createPartner({
      name: partnerName, sharePercent: Number(partnerShare) || 0, phone: partnerPhone,
      userId: sessionUser?.id, userName: sessionUser?.name,
    });
    if (!res.success) { setPartnerErr(res.error || 'تعذر تسجيل الشريك'); return; }
    setShowPartnerModal(false); setPartnerName(''); setPartnerShare('0'); setPartnerPhone('');
    setPartnerMsg(res.message || 'تم تسجيل الشريك');
  };

  const openPartnerMove = (partnerId: string, type: PartnerMovementType) => {
    setMovePartnerId(partnerId); setMoveType(type); setMoveAmount(''); setMoveDesc(''); setPartnerErr(null);
    setMoveDate(new Date().toISOString().split('T')[0]);
  };

  const handlePartnerMove = () => {
    if (!movePartnerId) return;
    setPartnerMsg(null); setPartnerErr(null);
    const base = {
      partnerId: movePartnerId, date: moveDate,
      userId: sessionUser?.id, userName: sessionUser?.name,
    };
    const amount = Number(moveAmount) || 0;
    const res =
      moveType === 'deposit' ? PartnerService.deposit({ ...base, amount, method: moveMethod, bankAccountId: moveMethod === 'bank' ? moveBankId : undefined, description: moveDesc })
      : moveType === 'withdrawal' ? PartnerService.withdraw({ ...base, amount, method: moveMethod, bankAccountId: moveMethod === 'bank' ? moveBankId : undefined, description: moveDesc })
      : moveType === 'drawing_close' ? PartnerService.closeDrawings({ ...base, amount: amount || undefined, description: moveDesc })
      : PartnerService.distributeProfit({ ...base, amount, description: moveDesc });
    if (!res.success) { setPartnerErr(res.error || 'تعذر تنفيذ الحركة'); return; }
    setMovePartnerId(null); setMoveAmount(''); setMoveDesc('');
    setPartnerMsg(res.message || 'تم تنفيذ الحركة');
  };

  // Requirement 6: General Ledger Computation from actual posted journal entries & lines
  const selectedLedgerAccount = db.accounts.find(a => a.id === ledgerAccountId);

  const ledgerData = useMemo(() => {
    if (!selectedLedgerAccount) {
      return {
        openingBalance: 0,
        entries: [],
        totalDebit: 0,
        totalCredit: 0,
        closingBalance: 0,
        isDebitNormal: true,
      };
    }

    const isDebitNormal = isDebitNatureCategory(selectedLedgerAccount.category);
    const fromDate = ledgerFromDate ? new Date(ledgerFromDate) : new Date('2000-01-01');
    const toDate = ledgerToDate ? new Date(ledgerToDate) : new Date('2099-12-31');
    toDate.setHours(23, 59, 59, 999);

    // 1. Calculate Opening Balance from all posted journal entries before From Date
    let opening = 0;
    db.journalEntries
      .filter(jv => jv.isPosted && !jv.isReversed && new Date(jv.date) < fromDate)
      .forEach(jv => {
        jv.lines
          .filter(l => l.accountId === selectedLedgerAccount.id)
          .forEach(line => {
            if (isDebitNormal) {
              opening += (line.debit - line.credit);
            } else {
              opening += (line.credit - line.debit);
            }
          });
      });

    // 2. Collect transactions within date range
    interface LedgerRow {
      id: string;
      date: string;
      entryNumber: string;
      sourceDocument: string;
      description: string;
      debit: number;
      credit: number;
      runningBalance: number;
    }

    const rawRows: Array<Omit<LedgerRow, 'runningBalance'>> = [];

    db.journalEntries
      .filter(jv => jv.isPosted && !jv.isReversed)
      .forEach(jv => {
        const d = new Date(jv.date);
        if (d >= fromDate && d <= toDate) {
          jv.lines
            .filter(l => l.accountId === selectedLedgerAccount.id)
            .forEach((line, idx) => {
              rawRows.push({
                id: `${jv.id}-${idx}`,
                date: jv.date,
                entryNumber: jv.entryNumber,
                sourceDocument: jv.reference || jv.sourceDocumentType,
                description: line.description || jv.description,
                debit: line.debit,
                credit: line.credit,
              });
            });
        }
      });

    // Sort chronologically
    rawRows.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    let running = opening;
    let totalDebit = 0;
    let totalCredit = 0;

    const entries: LedgerRow[] = rawRows.map(row => {
      totalDebit += row.debit;
      totalCredit += row.credit;
      if (isDebitNormal) {
        running = running + row.debit - row.credit;
      } else {
        running = running + row.credit - row.debit;
      }
      return {
        ...row,
        runningBalance: running,
      };
    });

    const closingBalance = running;

    return {
      openingBalance: opening,
      entries,
      totalDebit,
      totalCredit,
      closingBalance,
      isDebitNormal,
    };
  }, [selectedLedgerAccount, ledgerFromDate, ledgerToDate, db.journalEntries, dbVersion]);

  // Export General Ledger to CSV
  const handleExportLedgerCSV = () => {
    if (!selectedLedgerAccount) return;
    const headers = ['التاريخ', 'رقم القيد', 'المستند المصدر', 'البيان والشرح', 'مدين', 'دائن', 'الرصيد'];
    const rows = ledgerData.entries.map(e => [
      e.date,
      e.entryNumber,
      `"${(e.sourceDocument || '').replace(/"/g, '""')}"`,
      `"${e.description.replace(/"/g, '""')}"`,
      e.debit.toFixed(2),
      e.credit.toFixed(2),
      e.runningBalance.toFixed(2),
    ]);

    const csvContent = '\uFEFF' + [
      `"كشف حساب الأستاذ العام: ${selectedLedgerAccount.nameAr} (${selectedLedgerAccount.code})"`,
      `"الفترة من: ${ledgerFromDate} إلى: ${ledgerToDate}"`,
      `"الرصيد الافتتاحي: ${ledgerData.openingBalance.toFixed(2)} ج.م"`,
      headers.join(','),
      ...rows.map(r => r.join(',')),
      `"الإجمالي","","","إجمالي الحركات",${ledgerData.totalDebit.toFixed(2)},${ledgerData.totalCredit.toFixed(2)},${ledgerData.closingBalance.toFixed(2)}`,
      `"الرصيد الختامي: ${ledgerData.closingBalance.toFixed(2)} ج.م (${ledgerData.isDebitNormal ? 'مدين' : 'دائن'})"`,
    ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `كشف_حساب_الأستاذ_${selectedLedgerAccount.code}_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePrintLedger = () => {
    printDocument();
  };

  return (
    <div className="space-y-6 text-right">
      {drillActive && (
        <div className="flex items-start justify-between gap-3 rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 text-xs text-amber-950">
          <div>
            <div className="font-black">مفلتر على مستندات ملاحظة المحلل الذكي ({drillIds.size})</div>
            <div className="mt-0.5 leading-relaxed">{drilldown?.label}</div>
          </div>
          <button onClick={onClearDrilldown} className="shrink-0 px-3 py-1.5 rounded-lg bg-white border border-amber-300 font-bold hover:bg-amber-100">
            إلغاء الفلتر
          </button>
        </div>
      )}

      {/* YZ open-items #6: new empty company — no chart of accounts yet */}
      {db.accounts.length === 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-bold text-amber-900">
                لا يوجد دليل حسابات في هذه الشركة بعد — أي عملية ترحيل (فواتير، سندات، قيود) هتفشل لحد ما يتم تحميل دليل الحسابات.
              </p>
              <p className="text-xs text-amber-800 mt-1">
                هذا الإجراء بيحمّل دليل الحسابات الافتراضي (نفس اللي بيتحمّل تلقائيًا عند بدء شركة جديدة) وفترة محاسبية مفتوحة، مرة واحدة فقط.
              </p>
              {bootstrapError && <p className="text-xs font-bold text-rose-700 mt-1">{bootstrapError}</p>}
            </div>
          </div>
          <button
            onClick={handleLoadDefaultChart}
            disabled={bootstrapBusy}
            className="shrink-0 px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs shadow-md transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {bootstrapBusy ? 'جاري التحميل...' : 'تحميل دليل الحسابات الافتراضي وفتح فترة محاسبية'}
          </button>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-black text-slate-900">محرك المحاسبة ودفتر الأستاذ العام (General Ledger)</h2>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-900 text-white font-bold">
              القيد المزدوج الإلزامي
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            دفتر اليومية، كشف حساب الأستاذ بالرصيد التراكمي المستمر، دليل الحسابات الشجري، وإقفال الفترات المالية
          </p>
        </div>

        <div className="flex items-center gap-2">
          {activeTab === 'ledger' && (
            <>
              <button
                onClick={handlePrintLedger}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs border border-slate-300 transition cursor-pointer"
                title="طباعة كشف حساب الأستاذ"
              >
                <Printer className="w-4 h-4" />
                <span className="hidden sm:inline">طباعة</span>
              </button>
              <button
                onClick={handleExportLedgerCSV}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-xs border border-emerald-300 transition cursor-pointer"
                title="تصدير إكسل / CSV"
              >
                <Download className="w-4 h-4" />
                <span className="hidden sm:inline">تصدير Excel</span>
              </button>
            </>
          )}

          <button
            onClick={() => {
              setFormError(null);
              setShowAddJvModal(true);
            }}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>قيد يومية يدوي متزن</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => setActiveTab('journals')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'journals' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          دفتر اليومية العامة ({db.journalEntries.length})
        </button>
        <button
          onClick={() => setActiveTab('ledger')}
          className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'ledger' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <BookOpen className="w-3.5 h-3.5" />
          <span>كشف حساب الأستاذ (General Ledger)</span>
        </button>
        <button
          onClick={() => setActiveTab('chart')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'chart' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          دليل الحسابات الشجري ({db.accounts.length})
        </button>
        <button
          onClick={() => setActiveTab('periods')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'periods' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          الفترات المالية والإقفال ({db.accountingPeriods.length})
        </button>
        <button
          onClick={() => setActiveTab('fixed_assets')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'fixed_assets' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          الأصول الثابتة والإهلاك ({(db.fixedAssets || []).length})
        </button>
        <button
          onClick={() => setActiveTab('partners')}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'partners' ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          جاري الشركاء والمسحوبات ({(db.partners || []).length})
        </button>
      </div>

      {/* TAB 1: JOURNAL ENTRIES */}
      {activeTab === 'journals' && (
        <div className="print-area bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3.5">رقم القيد</th>
                <th className="p-3.5">التاريخ</th>
                <th className="p-3.5">المرجع</th>
                <th className="p-3.5">البيان والشرح</th>
                <th className="p-3.5 text-center">إجمالي المدين (ج.م)</th>
                <th className="p-3.5 text-center">إجمالي الدائن (ج.م)</th>
                <th className="p-3.5 text-center">حالة القيد</th>
                <th className="p-3.5 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {db.journalEntries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    لا توجد قيود يومية مسجلة حالياً
                  </td>
                </tr>
              ) : (
                pagedJournalEntries.map(jv => (
                  <tr key={jv.id} className={`hover:bg-slate-50 transition ${jv.isReversed ? 'bg-rose-50/40 text-slate-400' : ''}`}>
                    <td className="p-3.5 font-mono font-bold text-slate-900">{jv.entryNumber}</td>
                    <td className="p-3.5 text-slate-600">{jv.date}</td>
                    <td className="p-3.5 font-mono text-slate-600">{jv.reference || '-'}</td>
                    <td className="p-3.5 font-semibold text-slate-800">{jv.description}</td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-900">
                      {jv.totalDebit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                    </td>
                    <td className="p-3.5 text-center font-mono font-bold text-slate-900">
                      {jv.totalCredit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                    </td>
                    <td className="p-3.5 text-center">
                      {jv.isReversed ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-rose-100 text-rose-700">
                          ملغى بقيد عكسي
                        </span>
                      ) : jv.sourceDocumentType === 'journal_reversal' ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-slate-200 text-slate-700">
                          قيد عكسي (غير قابل للعكس مجدداً)
                        </span>
                      ) : (
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800">
                          مرحل نهائي
                        </span>
                      )}
                    </td>
                    <td className="p-3.5 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <button
                          onClick={() => setSelectedJvDetails(jv)}
                          className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg text-xs cursor-pointer"
                        >
                          عرض الأطراف
                        </button>
                        {!jv.isReversed && jv.sourceDocumentType !== 'journal_reversal' && (
                          <button
                            onClick={() => openReverseJv(jv.id)}
                            title="إلغاء عبر قيد عكسي Reversal"
                            className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold rounded-lg text-xs border border-rose-200 cursor-pointer"
                          >
                            عكس وإلغاء
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          <Pager page={journalsPage} pageCount={journalsPageCount} totalCount={reversedJournalEntries.length} onPageChange={setJournalsPage} itemLabel="قيد" />
        </div>
      )}

      {/* TAB 2: GENERAL LEDGER (REQUIREMENT 6) */}
      {activeTab === 'ledger' && (
        <div className="space-y-5">
          {/* Account & Date Filters */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            {/* Account Selector */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">الحساب المحاسبي (Account)</label>
              <select
                value={ledgerAccountId}
                onChange={(e) => setLedgerAccountId(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold focus:bg-white focus:outline-none"
              >
                {nonHeaderAccounts.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.code} - {a.nameAr} ({a.category})
                  </option>
                ))}
              </select>
            </div>

            {/* From Date */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">من تاريخ (From Date)</label>
              <input
                type="date"
                value={ledgerFromDate}
                onChange={(e) => setLedgerFromDate(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
              />
            </div>

            {/* To Date */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">إلى تاريخ (To Date)</label>
              <input
                type="date"
                value={ledgerToDate}
                onChange={(e) => setLedgerToDate(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          {/* Account Summary Cards */}
          {selectedLedgerAccount && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">
              {/* Opening Balance */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
                <span className="text-[11px] text-slate-500 font-medium">الرصيد الافتتاحي (Opening)</span>
                <div className="text-lg font-black text-slate-900 font-mono mt-1">
                  {ledgerData.openingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5">قبل {ledgerFromDate}</div>
              </div>

              {/* Total Debit */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
                <span className="text-[11px] text-slate-500 font-medium">إجمالي المدين (Total Debit)</span>
                <div className="text-lg font-black text-emerald-700 font-mono mt-1">
                  {ledgerData.totalDebit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
                </div>
                <div className="text-[10px] text-emerald-600 mt-0.5">حركات مدينة بالفترة</div>
              </div>

              {/* Total Credit */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
                <span className="text-[11px] text-slate-500 font-medium">إجمالي الدائن (Total Credit)</span>
                <div className="text-lg font-black text-rose-700 font-mono mt-1">
                  {ledgerData.totalCredit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  <span className="text-xs font-normal text-slate-500 mr-1">ج.م</span>
                </div>
                <div className="text-[10px] text-rose-600 mt-0.5">حركات دائنة بالفترة</div>
              </div>

              {/* Closing Balance */}
              <div className="p-4 rounded-2xl bg-slate-900 text-white shadow-md">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-slate-300 font-medium">الرصيد الختامي (Closing)</span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-amber-400 font-bold border border-slate-700">
                    طبيعة: {ledgerData.isDebitNormal ? 'مدين' : 'دائن'}
                  </span>
                </div>
                <div className="text-lg font-black text-amber-400 font-mono mt-1">
                  {ledgerData.closingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  <span className="text-xs font-normal text-slate-300 mr-1">ج.م</span>
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5">حتى تاريخ {ledgerToDate}</div>
              </div>
            </div>
          )}

          {/* Ledger Table */}
          <div className="print-area bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-xs text-slate-900">
                  دفتر أستاذ الحساب: {selectedLedgerAccount?.nameAr} ({selectedLedgerAccount?.code})
                </h3>
                <span className="text-[11px] text-slate-500">
                  كافة الحركات المرحلة بالقيود المحاسبية مع الرصيد بعد كل قيد (Running Balance)
                </span>
              </div>
              <div className="text-xs font-mono font-bold text-slate-700 bg-white px-3 py-1 rounded-xl border border-slate-200">
                الفترة: {ledgerFromDate} إلى {ledgerToDate}
              </div>
            </div>

            <table className="w-full text-right text-xs">
              <thead className="bg-slate-100 border-b border-slate-200 text-slate-700 font-bold">
                <tr>
                  <th className="p-3">التاريخ</th>
                  <th className="p-3">رقم القيد</th>
                  <th className="p-3">المستند المصدر</th>
                  <th className="p-3">البيان والشرح</th>
                  <th className="p-3 text-center">مدين</th>
                  <th className="p-3 text-center">دائن</th>
                  <th className="p-3 text-center bg-slate-200/50">الرصيد التراكمي</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {/* Opening Balance Row */}
                <tr className="bg-amber-50/40 font-bold text-slate-800">
                  <td className="p-3 font-mono text-slate-500">{ledgerFromDate}</td>
                  <td className="p-3 font-mono">-</td>
                  <td className="p-3">-</td>
                  <td className="p-3">
                    <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-800 text-[10px] font-bold">
                      رصيد أول المدة المنقول
                    </span>
                  </td>
                  <td className="p-3 text-center font-mono">-</td>
                  <td className="p-3 text-center font-mono">-</td>
                  <td className="p-3 text-center font-mono font-black text-slate-900 bg-amber-50/80">
                    {ledgerData.openingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  </td>
                </tr>

                {/* Ledger Entries */}
                {ledgerData.entries.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-slate-400">
                      لا توجد قيود مرحلة على هذا الحساب خلال الفترة المحددة
                    </td>
                  </tr>
                ) : (
                  ledgerData.entries.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50 transition">
                      <td className="p-3 font-mono text-slate-600">{entry.date}</td>
                      <td className="p-3 font-mono font-bold text-slate-900">{entry.entryNumber}</td>
                      <td className="p-3 font-mono text-slate-600">{entry.sourceDocument}</td>
                      <td className="p-3 text-slate-700">{entry.description}</td>
                      <td className="p-3 text-center font-mono font-bold text-emerald-700">
                        {entry.debit > 0 ? entry.debit.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : '-'}
                      </td>
                      <td className="p-3 text-center font-mono font-bold text-rose-700">
                        {entry.credit > 0 ? entry.credit.toLocaleString('ar-EG', { maximumFractionDigits: 2 }) : '-'}
                      </td>
                      <td className="p-3 text-center font-mono font-black text-slate-900 bg-slate-50">
                        {entry.runningBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                      </td>
                    </tr>
                  ))
                )}

                {/* Summary Totals Row */}
                <tr className="bg-slate-100 border-t-2 border-slate-300 font-bold text-slate-900">
                  <td colSpan={4} className="p-3 text-right">
                    إجمالي حركات الفترة والرصيد الختامي:
                  </td>
                  <td className="p-3 text-center font-mono font-black text-emerald-800">
                    {ledgerData.totalDebit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  </td>
                  <td className="p-3 text-center font-mono font-black text-rose-800">
                    {ledgerData.totalCredit.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                  </td>
                  <td className="p-3 text-center font-mono font-black text-slate-900 bg-slate-200">
                    {ledgerData.closingBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: CHART OF ACCOUNTS */}
      {activeTab === 'chart' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 className="font-bold text-xs text-slate-800">دليل الحسابات المحاسبي الشجري الكامل</h3>
              <p className="text-[11px] text-slate-500">الأصول، الخصوم، حقوق الملكية، الإيرادات، تكلفة المبيعات، والمصروفات</p>
            </div>
            <button
              onClick={() => { resetAddAccountForm(); setShowAddAccount(true); }}
              className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 transition cursor-pointer flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              إضافة حساب
            </button>
          </div>

          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3">رقم الحساب (Code)</th>
                <th className="p-3">اسم الحساب العربي</th>
                <th className="p-3">English Name</th>
                <th className="p-3">التصنيف</th>
                <th className="p-3 text-center">طبيعة الحساب</th>
                <th className="p-3 text-center">الرصيد الدفتري الحالي (ج.م)</th>
                <th className="p-3 text-center">كشف الأستاذ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {db.accounts.map(acc => {
                const isHead = acc.isHeader;
                const indentClass = acc.level === 1 ? 'font-black text-slate-900 bg-slate-50/80 text-sm' : acc.level === 2 ? 'font-bold text-slate-800 pr-6' : 'pr-12 text-slate-700';
                return (
                  <tr key={acc.id} className={`hover:bg-slate-50 ${isHead ? 'bg-slate-50/50' : ''}`}>
                    <td className="p-3 font-mono font-bold">{acc.code}</td>
                    <td className={`p-3 ${indentClass}`}>{acc.nameAr}</td>
                    <td className="p-3 text-slate-500 font-sans text-[11px]">{acc.nameEn}</td>
                    <td className="p-3 font-medium text-slate-600">{acc.category}</td>
                    <td className="p-3 text-center">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        isDebitNatureCategory(acc.category)
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-indigo-50 text-indigo-700'
                      }`}>
                        {isDebitNatureCategory(acc.category) ? 'مدين' : 'دائن'}
                      </span>
                    </td>
                    <td className="p-3 text-center font-mono font-bold">
                      {acc.currentBalance.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                    </td>
                    <td className="p-3 text-center">
                      {!acc.isHeader && (
                        <button
                          onClick={() => {
                            setLedgerAccountId(acc.id);
                            setActiveTab('ledger');
                          }}
                          className="px-2 py-1 rounded bg-amber-50 hover:bg-amber-100 text-amber-900 text-[11px] font-bold border border-amber-200 cursor-pointer"
                        >
                          كشف الأستاذ
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 4: PERIODS */}
      {activeTab === 'periods' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
            <div>
              <h3 className="font-bold text-xs text-slate-800">إدارة الفترات المالية والإقفال المحاسبي</h3>
              <p className="text-[11px] text-slate-500">منع الترحيل نهائياً على الفترات المغلقة وإقفال الأرباح المرحلة</p>
            </div>
          </div>

          <div className="p-3 bg-white border-b border-slate-200 flex flex-wrap items-center gap-2 text-xs">
            <Calendar className="w-4 h-4 text-slate-500" />
            <span className="font-bold text-slate-700">فتح فترة مالية جديدة:</span>
            <input
              type="month"
              value={newPeriodMonth}
              onChange={e => setNewPeriodMonth(e.target.value)}
              className="border border-slate-300 rounded-lg px-2 py-1 text-xs"
            />
            <button
              onClick={handleCreatePeriod}
              className="px-3 py-1 rounded-lg text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 transition cursor-pointer flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              فتح الفترة
            </button>
            <span className="text-[11px] text-slate-500">أي تاريخ خارج الفترات المعروضة مرفوض عند الترحيل</span>
          </div>

          <table className="w-full text-right text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-3.5">كود الفترة</th>
                <th className="p-3.5">اسم الفترة</th>
                <th className="p-3.5 text-center">تاريخ البداية</th>
                <th className="p-3.5 text-center">تاريخ النهاية</th>
                <th className="p-3.5 text-center">حالة الفترة</th>
                <th className="p-3.5 text-center">تاريخ الإقفال</th>
                <th className="p-3.5 text-center">إجراءات الإقفال</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {db.accountingPeriods.map(p => (
                <tr key={p.id} className="hover:bg-slate-50">
                  <td className="p-3.5 font-mono font-bold text-slate-900">{p.code}</td>
                  <td className="p-3.5 font-bold text-slate-800">{p.nameAr}</td>
                  <td className="p-3.5 text-center text-slate-600">{p.startDate}</td>
                  <td className="p-3.5 text-center text-slate-600">{p.endDate}</td>
                  <td className="p-3.5 text-center">
                    {p.isClosed ? (
                      <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-rose-100 text-rose-800 flex items-center justify-center gap-1 w-max mx-auto">
                        <Lock className="w-3 h-3" />
                        <span>مغلقة ومحمية</span>
                      </span>
                    ) : (
                      <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800 flex items-center justify-center gap-1 w-max mx-auto">
                        <Unlock className="w-3 h-3" />
                        <span>مفتوحة للترحيل</span>
                      </span>
                    )}
                  </td>
                  <td className="p-3.5 text-center text-slate-500 font-mono text-[11px]">
                    {p.closedAt ? p.closedAt.split('T')[0] : '-'}
                  </td>
                  <td className="p-3.5 text-center">
                    <button
                      onClick={() => handleTogglePeriod(p.id)}
                      className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                        p.isClosed 
                          ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200' 
                          : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200'
                      }`}
                    >
                      {p.isClosed ? 'إعادة فتح الفترة' : 'إقفال الفترة المحاسبية'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* YZ-64 — إقفال السنة المالية وترحيل الأرباح المحتجزة */}
          <div className="border-t border-slate-200 p-4 space-y-3 bg-slate-50/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-xs text-slate-800 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-slate-600" />
                  <span>إقفال السنة المالية وترحيل الأرباح المحتجزة</span>
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  قيد واحد بتاريخ ٣١/١٢ بيقفل كل حسابات الإيرادات والمصروفات على حساب 3102 — مفيش حذف، وإعادة الفتح بقيد عكسي.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-[11px] font-bold text-slate-700">السنة</label>
                <select
                  value={fiscalYear}
                  onChange={e => { setFiscalYear(Number(e.target.value)); setCloseMsg(null); setCloseErr(null); }}
                  className="border border-slate-300 rounded-lg px-2 py-1 text-xs font-mono"
                >
                  {fiscalYears.map(y => <option key={y} value={y}>{y}</option>)}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="p-3 rounded-xl bg-white border border-slate-200">
                <span className="text-[10px] text-slate-500 font-bold">إجمالي الإيرادات</span>
                <div className="text-sm font-black font-mono text-emerald-700 mt-0.5">{yearPreview.revenueTotal.toLocaleString('ar-EG')}</div>
              </div>
              <div className="p-3 rounded-xl bg-white border border-slate-200">
                <span className="text-[10px] text-slate-500 font-bold">إجمالي المصروفات</span>
                <div className="text-sm font-black font-mono text-rose-700 mt-0.5">{yearPreview.expenseTotal.toLocaleString('ar-EG')}</div>
              </div>
              <div className="p-3 rounded-xl bg-white border border-slate-200">
                <span className="text-[10px] text-slate-500 font-bold">صافي {yearPreview.netProfit >= 0 ? 'الربح' : 'الخسارة'}</span>
                <div className={`text-sm font-black font-mono mt-0.5 ${yearPreview.netProfit >= 0 ? 'text-emerald-800' : 'text-rose-800'}`}>
                  {Math.abs(yearPreview.netProfit).toLocaleString('ar-EG')}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-white border border-slate-200">
                <span className="text-[10px] text-slate-500 font-bold">الحساب المقابل</span>
                <div className="text-[11px] font-black text-slate-800 mt-1">{yearPreview.retainedEarningsNameAr || '3102 — غير موجود'}</div>
              </div>
            </div>

            {yearPreview.lines.length > 0 && (
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden max-h-56 overflow-y-auto">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-100 text-slate-600 sticky top-0">
                    <tr>
                      <th className="p-2 text-right font-bold">الحساب</th>
                      <th className="p-2 text-center font-bold">الرصيد</th>
                      <th className="p-2 text-center font-bold">مدين الإقفال</th>
                      <th className="p-2 text-center font-bold">دائن الإقفال</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {yearPreview.lines.map(l => (
                      <tr key={l.accountId}>
                        <td className="p-2 text-slate-700"><span className="font-mono font-bold">{l.accountCode}</span> — {l.accountNameAr}</td>
                        <td className="p-2 text-center font-mono text-slate-600">{l.balance.toLocaleString('ar-EG')}</td>
                        <td className="p-2 text-center font-mono text-slate-800">{l.debit ? l.debit.toLocaleString('ar-EG') : '-'}</td>
                        <td className="p-2 text-center font-mono text-slate-800">{l.credit ? l.credit.toLocaleString('ar-EG') : '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {yearPreview.blockers.length > 0 && (
              <div className="rounded-xl bg-amber-50 border border-amber-300 px-3 py-2 text-[11px] font-bold text-amber-900 space-y-1">
                {yearPreview.blockers.map((b, i) => (
                  <div key={i} className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{b}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={closeReason}
                onChange={e => setCloseReason(e.target.value)}
                placeholder="سبب إقفال السنة (إلزامي — بيتسجل في سجل العمليات)"
                className="flex-1 min-w-[240px] border border-slate-300 rounded-lg px-2 py-1.5 text-xs"
              />
              <button
                onClick={handleCloseYear}
                disabled={!yearPreview.canClose || closeReason.trim().length < 3}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                تنفيذ إقفال سنة {fiscalYear}
              </button>
            </div>

            {closeMsg && (
              <div className="rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-[11px] font-bold text-emerald-800 flex items-start gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>{closeMsg}</span>
              </div>
            )}
            {closeErr && (
              <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-[11px] font-bold text-rose-800 flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>{closeErr}</span>
              </div>
            )}

            {yearCloses.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-[11px] font-bold text-slate-700">السنوات المقفولة</span>
                {yearCloses.map(c => (
                  <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white border border-slate-200 px-3 py-2 text-[11px]">
                    <div className="text-slate-700">
                      <span className="font-black font-mono">سنة {c.year}</span>
                      <span className="mx-1">—</span>
                      <span className="font-mono">{c.closingEntryNumber}</span>
                      <span className="mx-1">—</span>
                      <span>صافي {c.netProfit >= 0 ? 'ربح' : 'خسارة'} <span className="font-mono font-bold">{Math.abs(c.netProfit).toLocaleString('ar-EG')}</span></span>
                      <span className="mx-1">—</span>
                      <span className="text-slate-500">{c.closedAt.slice(0, 10)} بواسطة {c.closedByUserName || '-'}</span>
                      {c.reopenedAt && (
                        <span className="mr-2 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-bold">اتعاد فتحها {c.reopenedAt.slice(0, 10)} بقيد {c.reopenEntryNumber}</span>
                      )}
                    </div>
                    {!c.reopenedAt && (
                      <button
                        onClick={() => handleReopenYear(c.year)}
                        disabled={reopenReason.trim().length < 3}
                        className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-900 border border-amber-300 font-bold disabled:opacity-40"
                      >
                        إعادة فتح
                      </button>
                    )}
                  </div>
                ))}
                <input
                  type="text"
                  value={reopenReason}
                  onChange={e => setReopenReason(e.target.value)}
                  placeholder="سبب إعادة الفتح (إلزامي قبل أي إعادة فتح)"
                  className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs"
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 5: FIXED ASSETS (YZ-65) */}
      {activeTab === 'fixed_assets' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-bold text-xs text-slate-800">سجل الأصول الثابتة والإهلاك</h3>
              <p className="text-[11px] text-slate-500">إهلاك شهري بقسط ثابت (6110 / 1299)، والاستبعاد بيطلع الأصل ويرحّل الفرق ربح 4106 أو خسارة 7102.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input type="date" value={faDepDate} onChange={e => setFaDepDate(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1 text-xs font-mono" />
              <button onClick={handleDepreciate} className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-700 text-white hover:bg-emerald-800">تشغيل الإهلاك حتى التاريخ</button>
              <button onClick={() => { setShowFaModal(true); setFaErr(null); }} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white hover:bg-slate-800">
                <Plus className="w-3.5 h-3.5" />
                أصل جديد
              </button>
            </div>
          </div>

          {faMsg && <div className="m-3 rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-[11px] font-bold text-emerald-800">{faMsg}</div>}
          {faErr && <div className="m-3 rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-[11px] font-bold text-rose-800">{faErr}</div>}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3">
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">عدد الأصول النشطة</span>
              <div className="text-sm font-black font-mono text-slate-900 mt-0.5">{fixedAssets.filter(a => a.status === 'active').length}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">إجمالي التكلفة</span>
              <div className="text-sm font-black font-mono text-slate-900 mt-0.5">{fixedAssets.reduce((s, a) => s + a.cost, 0).toLocaleString('ar-EG')}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">مجمع الإهلاك</span>
              <div className="text-sm font-black font-mono text-amber-700 mt-0.5">{fixedAssets.reduce((s, a) => s + a.accumulatedDepreciation, 0).toLocaleString('ar-EG')}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">القيمة الدفترية</span>
              <div className="text-sm font-black font-mono text-emerald-800 mt-0.5">{fixedAssets.reduce((s, a) => s + a.bookValue, 0).toLocaleString('ar-EG')}</div>
            </div>
          </div>

          <table className="w-full text-right text-[11px]">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-2.5">الكود</th>
                <th className="p-2.5">الأصل</th>
                <th className="p-2.5">الحساب</th>
                <th className="p-2.5 text-center">الشراء</th>
                <th className="p-2.5 text-center">التكلفة</th>
                <th className="p-2.5 text-center">القسط الشهري</th>
                <th className="p-2.5 text-center">مجمع الإهلاك</th>
                <th className="p-2.5 text-center">القيمة الدفترية</th>
                <th className="p-2.5 text-center">آخر شهر</th>
                <th className="p-2.5 text-center">الحالة</th>
                <th className="p-2.5 text-center">إجراء</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {fixedAssets.length === 0 && (
                <tr><td colSpan={11} className="p-6 text-center text-slate-500">مفيش أصول ثابتة مسجلة لحد الآن</td></tr>
              )}
              {fixedAssets.map(a => {
                const acc = db.accounts.find(x => x.id === a.assetAccountId);
                return (
                  <tr key={a.id} className="hover:bg-slate-50">
                    <td className="p-2.5 font-mono font-bold text-slate-900">{a.code}</td>
                    <td className="p-2.5 text-slate-800">{a.nameAr}</td>
                    <td className="p-2.5 text-slate-600">{acc ? `${acc.code} — ${acc.nameAr}` : a.assetAccountId}</td>
                    <td className="p-2.5 text-center font-mono text-slate-600">{a.purchaseDate}</td>
                    <td className="p-2.5 text-center font-mono font-bold">{a.cost.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono">{a.monthlyDepreciation.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono text-amber-700">{a.accumulatedDepreciation.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono font-black text-emerald-800">{a.bookValue.toLocaleString('ar-EG')}</td>
                    <td className="p-2.5 text-center font-mono text-slate-500">{a.lastDepreciatedThrough || '-'}</td>
                    <td className="p-2.5 text-center">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${a.status === 'disposed' ? 'bg-slate-100 text-slate-600' : 'bg-emerald-50 text-emerald-700'}`}>
                        {a.status === 'disposed' ? `مستبعد ${a.disposal?.date || ''}` : 'نشط'}
                      </span>
                    </td>
                    <td className="p-2.5 text-center">
                      {a.status === 'active' ? (
                        <button onClick={() => { setDisposeAssetId(a.id); setDisposeDate(new Date().toISOString().split('T')[0]); setDisposeProceeds('0'); setDisposeMethod('sale'); setDisposeReason(''); setFaErr(null); }}
                          className="px-2 py-1 rounded-lg bg-rose-50 text-rose-800 border border-rose-300 font-bold text-[10px]">استبعاد</button>
                      ) : <span className="text-slate-300">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Fixed asset create dialog */}
      {showFaModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل أصل ثابت جديد</h3>
              <button onClick={() => setShowFaModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">اسم الأصل</label>
              <input type="text" value={faName} onChange={e => setFaName(e.target.value)} placeholder="مثال: ماكينة تعبئة" className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">حساب الأصل</label>
              <select value={faAccountId} onChange={e => setFaAccountId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                {(faAssetAccounts.length ? faAssetAccounts : db.accounts.filter(a => !a.isHeader && a.category === 'Assets')).map(a => (
                  <option key={a.id} value={a.id}>{a.code} — {a.nameAr}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الشراء</label>
                <input type="date" value={faDate} onChange={e => setFaDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التكلفة (ج.م)</label>
                <input type="number" value={faCost} onChange={e => setFaCost(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">القيمة التخريدية</label>
                <input type="number" value={faSalvage} onChange={e => setFaSalvage(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">العمر الإنتاجي (شهور)</label>
                <input type="number" value={faLife} onChange={e => setFaLife(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">الدفع</label>
              <select value={faPayFrom} onChange={e => setFaPayFrom(e.target.value as 'cash' | 'bank' | 'none')} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                <option value="cash">من الخزينة (قيد شراء)</option>
                <option value="bank">من البنك (قيد شراء)</option>
                <option value="none">مرسمل بالفعل — بدون قيد</option>
              </select>
            </div>
            {faPayFrom === 'bank' && (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الحساب البنكي</label>
                <select value={faBankId} onChange={e => setFaBankId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                  <option value="">— اختر —</option>
                  {db.bankAccounts.filter(b => b.active !== false).map(b => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNumber})</option>)}
                </select>
              </div>
            )}
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] font-bold text-slate-700">
              القسط الشهري: {(() => { const c = Number(faCost) || 0; const sv = Number(faSalvage) || 0; const life = Number(faLife) || 0; return life > 0 && c > sv ? Math.round(((c - sv) / life) * 100) / 100 : 0; })().toLocaleString('ar-EG')} ج.م
            </div>
            {faErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{faErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setShowFaModal(false)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleCreateAsset} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">حفظ الأصل وترحيل القيد</button>
            </div>
          </div>
        </div>
      )}

      {/* Fixed asset disposal dialog */}
      {disposeAssetId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">استبعاد أصل</h3>
              <button onClick={() => setDisposeAssetId(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            {(() => {
              const a = fixedAssets.find(x => x.id === disposeAssetId);
              if (!a) return null;
              const bookValue = Math.round((a.cost - a.accumulatedDepreciation) * 100) / 100;
              const proceeds = Number(disposeProceeds) || 0;
              const diff = Math.round((proceeds - bookValue) * 100) / 100;
              return (
                <>
                  <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-700">
                    {a.code} — {a.nameAr} · التكلفة {a.cost.toLocaleString('ar-EG')} · مجمع الإهلاك {a.accumulatedDepreciation.toLocaleString('ar-EG')} · القيمة الدفترية <span className="font-bold">{bookValue.toLocaleString('ar-EG')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">نوع الاستبعاد</label>
                      <select value={disposeMethod} onChange={e => setDisposeMethod(e.target.value as 'sale' | 'scrap')} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                        <option value="sale">بيع</option>
                        <option value="scrap">تكهين</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الاستبعاد</label>
                      <input type="date" value={disposeDate} onChange={e => setDisposeDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">مبلغ البيع (ج.م)</label>
                    <input type="number" value={disposeProceeds} onChange={e => setDisposeProceeds(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
                  </div>
                  <div className={`rounded-xl px-3 py-2 text-[11px] font-bold ${diff >= 0 ? 'bg-emerald-50 border border-emerald-200 text-emerald-900' : 'bg-rose-50 border border-rose-200 text-rose-900'}`}>
                    {diff >= 0 ? 'ربح بيع' : 'خسارة استبعاد'}: {Math.abs(diff).toLocaleString('ar-EG')} ج.م ({diff >= 0 ? '4106' : '7102'})
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">سبب الاستبعاد (إلزامي)</label>
                    <input type="text" value={disposeReason} onChange={e => setDisposeReason(e.target.value)} placeholder="مثال: بيع بعد انتهاء العمر الإنتاجي" className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
                  </div>
                </>
              );
            })()}
            {faErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{faErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setDisposeAssetId(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleDispose} disabled={disposeReason.trim().length < 3} className="px-5 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 text-white font-bold text-xs shadow-md disabled:opacity-40">تنفيذ الاستبعاد</button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 6: PARTNERS (YZ-66) */}
      {activeTab === 'partners' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-bold text-xs text-slate-800">جاري الشركاء والمسحوبات</h3>
              <p className="text-[11px] text-slate-500">إيداع الشريك (3105)، مسحوباته (3106)، إقفال المسحوبات على جاري حسابه، وتوزيع الأرباح من 3102.</p>
            </div>
            <button onClick={() => { setShowPartnerModal(true); setPartnerErr(null); }} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-900 text-white hover:bg-slate-800">
              <Plus className="w-3.5 h-3.5" />
              شريك جديد
            </button>
          </div>

          {partnerMsg && <div className="m-3 rounded-xl bg-emerald-50 border border-emerald-300 px-3 py-2 text-[11px] font-bold text-emerald-800">{partnerMsg}</div>}
          {partnerErr && <div className="m-3 rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-[11px] font-bold text-rose-800">{partnerErr}</div>}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3">
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">عدد الشركاء</span>
              <div className="text-sm font-black font-mono text-slate-900 mt-0.5">{partnerRows.length}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">إجمالي جاري الشركاء</span>
              <div className="text-sm font-black font-mono text-emerald-800 mt-0.5">{partnerRows.reduce((s, r) => s + r.balance, 0).toLocaleString('ar-EG')}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">مسحوبات مفتوحة</span>
              <div className="text-sm font-black font-mono text-rose-700 mt-0.5">{partnerRows.reduce((s, r) => s + r.openDrawings, 0).toLocaleString('ar-EG')}</div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 font-bold">مجموع الحصص</span>
              <div className="text-sm font-black font-mono text-slate-900 mt-0.5">{partnerRows.reduce((s, r) => s + r.sharePercent, 0).toLocaleString('ar-EG')}٪</div>
            </div>
          </div>

          <table className="w-full text-right text-[11px]">
            <thead className="bg-slate-100 text-slate-700 font-bold">
              <tr>
                <th className="p-2.5">الشريك</th>
                <th className="p-2.5 text-center">الحصة</th>
                <th className="p-2.5 text-center">إيداعات</th>
                <th className="p-2.5 text-center">أرباح موزعة</th>
                <th className="p-2.5 text-center">مسحوبات</th>
                <th className="p-2.5 text-center">مقفول من المسحوبات</th>
                <th className="p-2.5 text-center">مسحوبات مفتوحة</th>
                <th className="p-2.5 text-center">رصيد جاري الشريك</th>
                <th className="p-2.5 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {partnerRows.length === 0 && (
                <tr><td colSpan={9} className="p-6 text-center text-slate-500">مفيش شركاء مسجلين لحد الآن</td></tr>
              )}
              {partnerRows.map(r => (
                <tr key={r.partner.id} className="hover:bg-slate-50">
                  <td className="p-2.5 text-slate-800 font-bold">{r.partner.name}{r.partner.phone ? <span className="text-slate-400 font-normal"> — {r.partner.phone}</span> : null}</td>
                  <td className="p-2.5 text-center font-mono">{r.sharePercent.toLocaleString('ar-EG')}٪</td>
                  <td className="p-2.5 text-center font-mono">{r.deposits.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{r.profitShares.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono text-rose-700">{r.drawings.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono">{r.drawingsClosed.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono text-amber-700">{r.openDrawings.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5 text-center font-mono font-black text-emerald-800">{r.balance.toLocaleString('ar-EG')}</td>
                  <td className="p-2.5">
                    <div className="flex flex-wrap items-center justify-center gap-1">
                      <button onClick={() => openPartnerMove(r.partner.id, 'deposit')} className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-300 font-bold text-[10px]">إيداع</button>
                      <button onClick={() => openPartnerMove(r.partner.id, 'withdrawal')} className="px-2 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-300 font-bold text-[10px]">مسحوبات</button>
                      <button onClick={() => openPartnerMove(r.partner.id, 'drawing_close')} className="px-2 py-0.5 rounded bg-amber-50 text-amber-900 border border-amber-300 font-bold text-[10px]">إقفال المسحوبات</button>
                      <button onClick={() => openPartnerMove(r.partner.id, 'profit_share')} className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-300 font-bold text-[10px]">توزيع أرباح</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {partnerMovements.length > 0 && (
            <div className="border-t border-slate-200 p-3 space-y-1">
              <span className="text-[11px] font-bold text-slate-700">آخر الحركات</span>
              {partnerMovements.map(m => {
                const p = db.partners.find(x => x.id === m.partnerId);
                const label = m.type === 'deposit' ? 'إيداع' : m.type === 'withdrawal' ? 'مسحوبات' : m.type === 'drawing_close' ? 'إقفال مسحوبات' : 'توزيع أرباح';
                return (
                  <div key={m.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-700">
                    <span className="font-mono text-slate-500">{m.date}</span>
                    <span className="font-bold">{p?.name || m.partnerId}</span>
                    <span className="px-1.5 py-0.5 rounded bg-white border border-slate-300 font-bold">{label}</span>
                    <span className="font-mono font-bold">{m.amount.toLocaleString('ar-EG')}</span>
                    <span className="text-slate-500">{m.description}</span>
                    <span className="font-mono text-slate-400">{m.journalEntryNumber}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Partner create dialog */}
      {showPartnerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">تسجيل شريك جديد</h3>
              <button onClick={() => setShowPartnerModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">اسم الشريك</label>
              <input type="text" value={partnerName} onChange={e => setPartnerName(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">نسبة الحصة (٪)</label>
                <input type="number" value={partnerShare} onChange={e => setPartnerShare(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الهاتف (اختياري)</label>
                <input type="text" value={partnerPhone} onChange={e => setPartnerPhone(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
              </div>
            </div>
            {partnerErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{partnerErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setShowPartnerModal(false)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handleCreatePartner} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">حفظ الشريك</button>
            </div>
          </div>
        </div>
      )}

      {/* Partner movement dialog */}
      {movePartnerId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                {moveType === 'deposit' ? 'إيداع شريك' : moveType === 'withdrawal' ? 'مسحوبات شريك' : moveType === 'drawing_close' ? 'إقفال مسحوبات الشريك' : 'توزيع أرباح على شريك'}
              </h3>
              <button onClick={() => setMovePartnerId(null)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            {(() => {
              const row = partnerRows.find(r => r.partner.id === movePartnerId);
              if (!row) return null;
              return (
                <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-700">
                  {row.partner.name} — رصيد جاري {row.balance.toLocaleString('ar-EG')} ج.م · مسحوبات مفتوحة {row.openDrawings.toLocaleString('ar-EG')} ج.م
                </div>
              );
            })()}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التاريخ</label>
                <input type="date" value={moveDate} onChange={e => setMoveDate(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">{moveType === 'drawing_close' ? 'المبلغ (فاضي = كل المفتوح)' : 'المبلغ (ج.م)'}</label>
                <input type="number" value={moveAmount} onChange={e => setMoveAmount(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold" />
              </div>
            </div>
            {(moveType === 'deposit' || moveType === 'withdrawal') && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">الطريقة</label>
                  <select value={moveMethod} onChange={e => setMoveMethod(e.target.value as 'cash' | 'bank')} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                    <option value="cash">خزينة</option>
                    <option value="bank">بنك</option>
                  </select>
                </div>
                {moveMethod === 'bank' && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">الحساب البنكي</label>
                    <select value={moveBankId} onChange={e => setMoveBankId(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs">
                      <option value="">— اختر —</option>
                      {db.bankAccounts.filter(b => b.active !== false).map(b => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNumber})</option>)}
                    </select>
                  </div>
                )}
              </div>
            )}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">البيان</label>
              <input type="text" value={moveDesc} onChange={e => setMoveDesc(e.target.value)} className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs" />
            </div>
            {partnerErr && <div className="rounded-xl bg-rose-50 border border-rose-300 px-3 py-2 text-xs font-bold text-rose-800">{partnerErr}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setMovePartnerId(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">إلغاء</button>
              <button onClick={handlePartnerMove} className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md">تنفيذ وترحيل القيد</button>
            </div>
          </div>
        </div>
      )}

      {/* Manual JV Modal */}
      {showAddJvModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl overflow-hidden text-right flex flex-col max-h-[90vh]">
            <div className="p-4 bg-gradient-to-r from-slate-900 to-slate-800 text-white flex items-center justify-between">
              <div>
                <h3 className="font-bold text-sm">إنشاء قيد يومية عامة يدوي متزن (Double-Entry Journal)</h3>
                <p className="text-[11px] text-slate-300">يجب أن يتطابق إجمالي المدين مع إجمالي الدائن بدقة</p>
              </div>
              <button onClick={() => setShowAddJvModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {formError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ القيد</label>
                  <input
                    type="date"
                    value={jvDate}
                    onChange={(e) => setJvDate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المرجع / رقم الإشعار</label>
                  <input
                    type="text"
                    placeholder="مثال: JV-MANUAL-001"
                    value={jvRef}
                    onChange={(e) => setJvRef(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">شرح القيد العام</label>
                  <input
                    type="text"
                    placeholder="بيان القيد المحاسبي"
                    value={jvDesc}
                    onChange={(e) => setJvDesc(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  />
                </div>
              </div>

              {/* Journal Lines Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="p-3 bg-slate-100 flex items-center justify-between">
                  <span className="font-bold text-xs text-slate-800">أطراف القيد (الحسابات المدينة والدائنة)</span>
                  <button
                    onClick={addLine}
                    type="button"
                    className="px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg text-xs font-bold text-slate-700"
                  >
                    + إضافة طرف
                  </button>
                </div>

                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="p-2.5">الحساب الفرعي (ممنوع الحسابات الرئيسية)</th>
                      <th className="p-2.5 text-center w-28">مدين (Debit)</th>
                      <th className="p-2.5 text-center w-28">دائن (Credit)</th>
                      <th className="p-2.5">البيان الخاص بالطرف</th>
                      <th className="p-2.5 text-center w-10">حذف</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {lines.map((line, idx) => (
                      <tr key={idx}>
                        <td className="p-2">
                          <select
                            value={line.accountId}
                            onChange={(e) => updateLine(idx, 'accountId', e.target.value)}
                            className="w-full p-1.5 rounded-lg border border-slate-300 text-xs bg-white"
                          >
                            {nonHeaderAccounts.map(a => (
                              <option key={a.id} value={a.id}>{a.code} - {a.nameAr}</option>
                            ))}
                          </select>
                        </td>
                        <td className="p-2">
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={line.debit}
                            onChange={(e) => updateLine(idx, 'debit', e.target.value)}
                            className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono font-bold"
                          />
                        </td>
                        <td className="p-2">
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={line.credit}
                            onChange={(e) => updateLine(idx, 'credit', e.target.value)}
                            className="w-full p-1.5 rounded-lg border border-slate-300 text-xs text-center font-mono font-bold"
                          />
                        </td>
                        <td className="p-2">
                          <input
                            type="text"
                            placeholder="شرح الطرف..."
                            value={line.description}
                            onChange={(e) => updateLine(idx, 'description', e.target.value)}
                            className="w-full p-1.5 rounded-lg border border-slate-300 text-xs"
                          />
                        </td>
                        <td className="p-2 text-center">
                          {lines.length > 2 && (
                            <button onClick={() => removeLine(idx)} className="text-rose-500 font-bold">✕</button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Balancing Status Bar */}
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 flex items-center justify-between text-xs">
                <div className="flex items-center gap-4 font-mono font-bold">
                  <span>إجمالي المدين: {totalDebit.toFixed(2)}</span>
                  <span>إجمالي الدائن: {totalCredit.toFixed(2)}</span>
                  <span className={diff < 0.01 ? 'text-emerald-700' : 'text-rose-700'}>
                    الفرق: {diff.toFixed(2)} ج.م
                  </span>
                </div>
                <div>
                  {isBalanced ? (
                    <span className="text-[11px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                      القيد متزن تماماً ✓
                    </span>
                  ) : (
                    <span className="text-[11px] font-bold text-rose-700 bg-rose-100 px-2 py-0.5 rounded-full">
                      القيد غير متزن ✕
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="p-4 bg-slate-100 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                onClick={() => setShowAddJvModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveJv}
                disabled={!isBalanced}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md disabled:opacity-40 cursor-pointer"
              >
                ترحيل القيد بالدفاتر
              </button>
            </div>
          </div>
        </div>
      )}

      {/* View JV Details Modal */}
      {selectedJvDetails && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                أطراف قيد اليومية: {selectedJvDetails.entryNumber}
              </h3>
              <button onClick={() => setSelectedJvDetails(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="text-xs text-slate-600 bg-slate-50 p-3 rounded-xl border border-slate-200">
              <div className="font-bold text-slate-900 mb-1">{selectedJvDetails.description}</div>
              <div>التاريخ: {selectedJvDetails.date} | المرجع: {selectedJvDetails.reference || '-'}</div>
            </div>

            <table className="w-full text-right text-xs border border-slate-200 rounded-xl overflow-hidden">
              <thead className="bg-slate-100 text-slate-700">
                <tr>
                  <th className="p-2.5">كود الحساب</th>
                  <th className="p-2.5">اسم الحساب</th>
                  <th className="p-2.5 text-center">مدين</th>
                  <th className="p-2.5 text-center">دائن</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {selectedJvDetails.lines.map((l, idx) => (
                  <tr key={idx}>
                    <td className="p-2.5">{l.accountCode}</td>
                    <td className="p-2.5 font-sans font-bold text-slate-800">{l.accountNameAr}</td>
                    <td className="p-2.5 text-center text-emerald-700 font-bold">{l.debit > 0 ? l.debit.toFixed(2) : '-'}</td>
                    <td className="p-2.5 text-center text-rose-700 font-bold">{l.credit > 0 ? l.credit.toFixed(2) : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="flex justify-end pt-2">
              <button
                onClick={() => setSelectedJvDetails(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 text-white font-bold text-xs cursor-pointer"
              >
                إغلاق
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BUG-5 fix: reversal reason in an in-app dialog instead of window.prompt */}
      {reverseTargetId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-3">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">عكس وإلغاء القيد المحاسبي</h3>
              <button onClick={() => setReverseTargetId(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            <p className="text-xs text-slate-600">
              القيد المطلوب عكسه:{' '}
              <span className="font-mono font-bold text-slate-900">
                {db.journalEntries.find(j => j.id === reverseTargetId)?.entryNumber || reverseTargetId}
              </span>
              {(() => {
                const jv = db.journalEntries.find(j => j.id === reverseTargetId);
                return jv ? <span className="text-slate-500"> — {jv.date} — {jv.description || jv.sourceDocumentType || ''}</span> : null;
              })()}
            </p>

            <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] text-amber-900">
              سيتم إنشاء قيد عكسي بنفس الأطراف وبقيم معكوسة، وإلغاء القيد الأصلي، وتعديل الأرصدة. لا يمكن التراجع عن هذا الإجراء.
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">سبب العكس والإلغاء *</label>
              <textarea
                value={reverseReason}
                onChange={e => setReverseReason(e.target.value)}
                rows={3}
                placeholder="مثال: قيد مُرحَّل بالخطأ — تصحيح تاريخ/مبلغ/حساب"
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              />
              <p className="text-[11px] text-slate-500 mt-1">يُحفظ السبب في سجل التدقيق مع القيد العكسي ومن أنشأه.</p>
            </div>

            {reverseError && (
              <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-[11px] text-rose-800 font-bold">
                {reverseError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setReverseTargetId(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                إلغاء
              </button>
              <button
                onClick={confirmReverseJv}
                className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs shadow-md"
              >
                تأكيد العكس والإلغاء
              </button>
            </div>
          </div>
        </div>
      )}

      {reverseNotice && (
        <div className="fixed bottom-6 left-6 z-50 max-w-md rounded-xl bg-emerald-600 text-white px-4 py-3 text-xs font-bold shadow-xl flex items-start gap-3">
          <span>{reverseNotice}</span>
          <button onClick={() => setReverseNotice(null)} className="text-white/80 hover:text-white">✕</button>
        </div>
      )}

      {/* BUG-1 fix: add a new account to the chart (code, name, category, parent, level) */}
      {showAddAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-3">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">إضافة حساب جديد لدليل الحسابات</h3>
              <button onClick={() => setShowAddAccount(false)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">كود الحساب *</label>
                <input
                  type="text"
                  value={newAccCode}
                  onChange={e => setNewAccCode(e.target.value)}
                  placeholder="مثال: 1117"
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">التصنيف *</label>
                <select
                  value={newAccCategory}
                  onChange={e => { setNewAccCategory(e.target.value as AccountCategory); setNewAccParentId(''); }}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {(['Assets', 'Liabilities', 'Equity', 'Revenue', 'COGS', 'Operating Expenses', 'Other Income', 'Other Expenses'] as AccountCategory[]).map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">اسم الحساب بالعربية *</label>
              <input
                type="text"
                value={newAccNameAr}
                onChange={e => setNewAccNameAr(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">الاسم بالإنجليزية</label>
              <input
                type="text"
                value={newAccNameEn}
                onChange={e => setNewAccNameEn(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">الحساب الأب</label>
              <select
                value={newAccParentId}
                onChange={e => setNewAccParentId(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
              >
                <option value="">— بدون أب (حساب رئيسي من المستوى الأول) —</option>
                {db.accounts
                  .filter(a => a.category === newAccCategory)
                  .map(a => (
                    <option key={a.id} value={a.id}>
                      {'—'.repeat(Math.max(0, (a.level || 1) - 1))} {a.code} {a.nameAr}{a.isHeader ? ' (رئيسي)' : ''}
                    </option>
                  ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                المستوى يُحدد تلقائيًا من الحساب الأب. الحساب بدون أب يكون رئيسيًا (تجميعيًا) ولا يُرحّل عليه.
              </p>
            </div>

            <label className="flex items-center gap-2 text-xs font-bold text-slate-700">
              <input
                type="checkbox"
                checked={newAccIsHeader}
                onChange={e => setNewAccIsHeader(e.target.checked)}
                className="w-4 h-4 accent-slate-900 cursor-pointer"
              />
              حساب رئيسي تجميعي (لا يقبل الترحيل المباشر)
            </label>

            {addAccError && (
              <div className="text-[11px] font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-2">{addAccError}</div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                onClick={() => setShowAddAccount(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={handleCreateAccount}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md cursor-pointer"
              >
                حفظ الحساب
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
