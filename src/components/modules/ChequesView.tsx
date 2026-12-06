import React, { useState, useMemo } from 'react';
import { 
  FileCheck2, Plus, ArrowDownLeft, ArrowUpRight, 
  Calendar, CheckCircle2, AlertCircle, Clock, Search,
  Printer, Download, Filter, RefreshCw, XCircle
} from 'lucide-react';
import { erpDb } from '../../services/db';
import { ReversalButton } from '../ReversalButton';
import { Cheque, ChequeType, ChequeStatus } from '../../types/erp';
import { WorkflowService } from '../../services/workflows';
import { printDocument } from '../printUtils';
import { useDbVersion } from '../../hooks/useDbVersion';

export const ChequesView: React.FC = () => {
  const db = erpDb.getSnapshot();
  // erpDb mutates this same object in place, so memo dependencies on db arrays
  // never change on their own — the version is what makes them recompute.
  const dbVersion = useDbVersion();
  const [activeTab, setActiveTab] = useState<'incoming' | 'outgoing'>('incoming');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showAddModal, setShowAddModal] = useState(false);

  // YZ-50: البنك اللي الشيك اتحصّل فيه / اتصرف منه
  const [collectTarget, setCollectTarget] = useState<Cheque | null>(null);
  const [collectBankId, setCollectBankId] = useState('');
  const [collectDate, setCollectDate] = useState(new Date().toISOString().split('T')[0]);

  // New Cheque Form State
  const [chequeNumber, setChequeNumber] = useState('');
  const [bankName, setBankName] = useState('بنك مصر');
  const [bankBranch, setBankBranch] = useState('');
  const [partyId, setPartyId] = useState('');
  const [amount, setAmount] = useState(10000);
  const [currency, setCurrency] = useState<'EGP' | 'USD'>('EGP');
  const [issueDate, setIssueDate] = useState(new Date().toISOString().split('T')[0]);
  const [dueDate, setDueDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return d.toISOString().split('T')[0];
  });
  const [notes, setNotes] = useState('');

  const incomingCheques = useMemo(() => db.cheques.filter(c => c.type === 'incoming'), [db.cheques, dbVersion]);
  const outgoingCheques = useMemo(() => db.cheques.filter(c => c.type === 'outgoing'), [db.cheques, dbVersion]);

  const activeCheques = activeTab === 'incoming' ? incomingCheques : outgoingCheques;

  // Filtered Cheques
  const filteredCheques = useMemo(() => {
    const todayStr = new Date().toISOString().split('T')[0];

    return activeCheques.filter(c => {
      // Status filter
      let matchesStatus = true;
      if (statusFilter === 'under_collection') {
        matchesStatus = c.status === 'under_collection';
      } else if (statusFilter === 'pending') {
        matchesStatus = c.status === 'received' || c.status === 'issued';
      } else if (statusFilter === 'due') {
        matchesStatus = (c.status === 'received' || c.status === 'issued' || c.status === 'under_collection') && c.dueDate <= todayStr;
      } else if (statusFilter === 'collected') {
        matchesStatus = c.status === 'collected';
      } else if (statusFilter === 'paid') {
        matchesStatus = c.status === 'paid';
      } else if (statusFilter === 'returned') {
        matchesStatus = c.status === 'bounced';
      }

      // Search filter
      const party = c.partyType === 'customer' 
        ? db.customers.find(x => x.id === c.partyId)?.name || ''
        : db.suppliers.find(x => x.id === c.partyId)?.name || '';

      const matchesSearch = 
        c.chequeNumber.toLowerCase().includes(searchQuery.toLowerCase()) ||
        c.bankName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        party.toLowerCase().includes(searchQuery.toLowerCase());

      return matchesStatus && matchesSearch;
    });
  }, [activeCheques, statusFilter, searchQuery, db]);

  // Action handlers (routed through WorkflowService so every transition posts the correct GL effect)
  const handleUpdateStatus = (cheque: Cheque, newStatus: ChequeStatus) => {
    const todayStr = new Date().toISOString().split('T')[0];

    // YZ-50: التحصيل/الصرف بيتسجل على بنك مختار — افتح نافذة الاختيار الأول
    // بدل ما النظام يختار أول حساب بصمت.
    if (newStatus === 'collected' || newStatus === 'paid') {
      const sameCurrency = db.bankAccounts.filter(b => b.currency === cheque.currency);
      setCollectTarget(cheque);
      setCollectBankId((sameCurrency[0] || db.bankAccounts[0])?.id || '');
      setCollectDate(todayStr);
      return;
    }

    if (newStatus === 'bounced' || newStatus === 'returned') {
      if (!confirm(`هل أنت متأكد من تسجيل ارتداد الشيك رقم ${cheque.chequeNumber} وإعادته للطرف؟ سيتم ترحيل القيد المحاسبي العكسي.`)) {
        return;
      }
    }

    const res = WorkflowService.updateChequeStatus({
      chequeId: cheque.id,
      newStatus,
      date: todayStr,
    });

    if (!res.success) {
      alert(res.error || 'خطأ في تحديث حالة الشيك');
      return;
    }
  };

  const handleConfirmCollect = () => {
    if (!collectTarget) return;
    const res = WorkflowService.updateChequeStatus({
      chequeId: collectTarget.id,
      newStatus: collectTarget.type === 'incoming' ? 'collected' : 'paid',
      date: collectDate,
      bankAccountId: collectBankId || undefined,
    });
    if (!res.success) {
      alert(res.error || 'خطأ في تسجيل التحصيل');
      return;
    }
    setCollectTarget(null);
  };

  const handleCreateCheque = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chequeNumber.trim()) {
      alert('يرجى إدخال رقم الشيك');
      return;
    }

    if (!partyId) {
      alert(`يرجى تحديد ${activeTab === 'incoming' ? 'العميل' : 'المورد'}`);
      return;
    }
    if (Number(amount) <= 0) {
      alert('مبلغ الشيك يجب أن يكون أكبر من صفر');
      return;
    }

    const res = WorkflowService.registerCheque({
      type: activeTab,
      partyId,
      chequeNumber: chequeNumber.trim(),
      bankName: bankName.trim(),
      bankBranch: bankBranch.trim() || undefined,
      amount: Number(amount),
      currency,
      issueDate,
      dueDate,
      notes: notes.trim() || undefined,
    });

    if (!res.success) {
      alert(res.error || 'خطأ في تسجيل الشيك');
      return;
    }

    setShowAddModal(false);
    setChequeNumber('');
    setNotes('');
    setAmount(10000);
  };

  const handleExportCSV = () => {
    const isIncoming = activeTab === 'incoming';
    const headers = [
      'رقم الشيك', 
      isIncoming ? 'العميل' : 'المورد', 
      'البنك', 
      'المبلغ', 
      'العملة', 
      'تاريخ الإصدار', 
      'تاريخ الاستحقاق', 
      'الحالة'
    ];

    const rows = filteredCheques.map(c => {
      const party = c.partyType === 'customer' 
        ? db.customers.find(x => x.id === c.partyId)?.name || c.partyId
        : db.suppliers.find(x => x.id === c.partyId)?.name || c.partyId;

      return [
        c.chequeNumber,
        `"${party.replace(/"/g, '""')}"`,
        `"${c.bankName.replace(/"/g, '""')}${c.bankBranch ? ' - ' + c.bankBranch.replace(/"/g, '""') : ''}"`,
        c.amount.toFixed(2),
        c.currency,
        c.issueDate,
        c.dueDate,
        c.status === 'received' ? 'مستلم بالخزينة' : 
        c.status === 'under_collection' ? 'أودع للتحصيل' : 
        c.status === 'collected' ? 'تم التحصيل' : 
        c.status === 'issued' ? 'صادر للمورد' : 
        c.status === 'paid' ? 'مدفوع ومصروف' : 
        c.status === 'endorsed' ? 'مُظهَّر للمورد' : 
        c.status === 'bounced' ? 'مرتد ومرفوض' : c.status
      ];
    });

    const csvContent = '\uFEFF' + [
      `"سجل ${isIncoming ? 'الشيكات الواردة (أوراق القبض)' : 'الشيكات الصادرة (أوراق الدفع)'}"`,
      `"تاريخ التقرير: ${new Date().toISOString().split('T')[0]}"`,
      headers.join(','),
      ...rows.map(r => r.join(',')),
    ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `سجل_الشيكات_${activeTab}_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Status counts
  const today = new Date().toISOString().split('T')[0];
  const countAll = activeCheques.length;
  const countPending = activeCheques.filter(c => c.status === 'received' || c.status === 'issued').length;
  const countDue = activeCheques.filter(c => (c.status === 'received' || c.status === 'issued' || c.status === 'under_collection') && c.dueDate <= today).length;
  const countCollectedPaid = activeCheques.filter(c => c.status === 'collected' || c.status === 'paid').length;
  const countReturned = activeCheques.filter(c => c.status === 'bounced').length;
  // ITEM 17: dedicated "cheques under collection" card (deposited at the bank,
  // not yet notified as collected).
  const underCollection = activeCheques.filter(c => c.status === 'under_collection');
  const countUnderCollection = underCollection.length;
  const sumUnderCollection = underCollection.reduce((s, c) => s + c.amount, 0);

  return (
    <div className="space-y-6 text-right">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-black text-slate-900">سجل الشيكات وأوراق القبض والدفع (Cheque Register)</h2>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-900 text-white font-bold">
              إدارة الأوراق المالية
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            متابعة الشيكات الواردة من العملاء والشيكات الصادرة للموردين، مواعيد الاستحقاق، التحصيل، والصرف المصرفي
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={printDocument}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs border border-slate-300 transition cursor-pointer"
            title="طباعة سجل الشيكات"
          >
            <Printer className="w-4 h-4" />
            <span className="hidden sm:inline">طباعة</span>
          </button>
          <button
            onClick={handleExportCSV}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold text-xs border border-emerald-300 transition cursor-pointer"
            title="تصدير إكسل / CSV"
          >
            <Download className="w-4 h-4" />
            <span className="hidden sm:inline">تصدير Excel</span>
          </button>
          <button
            onClick={() => {
              if (activeTab === 'incoming') {
                setPartyId(db.customers[0]?.id || '');
              } else {
                setPartyId(db.suppliers[0]?.id || '');
              }
              setShowAddModal(true);
            }}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>تسجيل شيك جديد</span>
          </button>
        </div>
      </div>

      {/* Primary Tabs (Incoming / Outgoing) */}
      <div className="flex gap-2 border-b border-slate-200 pb-2">
        <button
          onClick={() => {
            setActiveTab('incoming');
            setStatusFilter('all');
          }}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'incoming' 
              ? 'bg-slate-900 text-white shadow-xs' 
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <ArrowDownLeft className="w-4 h-4 text-emerald-400" />
          <span>أوراق القبض (الشيكات الواردة من العملاء) ({incomingCheques.length})</span>
        </button>
        <button
          onClick={() => {
            setActiveTab('outgoing');
            setStatusFilter('all');
          }}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            activeTab === 'outgoing' 
              ? 'bg-slate-900 text-white shadow-xs' 
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <ArrowUpRight className="w-4 h-4 text-rose-400" />
          <span>أوراق الدفع (الشيكات الصادرة للموردين) ({outgoingCheques.length})</span>
        </button>
      </div>

      {/* Status Filter Buttons (Requirement 9: Pending, Due, Collected, Paid, Returned) */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setStatusFilter('all')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
            statusFilter === 'all' ? 'bg-slate-800 text-white' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          كافة الشيكات ({countAll})
        </button>
        <button
          onClick={() => setStatusFilter('pending')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
            statusFilter === 'pending' ? 'bg-amber-600 text-white' : 'bg-white text-amber-800 border border-amber-200 hover:bg-amber-50'
          }`}
        >
          معلق / لم يستحق ({countPending})
        </button>
        <button
          onClick={() => setStatusFilter('due')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
            statusFilter === 'due' ? 'bg-rose-600 text-white' : 'bg-white text-rose-800 border border-rose-200 hover:bg-rose-50'
          }`}
        >
          مستحق الصرف (Due) ({countDue})
        </button>
        <button
          onClick={() => setStatusFilter(activeTab === 'incoming' ? 'collected' : 'paid')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
            statusFilter === 'collected' || statusFilter === 'paid' ? 'bg-emerald-600 text-white' : 'bg-white text-emerald-800 border border-emerald-200 hover:bg-emerald-50'
          }`}
        >
          {activeTab === 'incoming' ? 'محصل بالبنك (Collected)' : 'مدفوع ومصروف (Paid)'} ({countCollectedPaid})
        </button>
        <button
          onClick={() => setStatusFilter('returned')}
          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
            statusFilter === 'returned' ? 'bg-slate-700 text-white' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
          }`}
        >
          مرتد ومرفوض (Returned) ({countReturned})
        </button>
      </div>

      {/* ITEM 17: cheques-under-collection card */}
      <div
        className={`p-4 rounded-2xl border shadow-xs flex flex-wrap items-center justify-between gap-4 transition ${
          statusFilter === 'under_collection'
            ? 'bg-indigo-600 border-indigo-700'
            : 'bg-indigo-50 border-indigo-200 hover:border-indigo-300'
        }`}
      >
        <div className="flex items-center gap-3">
          <div className={`p-2.5 rounded-xl ${statusFilter === 'under_collection' ? 'bg-white/15' : 'bg-white border border-indigo-100'}`}>
            <Clock className={`w-5 h-5 ${statusFilter === 'under_collection' ? 'text-white' : 'text-indigo-600'}`} />
          </div>
          <div>
            <p className={`text-sm font-black ${statusFilter === 'under_collection' ? 'text-white' : 'text-indigo-900'}`}>
              شيكات تحت التحصيل (Under Collection)
            </p>
            <p className={`text-[11px] font-semibold ${statusFilter === 'under_collection' ? 'text-indigo-100' : 'text-indigo-700'}`}>
              شيكات مودعة بالبنك ولم يرد إشعار تحصيلها بعد — {activeTab === 'incoming' ? 'أوراق القبض' : 'أوراق الدفع'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <div className="text-left">
            <p className={`text-lg font-black font-mono ${statusFilter === 'under_collection' ? 'text-white' : 'text-indigo-900'}`}>
              {countUnderCollection} شيك
            </p>
            <p className={`text-[11px] font-semibold ${statusFilter === 'under_collection' ? 'text-indigo-100' : 'text-indigo-700'}`}>
              إجمالي {sumUnderCollection.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م
            </p>
          </div>
          <button
            onClick={() => setStatusFilter(s => (s === 'under_collection' ? 'all' : 'under_collection'))}
            className={`px-4 py-2 rounded-xl font-bold text-xs transition cursor-pointer ${
              statusFilter === 'under_collection'
                ? 'bg-white text-indigo-700 hover:bg-indigo-50'
                : 'bg-indigo-600 text-white hover:bg-indigo-700'
            }`}
          >
            {statusFilter === 'under_collection' ? 'إظهار الكل' : 'عرض الشيكات'}
          </button>
        </div>
      </div>

      {/* Search Bar */}
      <div className="bg-white p-3.5 rounded-2xl border border-slate-200 shadow-xs flex items-center justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="بحث برقم الشيك، اسم البنك، أو اسم الطرف..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pr-9 pl-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:outline-none focus:border-amber-500 text-right"
          />
        </div>
        <div className="text-xs font-semibold text-slate-500">
          عدد الشيكات المعروضة: <span className="font-bold text-slate-900">{filteredCheques.length}</span>
        </div>
      </div>

      {/* Cheques Table (Requirement 9) */}
      <div className="print-area bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
            <tr>
              <th className="p-3.5">رقم الشيك</th>
              <th className="p-3.5">{activeTab === 'incoming' ? 'العميل' : 'المورد'}</th>
              <th className="p-3.5">البنك</th>
              <th className="p-3.5 text-center">المبلغ</th>
              <th className="p-3.5 text-center">تاريخ الإصدار</th>
              <th className="p-3.5 text-center">تاريخ الاستحقاق</th>
              <th className="p-3.5 text-center">الحالة</th>
              <th className="p-3.5 text-center">إجراءات</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredCheques.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-12 text-center text-slate-400">
                  لا توجد شيكات مطابقة لمعايير البحث والفلترة المحددة
                </td>
              </tr>
            ) : (
              filteredCheques.map(chq => {
                const party = chq.partyType === 'customer' 
                  ? db.customers.find(c => c.id === chq.partyId)?.name 
                  : db.suppliers.find(s => s.id === chq.partyId)?.name;

                const isDue = (chq.status === 'received' || chq.status === 'issued' || chq.status === 'under_collection') && chq.dueDate <= today;

                return (
                  <tr key={chq.id} className="hover:bg-slate-50 transition">
                    <td className="p-3.5 font-mono font-bold text-slate-900">{chq.chequeNumber}</td>
                    <td className="p-3.5 font-bold text-slate-800">{party || chq.partyId}</td>
                    <td className="p-3.5 text-slate-700">{chq.bankName}{chq.bankBranch ? ` — ${chq.bankBranch}` : ''}</td>
                    <td className="p-3.5 text-center font-mono font-black text-slate-900">
                      {chq.amount.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} {chq.currency}
                    </td>
                    <td className="p-3.5 text-center text-slate-600 font-mono">{chq.issueDate}</td>
                    <td className="p-3.5 text-center font-mono">
                      <span className={isDue ? 'text-rose-700 font-black flex items-center justify-center gap-1' : 'text-slate-800 font-bold'}>
                        {isDue && <Clock className="w-3.5 h-3.5 text-rose-600 inline" />}
                        {chq.dueDate}
                      </span>
                    </td>
                    <td className="p-3.5 text-center">
                      <span className={`text-[10px] px-2.5 py-0.5 rounded-full font-bold ${
                        chq.status === 'collected' || chq.status === 'paid' || chq.status === 'endorsed' 
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' 
                          : chq.status === 'under_collection' 
                          ? 'bg-indigo-100 text-indigo-800 border border-indigo-200' 
                          : chq.status === 'cancelled'
                          ? 'bg-slate-200 text-slate-600 border border-slate-300'
                          : chq.status === 'bounced'
                          ? 'bg-rose-100 text-rose-800 border border-rose-200'
                          : isDue
                          ? 'bg-rose-50 text-rose-700 border border-rose-200'
                          : 'bg-amber-100 text-amber-800 border border-amber-200'
                      }`}>
                        {chq.status === 'received' ? 'مستلم بالخزينة' : 
                         chq.status === 'under_collection' ? 'أودع للتحصيل' : 
                         chq.status === 'collected' ? 'تم التحصيل' : 
                         chq.status === 'issued' ? 'صادر للمورد' : 
                         chq.status === 'paid' ? 'مدفوع ومصروف' : 
                         chq.status === 'endorsed' ? 'مُظهَّر للمورد' : 
                         chq.status === 'cancelled' ? 'ملغي' :
                         chq.status === 'bounced' ? 'مرتد ومرفوض' : chq.status}
                      </span>
                    </td>
                    <td className="p-3.5 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        {chq.type === 'incoming' && chq.status === 'received' && (
                          <button
                            onClick={() => handleUpdateStatus(chq, 'under_collection')}
                            className="px-2 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-lg text-xs border border-indigo-200 cursor-pointer"
                          >
                            إيداع للتحصيل
                          </button>
                        )}
                        {chq.type === 'incoming' && (chq.status === 'under_collection' || chq.status === 'received') && (
                          <button
                            onClick={() => handleUpdateStatus(chq, 'collected')}
                            className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg text-xs cursor-pointer shadow-xs"
                          >
                            تحصيل بالبنك
                          </button>
                        )}
                        {chq.type === 'incoming' && chq.status !== 'collected' && chq.status !== 'bounced' && chq.status !== 'cancelled' && (
                          <button
                            onClick={() => handleUpdateStatus(chq, 'bounced')}
                            className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold rounded-lg text-xs border border-rose-200 cursor-pointer"
                          >
                            ارتداد الشيك
                          </button>
                        )}
                        {/* YZ-54: a cheque that was not created by a live voucher can be
                            cancelled with a documented reversal (the voucher itself is
                            cancelled from the receipt/payment side). */}
                        {chq.status !== 'cancelled' && chq.status !== 'endorsed'
                          && !(chq.relatedTransactionId && db.payments.some(p => p.id === chq.relatedTransactionId && p.status !== 'cancelled')) && (
                          <ReversalButton kind="cheque" id={chq.id} number={chq.chequeNumber} />
                        )}
                        {chq.type === 'outgoing' && chq.status === 'issued' && (
                          <>
                            <button
                              onClick={() => handleUpdateStatus(chq, 'paid')}
                              className="px-2 py-1 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg text-xs cursor-pointer shadow-xs"
                            >
                              صرف من البنك
                            </button>
                            <button
                              onClick={() => handleUpdateStatus(chq, 'bounced')}
                              className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold rounded-lg text-xs border border-rose-200 cursor-pointer"
                            >
                              إلغاء / ارتداد
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Add New Cheque Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">
                تسجيل شيك {activeTab === 'incoming' ? 'وارد من عميل (ورقة قبض)' : 'صادر لمورد (ورقة دفع)'}
              </h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>

            <form onSubmit={handleCreateCheque} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  {activeTab === 'incoming' ? 'العميل' : 'المورد'}
                </label>
                <select
                  value={partyId}
                  onChange={(e) => setPartyId(e.target.value)}
                  required
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold focus:bg-white focus:outline-none"
                >
                  <option value="">-- اختر --</option>
                  {activeTab === 'incoming' 
                    ? db.customers.map(c => (
                        <option key={c.id} value={c.id}>{c.name} ({c.code})</option>
                      ))
                    : db.suppliers.map(s => (
                        <option key={s.id} value={s.id}>{s.name} ({s.code})</option>
                      ))
                  }
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">رقم الشيك</label>
                  <input
                    type="text"
                    required
                    placeholder="CHQ-..."
                    value={chequeNumber}
                    onChange={(e) => setChequeNumber(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">البنك المسحوب عليه</label>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      required
                      placeholder="اسم البنك"
                      value={bankName}
                      onChange={(e) => setBankName(e.target.value)}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs focus:bg-white focus:outline-none"
                    />
                    <input
                      type="text"
                      placeholder="الفرع"
                      value={bankBranch}
                      onChange={(e) => setBankBranch(e.target.value)}
                      className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المبلغ</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={amount}
                    onChange={(e) => setAmount(Number(e.target.value))}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono font-bold focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">العملة</label>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value as any)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    <option value="EGP">جنيه مصري (EGP)</option>
                    <option value="USD">دولار أمريكي (USD)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الإصدار</label>
                  <input
                    type="date"
                    required
                    value={issueDate}
                    onChange={(e) => {
                      const v = e.target.value;
                      setIssueDate(v);
                      // تاريخ الاستحقاق لازم يفضل بعد الإصدار: لو المستخدم قدّم
                      // الإصدار بعد الاستحقاق نرجّع الاستحقاق 30 يوم من الإصدار.
                      if (v && dueDate && dueDate < v) {
                        const d = new Date(v);
                        d.setDate(d.getDate() + 30);
                        setDueDate(d.toISOString().split('T')[0]);
                      }
                    }}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ الاستحقاق</label>
                  <input
                    type="date"
                    required
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">ملاحظات وبيان</label>
                <input
                  type="text"
                  placeholder="ملاحظات الشيك..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs focus:bg-white focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md"
                >
                  حفظ الشيك بالسجل
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {collectTarget && (
        <div className="fixed inset-0 bg-slate-900/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-sm font-black text-slate-900">
                {collectTarget.type === 'incoming' ? 'تسجيل تحصيل الشيك بالبنك' : 'صرف الشيك من البنك'}
              </h3>
              <button onClick={() => setCollectTarget(null)} className="text-slate-400 hover:text-slate-700 text-lg leading-none">×</button>
            </div>

            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs space-y-1">
              <div className="flex justify-between"><span className="text-slate-500">رقم الشيك</span><span className="font-mono font-bold">{collectTarget.chequeNumber}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">البنك المسحوب عليه</span><span className="font-bold">{collectTarget.bankName}{collectTarget.bankBranch ? ` — ${collectTarget.bankBranch}` : ''}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">المبلغ</span><span className="font-mono font-bold">{collectTarget.amount.toLocaleString('ar-EG')} {collectTarget.currency}</span></div>
            </div>

            {(() => {
              const sameCurrency = db.bankAccounts.filter(b => b.currency === collectTarget.currency);
              if (sameCurrency.length === 0) {
                return (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-3">
                    <p className="text-[11px] font-bold text-amber-900">
                      مفيش حساب بنكي بـ{collectTarget.currency === 'USD' ? 'الدولار' : 'الجنيه'} مسجّل. الشيك لازم يتحصّل على حساب بنفس عملته — أنشئ الحساب من شاشة البنوك الأول.
                    </p>
                  </div>
                );
              }
              return (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">البنك / الحساب اللي اتحصّل فيه</label>
                  <select
                    value={collectBankId}
                    onChange={(e) => setCollectBankId(e.target.value)}
                    className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                  >
                    {sameCurrency.map(b => (
                      <option key={b.id} value={b.id}>{b.bankName} — {b.accountNumber} ({b.currency})</option>
                    ))}
                  </select>
                </div>
              );
            })()}

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">تاريخ التحصيل</label>
              <input
                type="date"
                value={collectDate}
                onChange={(e) => setCollectDate(e.target.value)}
                className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
              />
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button onClick={() => setCollectTarget(null)} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">
                إلغاء
              </button>
              <button
                onClick={handleConfirmCollect}
                disabled={db.bankAccounts.filter(b => b.currency === collectTarget.currency).length === 0}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-md disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {collectTarget.type === 'incoming' ? 'تأكيد التحصيل وترحيل القيد' : 'تأكيد الصرف وترحيل القيد'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
