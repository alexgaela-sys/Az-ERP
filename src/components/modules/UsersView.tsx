import React, { useMemo, useState } from 'react';
import { useDbVersion } from '../../hooks/useDbVersion';
import { useModuleWriteAccess } from '../../hooks/usePermissions';
import { 
  KeyRound, Plus, Shield, ShieldCheck, UserCheck, 
  Lock, Check, Trash2, Key, Power
} from 'lucide-react';
import { erpDb, CLOUD_STORAGE_MODE } from '../../services/db';
import { callAdminUsers } from '../cloud/adminUsers';
import { MasterDataService } from '../../services/masterData';
import { AuthService } from '../../services/auth';
import { PromptDialog } from '../PromptDialog';
import { RoleName, User, PermissionAction } from '../../types/erp';
import {
  ALL_MODULES, ASSIGNABLE_ACTIONS, MODULE_LABELS_AR, ACTION_LABELS_AR,
  PermissionService, ModuleKey,
} from '../../services/permissions';

export const UsersView: React.FC = () => {
  const db = erpDb.getSnapshot();
  // YZ-54: erpDb mutates in place, so the users table only refreshed after a
  // full reload. Subscribing to the db version re-renders it right after a save.
  const dbVersion = useDbVersion();
  const allUsers = useMemo(() => db.users.slice(), [db.users, dbVersion]);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [busy, setBusy] = useState(false);
  // QA-25: UI permission affordance (service authorization stays the real wall).
  const writeAccess = useModuleWriteAccess('users', 'إدارة المستخدمين');
  // F23: explicit per-user, per-module, per-action permission assignment.
  const [permUserId, setPermUserId] = useState<string>('');
  const [permDraft, setPermDraft] = useState<Record<string, PermissionAction[]>>({});

  // Form State
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  // F15: no default password — the admin must type one explicitly.
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<RoleName>('Chief Accountant');

  const roles: RoleName[] = [
    'Super Admin',
    'General Manager',
    'Chief Accountant',
    'Accountant',
    'Cost Accountant',
    'Warehouse Manager',
    'Warehouse Employee',
    'Sales Manager',
    'Sales Representative',
    'Purchasing Manager',
    'Production Manager',
    'Treasury Accountant',
    'Viewer'
  ];

  const handleSaveUser = async () => {
    if (busy) return;
    if (!name.trim() || (!CLOUD_STORAGE_MODE && !username.trim())) {
      alert('يرجى إدخال اسم المستخدم وبياناته');
      return;
    }
    if (!password.trim()) {
      alert('كلمة المرور مطلوبة — لا يوجد كلمة مرور افتراضية (الحد الأدنى 6 أحرف)');
      return;
    }

    if (CLOUD_STORAGE_MODE) {
      // The sign-in account is created on the server; the ERP user keeps the role and
      // permissions (no password is stored in the ERP). Both must succeed or neither stays.
      const mail = email.trim().toLowerCase();
      if (!mail) { alert('البريد الإلكتروني مطلوب: هو اسم الدخول للنظام'); return; }
      setBusy(true);
      const acc = await callAdminUsers({
        // YZ-SEC (006): the sign-in account carries the REAL role, so the server
        // can enforce it. 'admin' is the owner role; everything else is a role name.
        action: 'create', email: mail, password, role: role === 'Super Admin' ? 'admin' : role,
      });
      if (!acc.ok || !acc.user_id) {
        setBusy(false);
        alert(acc.ok ? 'تعذر إنشاء حساب الدخول' : acc.messageAr);
        return;
      }
      const res = MasterDataService.createUser({
        username: username.trim() || mail.split('@')[0],
        password: '',
        authUserId: acc.user_id,
        name,
        email: mail,
        role,
        userId: 'usr-admin',
        userName: 'المشرف العام (Admin)',
      });
      if (!res.success) {
        await callAdminUsers({ action: 'delete', user_id: acc.user_id });
        setBusy(false);
        alert(res.error || 'تعذر إنشاء المستخدم');
        return;
      }
      setBusy(false);
      setShowAddModal(false);
      setName(''); setUsername(''); setPassword(''); setEmail('');
      setSavedMsg(`تم إنشاء المستخدم ${name} وحساب الدخول بتاعه على السيرفر بنجاح.`);
      return;
    }

    // F15: guarded service write; password is mandatory (no insecure default).
    const res = MasterDataService.createUser({
      username,
      password,
      name,
      email,
      role,
      mustChangePassword: true,
      userId: 'usr-admin',
      userName: 'المشرف العام (Admin)',
    });
    if (!res.success) {
      alert(res.error || 'تعذر إنشاء المستخدم');
      return;
    }

    setShowAddModal(false);
    setName('');
    setUsername('');
    setEmail('');
    setSavedMsg(`تم إنشاء المستخدم ${name} بكلمة سر مؤقتة — لازم يغيّرها أول دخول.`);
    setIssuedTemp({ username: username.trim().toLowerCase(), password });
    setPassword('');
  };

  // ---- cloud-only account actions ----
  // In-app password dialog instead of window.prompt (report bug 7 / rec. 6):
  // the browser prompt closed itself before anything could be typed, and a
  // password typed into a native prompt can end up in the browser's history.
  const [pwDialog, setPwDialog] = useState<{ mode: 'create' | 'reset' | 'temp'; user: User } | null>(null);
  // YZ-68 (بند 15): كلمة السر المؤقتة بتتعرض مرة واحدة للمسؤول عشان يسلّمها.
  const [issuedTemp, setIssuedTemp] = useState<{ username: string; password: string } | null>(null);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);

  const runCreateLogin = async (u: User, pw: string) => {
    if (!u.email) { setPwError('هذا المستخدم ليس له بريد إلكتروني. احذفه وأنشئه من جديد ببريد.'); return; }
    setPwBusy(true);
    const session = AuthService.getCurrentSession();
    const acc = await callAdminUsers({
      action: 'create', email: u.email, password: pw,
      role: u.role === 'Super Admin' ? 'admin' : u.role,
    });
    if (!acc.ok || !acc.user_id) { setPwBusy(false); setPwError(acc.ok ? 'تعذر الإنشاء' : acc.messageAr); return; }
    const res = MasterDataService.linkAuthUser(u.id, acc.user_id, {
      userId: session?.user.id, userName: session?.user.name,
    });
    setPwBusy(false);
    if (!res.success) { setPwError(res.error || 'تعذر ربط الحساب'); return; }
    setPwDialog(null);
  };

  const generateTempPassword = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = new Uint32Array(12);
    (typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto.getRandomValues(bytes) : bytes.map(() => Math.floor(Math.random() * 4294967296)));
    const body = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
    return `Yz-${body}`;
  };

  const issueTempPassword = (u: User) => { setPwError(null); setPwDialog({ mode: 'temp', user: u }); };

  const runSetTempPassword = async (u: User, pw: string) => {
    const session = AuthService.getCurrentSession();
    if (u.authUserId) {
      const r = await callAdminUsers({ action: 'set_password', user_id: u.authUserId, password: pw });
      if (!r.ok) { setPwError(r.messageAr); return; }
      // الحساب السحابي: الكلمة على السيرفر، والعلامة المحلية مش بتنطبق عليه.
      void session;
    } else {
      const res = MasterDataService.setTemporaryPassword(u.id, pw, { userId: session?.user.id, userName: session?.user.name });
      if (!res.success) { setPwError(res.error || 'تعذر إصدار كلمة السر المؤقتة'); return; }
    }
    setPwDialog(null);
    setIssuedTemp({ username: u.username, password: pw });
  };

  const runResetPassword = async (u: User, pw: string) => {
    if (!u.authUserId) { setPwError('هذا المستخدم ليس له حساب دخول على السيرفر بعد.'); return; }
    setPwBusy(true);
    const r = await callAdminUsers({ action: 'set_password', user_id: u.authUserId, password: pw });
    setPwBusy(false);
    if (!r.ok) { setPwError(r.messageAr); return; }
    setPwDialog(null);
  };

  const handleCreateLogin = (u: User) => { setPwError(null); setPwDialog({ mode: 'create', user: u }); };
  const handleResetPassword = (u: User) => { setPwError(null); setPwDialog({ mode: 'reset', user: u }); };

  /**
   * YZ-SEC (006): push this user's ERP role to the server as the member's role.
   * The server is what enforces permissions now, so a role changed here must be
   * sent there too — otherwise the login keeps its previous server role.
   */
  const handleSyncServerRole = async (u: User) => {
    if (busy || !u.authUserId) return;
    setBusy(true);
    const r = await callAdminUsers({
      action: 'set_role', user_id: u.authUserId,
      role: u.role === 'Super Admin' ? 'admin' : u.role,
    });
    setBusy(false);
    alert(r.ok
      ? `تم تثبيت الدور «${u.role}» على السيرفر — الصلاحيات دي هي اللي هتتنفذ`
      : r.messageAr);
  };

  const submitPassword = (value: string) => {
    if (!pwDialog) return;
    if (value.length < 6) { setPwError('كلمة المرور يجب أن تكون 6 أحرف فأكثر.'); return; }
    setPwError(null);
    if (pwDialog.mode === 'create') void runCreateLogin(pwDialog.user, value);
    else if (pwDialog.mode === 'temp') void runSetTempPassword(pwDialog.user, value);
    else void runResetPassword(pwDialog.user, value);
  };

  // Opt-in multi-branch: only meaningful (and only shown) once a second
  // branch exists — see src/components/modules/CashierView.tsx.
  const handleSetBranch = (u: User, branchId: string) => {
    const res = MasterDataService.setUserBranch(u.id, branchId || null, {
      userId: 'usr-admin', userName: 'المشرف العام (Admin)',
    });
    if (!res.success) alert(res.error || 'تعذر تعيين الفرع');
  };

  const handleToggleActive = async (u: User) => {
    if (busy) return;
    const next = !u.active;
    if (!window.confirm(next ? `تفعيل المستخدم "${u.name}"؟` : `تعطيل المستخدم "${u.name}"؟ لن يستطيع الدخول.`)) return;
    setBusy(true);
    if (CLOUD_STORAGE_MODE && u.authUserId) {
      const r = await callAdminUsers({ action: 'set_active', user_id: u.authUserId, active: next });
      if (!r.ok) { setBusy(false); alert(r.messageAr); return; }
    }
    const res = MasterDataService.setUserActive(u.id, next, { userId: 'usr-admin', userName: 'المشرف العام (Admin)' });
    setBusy(false);
    if (!res.success) alert(res.error || 'تعذر تغيير الحالة');
  };

  const handleDeleteUser = async (userId: string, userName: string) => {
    if (userId === 'usr-admin') {
      alert('لا يمكن حذف حساب المشرف العام الأساسي للنظام');
      return;
    }
    if (busy) return;
    if (confirm(`هل أنت متأكد من حذف المستخدم "${userName}"؟`)) {
      const target = db.users.find(x => x.id === userId);
      setBusy(true);
      if (CLOUD_STORAGE_MODE && target?.authUserId) {
        const r = await callAdminUsers({ action: 'delete', user_id: target.authUserId });
        if (!r.ok) { setBusy(false); alert(r.messageAr); return; }
      }
      const res = MasterDataService.deleteUser(userId, {
        userId: 'usr-admin', userName: 'المشرف العام (Admin)',
      });
      setBusy(false);
      if (!res.success) alert(res.error || 'تعذر حذف المستخدم');
    }
  };

  // ---------- F23: permission matrix ----------
  const editableUsers = db.users.filter(u => u.role !== 'Super Admin');
  const activePermUser = db.users.find(u => u.id === permUserId) || null;

  const loadPermissions = (userId: string) => {
    setPermUserId(userId);
    const u = db.users.find(x => x.id === userId);
    setPermDraft(u?.permissions ? { ...u.permissions } : {});
  };

  const togglePerm = (module: ModuleKey, action: PermissionAction) => {
    const cur = permDraft[module] || PermissionService.getActions(activePermUser?.role || 'Viewer', module);
    const next = cur.includes(action) ? cur.filter(a => a !== action) : [...cur, action];
    setPermDraft({ ...permDraft, [module]: next });
  };

  const savePermissions = () => {
    if (!permUserId) return;
    const res = MasterDataService.updateUserPermissions({
      userId: permUserId,
      permissions: permDraft as Record<string, string[]>,
      options: { userId: 'usr-admin', userName: 'المشرف العام (Admin)' },
    });
    if (!res.success) { alert(res.error || 'تعذر حفظ الصلاحيات'); return; }
    alert('تم حفظ الصلاحيات — يسري المبدأ فورًا على مستوى الخدمات (AuthorizationService)');
  };

  const resetPermissions = () => {
    if (!permUserId) return;
    const res = MasterDataService.resetUserPermissions(permUserId, {
      userId: 'usr-admin', userName: 'المشرف العام (Admin)',
    });
    if (!res.success) { alert(res.error || 'تعذر إلغاء التخصيص'); return; }
    setPermDraft({});
    alert('تم إلغاء التخصيص والعودة إلى صلاحيات الدور');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">المستخدمون والصلاحيات (Users & RBAC)</h2>
          <p className="text-xs text-slate-500 mt-1">
            إدارة حسابات الفريق وصلاحيات الدخول (المشرف العام، المدير المالي، مديري الإنتاج والمخازن)
          </p>
        </div>

        <button
          onClick={() => setShowAddModal(true)}
          disabled={!writeAccess.canCreate}
          title={writeAccess.canCreate ? '' : writeAccess.createDeniedTitle}
          className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Plus className="w-4 h-4" />
          <span>إضافة مستخدم جديد</span>
        </button>
      </div>

      {/* YZ-54: نجاح الحفظ يظهر جوه الشاشة، والجدول بيتحدّث فورًا. */}
      {savedMsg && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center justify-between gap-3">
          <span>{savedMsg}</span>
          <button onClick={() => setSavedMsg(null)} className="text-emerald-700 hover:text-emerald-900 font-black">×</button>
        </div>
      )}

      {/* Users Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <table className="w-full text-right text-xs">
          <thead className="bg-slate-100 text-slate-700 font-bold">
            <tr>
              <th className="p-3.5">اسم الموظف / المسؤول</th>
              <th className="p-3.5">اسم الدخول (Username)</th>
              <th className="p-3.5">{CLOUD_STORAGE_MODE ? 'حساب الدخول' : 'كلمة المرور'}</th>
              <th className="p-3.5">الدور الوظيفي (Role)</th>
              {db.branches.length > 1 && <th className="p-3.5 text-center">الفرع</th>}
              <th className="p-3.5 text-center">الحالة</th>
              <th className="p-3.5 text-center">آخر تسجيل دخول</th>
              <th className="p-3.5 text-center">الإجراءات</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {allUsers.map(u => (
              <tr key={u.id} className="hover:bg-slate-50">
                <td className="p-3.5 font-bold text-slate-900">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-full bg-slate-900 text-amber-400 flex items-center justify-center font-bold text-xs shadow-xs">
                      {u.role === 'Super Admin' ? <Shield className="w-4 h-4 text-amber-400" /> : u.name.charAt(0)}
                    </div>
                    <div>
                      <div className="font-bold text-slate-900">{u.name}</div>
                      <div className="text-[11px] text-slate-400 font-mono">{u.email || '—'}</div>
                    </div>
                  </div>
                </td>
                <td className="p-3.5 font-mono font-bold text-slate-800">
                  @{u.username}
                  {u.mustChangePassword && (
                    <span className="block mt-0.5 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-300 font-bold w-fit" title={u.tempPasswordIssuedAt ? `صدرت: ${u.tempPasswordIssuedAt.replace('T', ' ').substring(0, 16)}` : ''}>
                      كلمة سر مؤقتة
                    </span>
                  )}
                </td>
                <td className="p-3.5 font-mono text-slate-500">
                  <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px]">
                    {CLOUD_STORAGE_MODE ? (u.authUserId ? 'مفعّل' : 'بدون حساب') : u.password ? '•••••' : '—'}
                  </span>
                </td>
                <td className="p-3.5 font-bold text-indigo-700 whitespace-nowrap">
                  <span className={`inline-block px-2.5 py-1 rounded-full text-xs font-bold border whitespace-nowrap ${
                    u.role === 'Super Admin' 
                      ? 'bg-amber-50 text-amber-900 border-amber-300' 
                      : 'bg-indigo-50 text-indigo-800 border-indigo-200'
                  }`}>
                    {u.role}
                  </span>
                </td>
                {db.branches.length > 1 && (
                  <td className="p-3.5 text-center">
                    <select
                      value={u.branchId || ''}
                      onChange={e => handleSetBranch(u, e.target.value)}
                      className="px-2 py-1 rounded-lg bg-slate-50 border border-slate-300 text-[11px] font-bold"
                      title="الفرع الذي يبيع منه هذا المستخدم في شاشة الكاشير (بدون اختيار يدوي)"
                    >
                      <option value="">— بدون تعيين (اختيار يدوي) —</option>
                      {db.branches.filter(b => b.active).map(b => (
                        <option key={b.id} value={b.id}>{b.nameAr}</option>
                      ))}
                    </select>
                  </td>
                )}
                <td className="p-3.5 text-center">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    u.active ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                  }`}>
                    {u.active ? 'نشط ومفعل' : 'معطّل'}
                  </span>
                </td>
                <td className="p-3.5 text-center text-slate-500 font-mono text-[11px]">
                  {u.lastLogin ? u.lastLogin.replace('T', ' ').substring(0, 16) : '—'}
                </td>
                <td className="p-3.5 text-center">
                  <div className="flex items-center justify-center gap-1.5">
                    {u.role !== 'Super Admin' && (
                      <button
                        onClick={() => loadPermissions(u.id)}
                        className={`p-1.5 rounded-lg transition cursor-pointer ${
                          permUserId === u.id ? 'bg-amber-100 text-amber-800' : 'text-slate-400 hover:text-amber-600 hover:bg-amber-50'
                        }`}
                        title="تخصيص الصلاحيات"
                      >
                        <Shield className="w-4 h-4" />
                      </button>
                    )}
                    {CLOUD_STORAGE_MODE && !u.authUserId && (
                      <button
                        onClick={() => void handleCreateLogin(u)}
                        disabled={busy}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 transition cursor-pointer disabled:opacity-40"
                        title="إنشاء حساب دخول"
                      >
                        <Plus className="w-4 h-4" />
                      </button>
                    )}
                    {u.id !== 'usr-admin' && u.username !== 'admin' && (
                      <button
                        onClick={() => issueTempPassword(u)}
                        disabled={busy}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-amber-700 hover:bg-amber-50 transition cursor-pointer disabled:opacity-40"
                        title="إصدار كلمة سر مؤقتة (لازم تتغير أول دخول)"
                      >
                        <KeyRound className="w-4 h-4" />
                      </button>
                    )}
                    {CLOUD_STORAGE_MODE && u.authUserId && (
                      <button
                        onClick={() => void handleResetPassword(u)}
                        disabled={busy}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-700 hover:bg-indigo-50 transition cursor-pointer disabled:opacity-40"
                        title="تغيير كلمة المرور"
                      >
                        <KeyRound className="w-4 h-4" />
                      </button>
                    )}
                    {CLOUD_STORAGE_MODE && u.authUserId && u.role !== 'Super Admin' && (
                      <button
                        onClick={() => void handleSyncServerRole(u)}
                        disabled={busy}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 transition cursor-pointer disabled:opacity-40"
                        title={`تثبيت الدور «${u.role}» على السيرفر (ده اللي بيتنفذ فعليًا)`}
                      >
                        <ShieldCheck className="w-4 h-4" />
                      </button>
                    )}
                    {u.role !== 'Super Admin' && (
                      <button
                        onClick={() => void handleToggleActive(u)}
                        disabled={busy}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-amber-700 hover:bg-amber-50 transition cursor-pointer disabled:opacity-40"
                        title={u.active ? 'تعطيل المستخدم' : 'تفعيل المستخدم'}
                      >
                        <Power className="w-4 h-4" />
                      </button>
                    )}
                    {u.id !== 'usr-admin' && u.username !== 'admin' && (
                      <button
                        onClick={() => handleDeleteUser(u.id, u.name)}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                        title="حذف المستخدم"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* F23: EXPLICIT permission matrix (per module x per action) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black text-slate-900">إدارة صلاحيات المستخدمين (Permissions Matrix)</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              تخصيص صريح لكل مستخدم: عرض / إضافة / تعديل / حذف / اعتماد / ترحيل لكل نموذج. الحد الحقيقي للتنفيذ هو
              ‏AuthorizationService على مستوى الخدمات — الواجهة ترسيخ إضافي فقط ولا يمكن منح صلاحيات بتعديل المتصفح.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={permUserId}
              onChange={(e) => loadPermissions(e.target.value)}
              className="p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold"
            >
              <option value="">— اختر مستخدمًا —</option>
              {editableUsers.map(u => (
                <option key={u.id} value={u.id}>{u.name} ({u.username}) — {u.role}</option>
              ))}
            </select>
            <button
              onClick={savePermissions}
              disabled={!permUserId}
              className="px-3 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold disabled:opacity-40 cursor-pointer"
            >
              حفظ
            </button>
            <button
              onClick={resetPermissions}
              disabled={!permUserId}
              className="px-3 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold disabled:opacity-40 cursor-pointer"
            >
              إلغاء التخصيص
            </button>
          </div>
        </div>

        {activePermUser ? (
          <>
            <div className="text-[11px] text-slate-600 bg-slate-50 rounded-xl p-2">
              المستخدم: <b>{activePermUser.name}</b> — الدور: <b>{activePermUser.role}</b>.
              التخصيص الصريح يطغى على الدور في الوحدات المحددة فقط؛ باقي الوحدات تتبع مصفوفة الدور.
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-[11px]">
                <thead className="bg-slate-100 text-slate-700 font-bold">
                  <tr>
                    <th className="p-2">النموذج</th>
                    {ASSIGNABLE_ACTIONS.map(a => (
                      <th key={a} className="p-2 text-center">{ACTION_LABELS_AR[a]}</th>
                    ))}
                    <th className="p-2 text-center">مصدر</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ALL_MODULES.map(m => {
                    const explicit = permDraft[m];
                    const effective = explicit || PermissionService.getActions(activePermUser.role, m);
                    return (
                      <tr key={m}>
                        <td className="p-2 font-bold text-slate-800">{MODULE_LABELS_AR[m]}</td>
                        {ASSIGNABLE_ACTIONS.map(a => (
                          <td key={a} className="p-2 text-center">
                            <input
                              type="checkbox"
                              checked={effective.includes(a)}
                              onChange={() => togglePerm(m, a)}
                              className="w-4 h-4 accent-slate-900 cursor-pointer"
                            />
                          </td>
                        ))}
                        <td className="p-2 text-center">
                          <span className={`px-2 py-0.5 rounded-full font-bold ${
                            explicit ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-500'
                          }`}>
                            {explicit ? 'تخصيص صريح' : 'الدور'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="text-xs text-slate-400">اختر مستخدمًا لعرض وتخصيص صلاحياته.</p>
        )}
      </div>

      {/* Add User Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 text-right space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">إضافة مستخدم جديد للنظام</h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">✕</button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">اسم الموظف الثلاثي</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="مثال: أحمد عبد الرحمن"
                  className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                />
              </div>

              {!CLOUD_STORAGE_MODE && (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">اسم الدخول (Username)</label>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="ahmed"
                  className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  كلمة المرور المؤقتة (Password) — إجبارية، 6 أحرف فأكثر
                  <span className="block text-[10px] font-medium text-slate-500 mt-0.5">المستخدم بيغيّرها أول دخول، فمش هتتعرض تاني بعد ما تحفظ.</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••"
                    className="flex-1 p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setPassword(generateTempPassword())}
                    className="px-2.5 py-2.5 rounded-xl bg-slate-100 border border-slate-300 text-[11px] font-bold text-slate-700 hover:bg-slate-200"
                    title="توليد كلمة سر مؤقتة عشوائية"
                  >
                    توليد
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  {CLOUD_STORAGE_MODE ? 'البريد الإلكتروني (هو اسم الدخول للنظام)' : 'البريد الإلكتروني'}
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="ahmed@abdullah-erp.com"
                  className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">الدور الوظيفي والصلاحيات</label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as any)}
                  className="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-xs"
                >
                  {roles.map(r => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={() => void handleSaveUser()}
                disabled={busy}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-md cursor-pointer disabled:opacity-50"
              >
                {busy ? 'جاري الإنشاء…' : 'إنشاء المستخدم'}
              </button>
            </div>
          </div>
        </div>
      )}

      {issuedTemp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-3 text-right">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="font-bold text-base text-slate-900">كلمة السر المؤقتة</h3>
              <button onClick={() => { setIssuedTemp(null); setCopyMsg(null); }} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <p className="text-[11px] text-slate-600">سلّم الكلمة دي للمستخدم @{issuedTemp.username}. هتتعرض مرة واحدة بس، ولازم يغيّرها أول دخول.</p>
            <div className="rounded-xl bg-slate-900 text-amber-300 font-mono text-center text-lg font-black py-3 tracking-widest select-all">
              {issuedTemp.password}
            </div>
            {copyMsg && <div className="text-[11px] font-bold text-emerald-700">{copyMsg}</div>}
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                onClick={() => {
                  try {
                    void navigator.clipboard?.writeText(issuedTemp.password);
                    setCopyMsg('اتنسخت.');
                  } catch (e) { setCopyMsg('انسخها يدويًا من فوق.'); }
                }}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs"
              >
                نسخ
              </button>
              <button onClick={() => { setIssuedTemp(null); setCopyMsg(null); }} className="px-5 py-2 rounded-xl bg-slate-900 text-white font-bold text-xs">تم</button>
            </div>
          </div>
        </div>
      )}

      <PromptDialog
        open={!!pwDialog}
        title={pwDialog?.mode === 'create' ? 'إنشاء حساب دخول' : pwDialog?.mode === 'temp' ? 'إصدار كلمة سر مؤقتة' : 'تعيين كلمة مرور جديدة'}
        description={
          pwDialog?.mode === 'create'
            ? `سيُنشأ حساب دخول على السيرفر للبريد ${pwDialog?.user.email || ''} ويُربط بهذا المستخدم.`
            : pwDialog?.mode === 'temp'
              ? `كلمة سر مؤقتة للمستخدم ${pwDialog?.user.name || ''} (@${pwDialog?.user.username || ''}) — هتتعرض لك مرة واحدة، والمستخدم لازم يغيّرها أول دخول.`
              : `سيتم تغيير كلمة مرور الدخول للمستخدم ${pwDialog?.user.name || ''} (${pwDialog?.user.email || ''}).`
        }
        label="كلمة المرور الجديدة"
        inputType="text"
        required
        placeholder="6 أحرف فأكثر"
        confirmLabel={pwDialog?.mode === 'create' ? 'إنشاء الحساب' : pwDialog?.mode === 'temp' ? 'إصدار الكلمة المؤقتة' : 'تعيين كلمة المرور'}
        error={pwError}
        busy={pwBusy}
        onSubmit={submitPassword}
        onCancel={() => { setPwDialog(null); setPwError(null); }}
      />
    </div>
  );
};
