// Start-up gate for the cloud build (VITE_ERP_STORAGE=supabase).
//
//   not configured -> explains what is missing
//   sign in        -> Supabase email + password (accounts you created; approved in erp_members)
//   connecting     -> loads the company's records from the cloud
//   first-time     -> the cloud store is empty: import this browser's old data, a backup file,
//                     or start with the default master data. Done once for the whole company.
//   ready          -> the normal ERP (App) runs on top, with a save indicator
//
// The ERP itself (screens, accounting logic, its own user login) is untouched.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  createEmptyDatabase,
  createDemoManufacturingDatabase,
  ERPDatabaseSchema,
  normalizeStoredDatabase,
  readLegacyLocalDatabase,
} from '../../services/db';
import { RemoteRejectedError, RemoteUnavailableError } from '../../services/cloud/remoteStore';
import { getCloudRuntime, hydrateOfflineCache } from './cloudRuntime';
import { clearOfflineCache } from '../../services/cloud/offlineCache';
import { erpDb, generateErpId } from '../../services/db';
import { AuthService } from '../../services/auth';
import { buildOwnerUser, resolveCloudIdentity } from '../../services/cloud/cloudIdentity';
import { SyncBadge } from './SyncBadge';
import { Skeleton } from '../ui';

type Phase = 'config' | 'signin' | 'connecting' | 'setup' | 'importing' | 'ready' | 'fatal' | 'noaccess';

const card = 'w-full max-w-md bg-white rounded-2xl border border-cream-300 shadow-lg p-6 space-y-4 text-right';
const input =
  'w-full rounded-lg border border-cream-300 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-brand-400';
const primary =
  'w-full py-2.5 rounded-lg bg-brand-500 text-white font-bold text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
const secondary = 'w-full py-2.5 rounded-lg border border-cream-300 font-bold text-sm cursor-pointer hover:bg-cream-100';

const Shell: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="min-h-screen bg-cream-100 flex items-center justify-center p-4 font-sans text-ink-900" dir="rtl">
    <div className={card}>
      <div className="text-center space-y-1">
        <h1 className="text-2xl font-black">
          YZ <span className="text-brand-600">ERP</span>
        </h1>
        <p className="text-sm font-bold text-cream-800">{title}</p>
      </div>
      {children}
    </div>
  </div>
);

interface SignInProps {
  onSignedIn: () => void;
  defaultEmail?: string;
}

const SignInForm: React.FC<SignInProps> = ({ onSignedIn, defaultEmail }) => {
  const rt = getCloudRuntime()!;
  const [email, setEmail] = useState(defaultEmail || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await rt.auth.signIn(email, password);
      onSignedIn();
    } catch (err) {
      setError((err as Error).message || 'تعذّر تسجيل الدخول');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <input className={input} type="email" autoComplete="username" placeholder="البريد الإلكتروني" value={email} onChange={e => setEmail(e.target.value)} dir="ltr" required />
      <input className={input} type="password" autoComplete="current-password" placeholder="كلمة المرور" value={password} onChange={e => setPassword(e.target.value)} dir="ltr" required />
      {error && <p className="text-sm text-red-700 font-bold">{error}</p>}
      <button className={primary} disabled={busy} type="submit">
        {busy ? 'جاري الدخول…' : 'دخول'}
      </button>
    </form>
  );
};

interface Source {
  label: string;
  db: ERPDatabaseSchema;
}

const summarize = (db: ERPDatabaseSchema) =>
  [
    `${db.items.length} صنف`,
    `${db.customers.length} عميل`,
    `${db.suppliers.length} مورد`,
    `${db.salesInvoices.length} فاتورة بيع`,
    `${db.purchaseInvoices.length} فاتورة شراء`,
    `${db.journalEntries.length} قيد يومية`,
  ].join(' · ');

interface SetupProps {
  onImport: (s: Source) => void;
  error: string;
}

interface NewCompanyFields {
  nameAr: string;
  nameEn: string;
  taxNumber: string;
  commercialRegister: string;
  phone: string;
  address: string;
  businessType: 'manufacturing' | 'trading' | 'services';
}

const BUSINESS_TYPE_OPTIONS: Array<{ value: NewCompanyFields['businessType']; label: string }> = [
  { value: 'manufacturing', label: 'تصنيع' },
  { value: 'trading', label: 'تجارة (بيع وشراء فقط)' },
  { value: 'services', label: 'خدمات' },
];

const NewCompanyWizard: React.FC<{ onDone: (fields: NewCompanyFields) => void; onCancel: () => void }> = ({
  onDone,
  onCancel,
}) => {
  const [fields, setFields] = useState<NewCompanyFields>({
    nameAr: '',
    nameEn: '',
    taxNumber: '',
    commercialRegister: '',
    phone: '',
    address: '',
    businessType: 'manufacturing',
  });
  const set = (key: keyof NewCompanyFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setFields(f => ({ ...f, [key]: e.target.value }));

  return (
    <form
      className="space-y-2"
      onSubmit={e => {
        e.preventDefault();
        onDone(fields);
      }}
    >
      <p className="text-xs text-cream-800">بيانات الشركة الأساسية (يمكن تعديلها لاحقًا من الإعدادات).</p>
      <input className={input} placeholder="اسم الشركة بالعربية *" value={fields.nameAr} onChange={set('nameAr')} required />
      <input className={input} placeholder="اسم الشركة بالإنجليزية" value={fields.nameEn} onChange={set('nameEn')} dir="ltr" />
      <div className="grid grid-cols-2 gap-2">
        <input className={input} placeholder="الرقم الضريبي" value={fields.taxNumber} onChange={set('taxNumber')} dir="ltr" />
        <input className={input} placeholder="السجل التجاري" value={fields.commercialRegister} onChange={set('commercialRegister')} dir="ltr" />
      </div>
      <input className={input} placeholder="رقم الهاتف" value={fields.phone} onChange={set('phone')} dir="ltr" />
      <input className={input} placeholder="العنوان" value={fields.address} onChange={set('address')} />

      <div>
        <label className="block text-xs font-bold text-cream-800 mb-1">نوع النشاط *</label>
        <div className="grid grid-cols-3 gap-2">
          {BUSINESS_TYPE_OPTIONS.map(opt => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setFields(f => ({ ...f, businessType: opt.value }))}
              className={`py-2 px-2 rounded-xl text-xs font-bold border ${
                fields.businessType === opt.value
                  ? 'bg-brand-500 text-white border-brand-500'
                  : 'bg-white border-cream-300 text-cream-800'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {fields.businessType !== 'manufacturing' && (
          <p className="text-[11px] text-cream-700 mt-1">
            هيتم إخفاء شاشات الإنتاج والجودة والتكاليف من القائمة الجانبية تلقائيًا — تقدر تظهرها تاني من الإعدادات لو احتجتها.
          </p>
        )}
      </div>

      <div className="flex gap-2 pt-1">
        <button type="button" className={secondary} onClick={onCancel}>
          إلغاء
        </button>
        <button type="submit" className={primary}>
          إنشاء الشركة
        </button>
      </div>
    </form>
  );
};

const FirstTimeSetup: React.FC<SetupProps> = ({ onImport, error }) => {
  const [local] = useState<ERPDatabaseSchema | null>(() => readLegacyLocalDatabase());
  const [fileError, setFileError] = useState('');
  const [showWizard, setShowWizard] = useState(false);

  const startNewCompany = (fields: NewCompanyFields) => {
    const db = createEmptyDatabase();
    db.company = {
      ...db.company,
      nameAr: fields.nameAr.trim() || db.company.nameAr,
      nameEn: fields.nameEn.trim(),
      taxNumber: fields.taxNumber.trim(),
      commercialRegister: fields.commercialRegister.trim(),
      phone: fields.phone.trim(),
      address: fields.address.trim(),
      businessType: fields.businessType,
    };
    onImport({ label: 'شركة جديدة', db });
  };

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileError('');
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const parsed = JSON.parse(String(ev.target?.result));
        if (!(parsed && parsed.company && parsed.accounts && parsed.items)) {
          setFileError('ملف النسخة الاحتياطية غير صالح');
          return;
        }
        onImport({ label: `ملف النسخة الاحتياطية (${file.name})`, db: normalizeStoredDatabase(parsed) });
      } catch {
        setFileError('حدث خطأ في قراءة ملف النسخة الاحتياطية');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <Shell title="الإعداد لأول مرة">
      <p className="text-sm leading-6">
        قاعدة البيانات السحابية فارغة. اختر مصدر البيانات الذي سيُرفع <b>مرة واحدة</b> ليصبح النسخة الأساسية لكل الأجهزة.
        يُفضّل أخذ نسخة احتياطية من النسخة القديمة قبل البدء.
      </p>

      {local && (
        <div className="rounded-xl border border-cream-300 p-3 space-y-2">
          <p className="text-sm font-bold">بيانات هذا المتصفح (النسخة القديمة)</p>
          <p className="text-xs text-cream-800 leading-5">{summarize(local)}</p>
          <button className={primary} onClick={() => onImport({ label: 'بيانات هذا المتصفح', db: local })}>
            رفع بيانات هذا المتصفح للسحابة
          </button>
        </div>
      )}

      <div className="rounded-xl border border-cream-300 p-3 space-y-2">
        <p className="text-sm font-bold">ملف نسخة احتياطية (.json)</p>
        <p className="text-xs text-cream-800">من الإعدادات في النسخة القديمة: تصدير نسخة احتياطية.</p>
        <input type="file" accept=".json,application/json" onChange={onFile} className="text-xs" />
        {fileError && <p className="text-xs text-red-700 font-bold">{fileError}</p>}
      </div>

      <div className="rounded-xl border border-cream-300 p-3 space-y-2">
        <p className="text-sm font-bold">البدء بشركة جديدة</p>
        <p className="text-xs text-cream-800">دليل الحسابات والمخازن الافتراضية فقط — بدون أصناف أو موردين أو حركات.</p>
        {showWizard ? (
          <NewCompanyWizard onDone={startNewCompany} onCancel={() => setShowWizard(false)} />
        ) : (
          <button className={primary} onClick={() => setShowWizard(true)}>
            بدء نظام جديد
          </button>
        )}
      </div>

      <div className="rounded-xl border border-dashed border-cream-300 p-3 space-y-2">
        <p className="text-sm font-bold">بيانات تجريبية (مصنع رقائق — للاستكشاف فقط)</p>
        <p className="text-xs text-cream-800">كتالوج كامل وهمي: 11 منتج، وصفات تصنيع، موردين، مندوب مبيعات — لتجربة شاشات النظام. لا تُستخدم لنشاط حقيقي.</p>
        <button className={secondary} onClick={() => onImport({ label: 'بيانات تجريبية (مصنع رقائق)', db: createDemoManufacturingDatabase() })}>
          تحميل بيانات تجريبية
        </button>
      </div>

      {error && <p className="text-sm text-red-700 font-bold">{error}</p>}
    </Shell>
  );
};

export const CloudGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const rt = getCloudRuntime();
  const [retryable, setRetryable] = useState(false);
  const [phase, setPhase] = useState<Phase>(rt ? (rt.auth.getSession() ? 'connecting' : 'signin') : 'config');
  const [message, setMessage] = useState('');
  const [setupError, setSetupError] = useState('');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [relogin, setRelogin] = useState(false);
  const started = useRef(false);

  // Data is loaded: decide WHO this signed-in person is inside the ERP, then open it.
  const finish = useCallback(async () => {
    if (!rt) return;
    const session = rt.auth.getSession();
    let serverRole: string | null = null;
    try {
      serverRole = (await rt.store.stats()).role ?? null;
    } catch {
      serverRole = null;
    }
    const isDbAdmin = serverRole === 'admin';
    // YZ-SEC (006): the role the SERVER reports governs the app from here on.
    const who = { email: session?.email ?? '', authUserId: session?.userId ?? '', isDbAdmin, serverRole };
    // YZ-62 fix: the company records arrive from the cloud one by one, so the
    // additive chart migrations never ran on them. Give the loaded chart the
    // generic accounts this build needs (additive only) before the app renders.
    try {
      const chart = erpDb.ensureGenericChartAccounts();
      if (chart.added.length > 0) {
        console.info(`[chart] added missing generic accounts: ${chart.added.join(', ')}`);
      }
    } catch (e) {
      console.error('Could not apply the generic chart accounts:', e);
    }
    const res = resolveCloudIdentity(erpDb.getSnapshot().users, who);
    if (res.ok) {
      AuthService.startCloudSession(res.user);
    } else if (res.reason === 'bootstrap') {
      const owner = buildOwnerUser(who, generateErpId('usr'));
      erpDb.mutate(draft => {
        draft.users.push(owner);
      });
      AuthService.startCloudSession(owner);
    } else {
      AuthService.logout();
      setMessage(res.messageAr);
      setPhase('noaccess');
      return;
    }
    rt.sync.startPolling();
    setPhase('ready');
  }, [rt]);

  const connect = useCallback(async () => {
    if (!rt) return;
    setPhase('connecting');
    setMessage('');
    try {
      // Fix 6 (speed-fix list): hydrate from this device's IndexedDB offline
      // cache (if any) BEFORE the sync engine connects, so cached data and
      // the sync position are primed together and the sync engine never
      // starts from a half-empty database. A device with no cache yet (or
      // whose read fails) simply gets `false` here and connects exactly as
      // before this fix — straight from an empty database, waiting on rt.sync.connect() below.
      await hydrateOfflineCache(rt);
      const { empty } = await rt.sync.connect();
      if (empty) {
        // "empty" only means this account can read nothing. Only an admin may start
        // the first import; any other role may simply not be allowed to see the data.
        let role: string | null | undefined;
        try {
          role = (await rt.store.stats()).role;
        } catch {
          role = null;
        }
        setMessage('');
        setPhase(role === 'admin' ? 'setup' : 'noaccess');
      } else await finish();
    } catch (e) {
      if (e instanceof RemoteRejectedError && e.code === 'auth') {
        setPhase('signin');
        return;
      }
      setRetryable(e instanceof RemoteUnavailableError);
      setMessage((e as Error).message || 'تعذّر الاتصال بالخادم');
      setPhase('fatal');
    }
  }, [rt, finish]);

  // connection was down while opening: keep trying by itself instead of waiting for a tap
  useEffect(() => {
    if (phase !== 'fatal' || !retryable) return;
    const t = setTimeout(() => void connect(), 5000);
    return () => clearTimeout(t);
  }, [phase, retryable, connect]);

  useEffect(() => {
    if (!rt || started.current) return;
    started.current = true;
    if (rt.auth.getSession()) void connect();
  }, [rt, connect]);

  // come back to the tab -> catch up immediately; connection returns -> save what is waiting
  useEffect(() => {
    if (!rt || phase !== 'ready') return;
    const onVisible = () => {
      if (!document.hidden) void rt.sync.pollOnce();
    };
    const onOnline = () => void rt.sync.flushNow();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [rt, phase]);

  const doImport = async (source: Source) => {
    if (!rt) return;
    const ok = window.confirm(
      `سيتم رفع «${source.label}» إلى قاعدة البيانات السحابية ليصبح النسخة الأساسية لكل الأجهزة.\n\n${summarize(source.db)}\n\nهل تريد المتابعة؟`,
    );
    if (!ok) return;
    setSetupError('');
    setProgress({ done: 0, total: 0 });
    setPhase('importing');
    try {
      await rt.sync.importAll(source.db as unknown as Record<string, any>, (done, total) => setProgress({ done, total }));
      const { empty } = await rt.sync.connect();
      if (empty) throw new Error('لم تُحفظ أي بيانات على الخادم');
      await finish();
    } catch (e) {
      setSetupError((e as Error).message || 'فشل رفع البيانات');
      setPhase('setup');
    }
  };

  const signOut = async () => {
    if (rt) {
      rt.sync.stop();
      await rt.auth.signOut();
    }
    await clearOfflineCache();
    window.location.reload();
  };

  if (!rt || phase === 'config') {
    return (
      <Shell title="النسخة السحابية غير مضبوطة">
        <p className="text-sm leading-6">
          لم يتم تحديد بيانات الاتصال بـ Supabase. أضف المتغيرين <code dir="ltr">VITE_SUPABASE_URL</code> و{' '}
          <code dir="ltr">VITE_SUPABASE_ANON_KEY</code> ثم أعد بناء التطبيق. الخطوات في ملف{' '}
          <code dir="ltr">docs/CLOUD_SETUP_AR.md</code>.
        </p>
      </Shell>
    );
  }

  if (phase === 'signin') {
    return (
      <Shell title="تسجيل الدخول إلى النظام السحابي">
        <SignInForm onSignedIn={() => void connect()} />
      </Shell>
    );
  }

  if (phase === 'connecting') {
    return (
      <Shell title="جاري تحميل بيانات الشركة…">
        <Skeleton rows={5} />
      </Shell>
    );
  }

  if (phase === 'importing') {
    const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
    return (
      <Shell title="جاري رفع البيانات للسحابة…">
        <div className="h-3 rounded-full bg-cream-200 overflow-hidden">
          <div className="h-full bg-brand-500 transition-all" style={{ width: `${pct}%` }} />
        </div>
        <p className="text-xs text-center text-cream-800">
          {progress.done} / {progress.total} — لا تغلق الصفحة
        </p>
      </Shell>
    );
  }

  if (phase === 'setup') {
    return <FirstTimeSetup onImport={source => void doImport(source)} error={setupError} />;
  }

  if (phase === 'noaccess') {
    return (
      <Shell title="لا توجد بيانات متاحة لهذا الحساب">
        <p className="text-sm leading-6 text-ink-800 font-bold">
          {message ||
            'لا يستطيع هذا الحساب قراءة أي بيانات حاليًا. قد تكون السحابة فارغة أو صلاحيات حسابك لا تشمل البيانات. اطلب من المدير رفع البيانات أو مراجعة صلاحيات حسابك، ثم أعد المحاولة.'}
        </p>
        <button className={primary} onClick={() => void connect()}>
          إعادة المحاولة
        </button>
        <button className={secondary} onClick={() => void signOut()}>
          تسجيل الخروج
        </button>
      </Shell>
    );
  }

  if (phase === 'fatal') {
    return (
      <Shell title="تعذّر فتح النظام السحابي">
        <p className="text-sm leading-6 text-red-800 font-bold">{message}</p>
        <button className={primary} onClick={() => void connect()}>
          إعادة المحاولة
        </button>
        <button className={secondary} onClick={() => void signOut()}>
          تسجيل الخروج
        </button>
      </Shell>
    );
  }

  return (
    <>
      {children}
      <SyncBadge sync={rt.sync} email={rt.auth.getSession()?.email} onSignOut={() => void signOut()} onRelogin={() => setRelogin(true)} />
      {relogin && (
        <div className="fixed inset-0 z-[110] bg-black/40 flex items-center justify-center p-4">
          <div className={card} dir="rtl">
            <p className="text-sm font-bold text-center">انتهت جلسة الدخول — سجّل الدخول لحفظ تغييراتك</p>
            <SignInForm
              defaultEmail={rt.auth.getSession()?.email}
              onSignedIn={() => {
                setRelogin(false);
                rt.sync.dismissNotice();
                void rt.sync.flushNow();
              }}
            />
          </div>
        </div>
      )}
    </>
  );
};
