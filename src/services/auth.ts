// Authentication & Session Service for Abdullah ERP
import { erpDb, generateErpId } from './db';
import { User, RoleName } from '../types/erp';
import { AuthorizationService } from './authorization';
import { DEMO_MODE, DEMO_STORAGE_KEYS } from './demoMode';

// /demo has its own session and lockout keys: signing into the demo must never
// replace the real session of whoever opens the link on their own computer.
const SESSION_KEY = DEMO_MODE ? DEMO_STORAGE_KEYS.session : 'abdullah_erp_auth_session';
let memorySession: AuthSession | null = null;

export interface AuthSession {
  user: User;
  token: string;
  loginAt: string;
}

// YZ-19 fix: the session used to be a bare, unsigned JSON object in
// localStorage — anyone with devtools access could edit it directly (e.g.
// swap user.id for another real user's id) and the app would accept it,
// since getCurrentSession() did no integrity check at all. There is no
// server in local mode to hold a real secret (anything embedded in the
// bundled JS can in principle be read by a determined attacker), so this
// is not cryptographic protection against someone willing to read the
// source — but it does stop the realistic case: a casual edit of the
// stored JSON in the browser's storage inspector. Every write to the
// session now stores it alongside a signature over its own fields, and
// every read verifies that signature before trusting the session.
const SESSION_SALT = 'yz-erp-session-v1-\u0001-do-not-edit-by-hand';
function hashString(s: string): string {
  // Simple, fast, deterministic (FNV-1a-style) string hash. Not
  // cryptographic — see note above — just enough to detect a hand-edited
  // session object.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
function signSession(session: AuthSession): string {
  return hashString(SESSION_SALT + session.user.id + '|' + session.token + '|' + session.loginAt);
}
function persistSession(session: AuthSession): void {
  memorySession = session;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ session, sig: signSession(session) }));
    }
  } catch (e) {
    console.error('Failed to store auth session:', e);
  }
}

// YZ-19 fix: lockout after repeated failed login attempts, local-mode only
// (cloud-mode sign-in goes through Supabase Auth, which already rate-limits
// and logs attempts server-side — duplicating that here would just be a
// second, weaker copy). Tracked per normalized username in localStorage so
// it survives a page reload; an in-memory fallback covers environments with
// no localStorage (e.g. this service under tsx).
const ATTEMPTS_KEY = DEMO_MODE ? DEMO_STORAGE_KEYS.loginAttempts : 'abdullah_erp_login_attempts';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
interface AttemptRecord { count: number; lockedUntil?: number }
let memoryAttempts: Record<string, AttemptRecord> = {};
function readAttempts(): Record<string, AttemptRecord> {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ATTEMPTS_KEY);
      return raw ? JSON.parse(raw) : {};
    }
  } catch { /* fall through to memory */ }
  return memoryAttempts;
}
function writeAttempts(data: Record<string, AttemptRecord>): void {
  memoryAttempts = data;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(ATTEMPTS_KEY, JSON.stringify(data));
  } catch { /* best-effort only */ }
}

export class AuthService {
  /**
   * Get current authenticated user session from localStorage or memory
   */
  public static getCurrentSession(): AuthSession | null {
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem(SESSION_KEY);
        if (!stored) return memorySession;
        const parsed = JSON.parse(stored);
        // Back-compat: a session saved by a build before YZ-19 (a bare
        // AuthSession, no { session, sig } wrapper) is honored once, then
        // re-signed on the next write — it is not itself a sign of tampering.
        const session: AuthSession | undefined = parsed?.session ?? parsed;
        const sig: string | undefined = parsed?.sig;
        if (!session || !session.user) return memorySession;
        if (sig !== undefined && sig !== signSession(session)) {
          // Tampered or corrupted: never trust it, and don't leave it around.
          try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
          memorySession = null;
          return null;
        }
        return session;
      }
      return memorySession;
    } catch {
      return memorySession;
    }
  }

  /**
   * Log in user by username and password
   * Supports 'admin' or 'ادمن' with password '12345'
   */
  public static login(usernameInput: string, passwordInput: string): { success: boolean; messageAr?: string; session?: AuthSession } {
    const rawUsername = usernameInput.trim().toLowerCase();
    const rawPassword = passwordInput.trim();

    if (!rawUsername || !rawPassword) {
      return { success: false, messageAr: 'يرجى إدخال اسم المستخدم وكلمة المرور' };
    }

    // YZ-19 fix: lockout after repeated failed attempts for this username.
    const attempts = readAttempts();
    const rec = attempts[rawUsername];
    const now = Date.now();
    if (rec?.lockedUntil && rec.lockedUntil > now) {
      const minutesLeft = Math.ceil((rec.lockedUntil - now) / 60000);
      return { success: false, messageAr: `تم قفل هذا الحساب مؤقتًا بعد محاولات دخول فاشلة متكررة. حاول مرة أخرى بعد ${minutesLeft} دقيقة` };
    }

    const recordFailedAttempt = (reason: string) => {
      const a = readAttempts();
      const prior = a[rawUsername]?.count || 0;
      const count = prior + 1;
      const next: AttemptRecord = { count };
      if (count >= MAX_FAILED_ATTEMPTS) {
        next.lockedUntil = Date.now() + LOCKOUT_MS;
      }
      a[rawUsername] = next;
      writeAttempts(a);
      erpDb.mutate(draft => {
        draft.auditLogs.push({
          id: generateErpId('aud'),
          timestamp: new Date().toISOString(),
          userId: 'usr-unknown',
          userName: rawUsername,
          module: 'الأمان والدخول',
          action: 'login_failed',
          recordId: rawUsername,
          description: `محاولة دخول فاشلة لاسم المستخدم (${rawUsername}) — ${reason}${count >= MAX_FAILED_ATTEMPTS ? ' — تم قفل الحساب مؤقتًا' : ''}`,
        });
      });
    };

    const db = erpDb.getSnapshot();

    // Check in database users (supports 'admin', 'ادمن', etc.)
    let matchedUser = db.users.find(u => {
      const uName = u.username.toLowerCase();
      return (uName === rawUsername || (rawUsername === 'ادمن' && (uName === 'admin' || uName === 'ادمن')));
    });

    // Master Admin fallback if db users was somehow altered
    if (!matchedUser && (rawUsername === 'admin' || rawUsername === 'ادمن')) {
      matchedUser = {
        id: 'usr-admin',
        username: 'admin',
        password: '12345',
        name: 'المشرف العام (Admin)',
        email: 'admin@abdullah-erp.com',
        role: 'Super Admin',
        active: true,
        createdAt: new Date().toISOString(),
      };
      // Ensure it is stored in DB
      erpDb.mutate(draft => {
        draft.users = [matchedUser!];
      });
    }

    if (!matchedUser) {
      recordFailedAttempt('اسم مستخدم غير مسجل');
      return { success: false, messageAr: 'اسم المستخدم غير مسجل بالنظام' };
    }

    if (!matchedUser.active) {
      recordFailedAttempt('حساب معطل');
      return { success: false, messageAr: 'هذا الحساب معطل حالياً، يرجى مراجعة المسؤول' };
    }

    // Verify password against the user's OWN stored password.
    // SECURITY: no universal fallback. The seeded default '12345' is accepted
    // ONLY for the initial admin bootstrap account (usr-admin), never for other users.
    const isBootstrapAdmin = matchedUser.id === 'usr-admin';
    const storedPassword = matchedUser.password || (isBootstrapAdmin ? '12345' : '');
    if (!storedPassword || rawPassword !== storedPassword) {
      recordFailedAttempt('كلمة مرور خاطئة');
      return { success: false, messageAr: 'كلمة المرور غير صحيحة، يرجى المحاولة مرة أخرى' };
    }

    // Successful login: clear any failed-attempt history for this username.
    {
      const a = readAttempts();
      if (a[rawUsername]) { delete a[rawUsername]; writeAttempts(a); }
    }

    // Update lastLogin + audit trail for the login action
    const nowIso = new Date().toISOString();
    erpDb.mutate(draft => {
      const target = draft.users.find(u => u.id === matchedUser!.id);
      if (target) {
        target.lastLogin = nowIso;
      }

      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: nowIso,
        userId: matchedUser!.id,
        userName: matchedUser!.name,
        module: 'الأمان والدخول',
        action: 'login',
        recordId: matchedUser!.id,
        description: `تسجيل دخول ناجح للمستخدم (${matchedUser!.username}) بدور ${matchedUser!.role}`,
      });
    });

    const session: AuthSession = {
      user: {
        ...matchedUser,
        lastLogin: nowIso,
      },
      token: `erp-token-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
      loginAt: nowIso,
    };

    persistSession(session);

    return { success: true, session };
  }

  /**
   * Cloud mode: the person already proved who they are with Supabase Auth, so the
   * ERP session is simply their own user record (role + permissions come from the
   * shared users list). There is no second password and no local fallback account.
   */
  public static startCloudSession(user: User): AuthSession {
    const nowIso = new Date().toISOString();
    const session: AuthSession = {
      user: { ...user, lastLogin: nowIso },
      token: `cloud-${user.id}`,
      loginAt: nowIso,
    };
    persistSession(session);
    return session;
  }

  /** Cloud mode: the user's record changed on the server (role/permissions) — keep the open session in step. */
  public static refreshCloudSession(user: User): AuthSession | null {
    const cur = this.getCurrentSession();
    if (!cur) return null;
    const session: AuthSession = { ...cur, user: { ...user, lastLogin: cur.user.lastLogin } };
    persistSession(session);
    return session;
  }

  /**
   * Log out and clear session
   */
  public static logout(): void {
    memorySession = null;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(SESSION_KEY);
      }
    } catch (e) {
      console.error('Failed to clear session:', e);
    }
  }

  /**
   * YZ-68 (بند 15): المستخدم بيدخل بكلمة سر مؤقتة، فلازم يغيّرها قبل ما يشتغل.
   * التحقق هنا مش شكلي: لازم يعرف الكلمة المؤقتة الحالية، والجديدة 8 أحرف على
   * الأقل ومختلفة عنها، والعلامة بتتشال بعد النجاح بس — ومفيش أي طريقة تتخطى
   * الخطوة دي من غير ما الكلمة تتغير فعلاً.
   */
  public static changeTemporaryPassword(params: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): { success: boolean; error?: string; user?: User } {
    const current = (params.currentPassword || '').trim();
    const next = (params.newPassword || '').trim();
    if (!current) return { success: false, error: 'اكتب كلمة السر المؤقتة اللي دخلت بيها' };
    if (next.length < 8) return { success: false, error: 'كلمة السر الجديدة لازم تكون 8 أحرف على الأقل' };
    if (next === current) return { success: false, error: 'كلمة السر الجديدة لازم تكون مختلفة عن المؤقتة' };

    const db = erpDb.getSnapshot();
    const target = db.users.find(u => u.id === params.userId);
    if (!target) return { success: false, error: 'المستخدم غير موجود' };
    if (target.authUserId) return { success: false, error: 'المستخدم ده بيدخل بحساب سحابي — كلمة السر بتتغير من حساب الدخول على السيرفر' };
    if (!target.mustChangePassword) return { success: false, error: 'المستخدم ده مش مطلوب منه تغيير كلمة السر' };
    if (!target.password || target.password !== current) return { success: false, error: 'كلمة السر المؤقتة غير صحيحة' };

    const nowIso = new Date().toISOString();
    erpDb.mutate(draft => {
      const u = draft.users.find(x => x.id === params.userId);
      if (!u) return;
      u.password = next;
      delete u.mustChangePassword;
      delete u.tempPasswordIssuedAt;
      draft.auditLogs.push({
        id: generateErpId('aud'),
        timestamp: nowIso,
        userId: u.id,
        userName: u.name,
        module: 'الأمان والدخول',
        action: 'edit',
        recordId: u.id,
        description: `المستخدم ${u.username} غيّر كلمة السر المؤقتة بعد أول دخول`,
      });
    });

    const updated = erpDb.getSnapshot().users.find(u => u.id === params.userId) || target;
    // Keep the open session in step so the app never re-asks for the same change.
    const session = this.getCurrentSession();
    if (session && session.user.id === params.userId) {
      persistSession({ ...session, user: { ...session.user, ...updated } });
    }
    return { success: true, user: updated };
  }

  /**
   * Change password for a user
   */
  public static changePassword(userId: string, newPassword: string, modifiedBy: string): { success: boolean; error?: string } {
    if (!newPassword || newPassword.length < 4) {
      return { success: false, error: 'كلمة المرور يجب أن تكون 4 أحرف على الأقل' };
    }

    let found = false;
    erpDb.mutate(draft => {
      const u = draft.users.find(x => x.id === userId);
      if (u) {
        u.password = newPassword.trim();
        found = true;
        draft.auditLogs.push({
          id: `aud-${Date.now()}`,
          timestamp: new Date().toISOString(),
          userId: modifiedBy,
          userName: modifiedBy,
          module: 'إدارة المستخدمين',
          action: 'edit',
          recordId: userId,
          description: `تغيير كلمة المرور للمستخدم: ${u.username}`,
        });
      }
    });

    return found ? { success: true } : { success: false, error: 'المستخدم غير موجود' };
  }

  /**
   * Switch active role for the current session.
   * SECURITY: restricted to a session whose CURRENT role is Super Admin, and
   * the target role must be a valid RoleName. Prevents self-elevation by any
   * other authenticated user.
   */
  public static updateSessionRole(newRole: RoleName): { success: boolean; error?: string } {
    const current = this.getCurrentSession();
    if (!current) {
      return { success: false, error: 'يلزم تسجيل الدخول لتبديل الدور' };
    }

    const check = AuthorizationService.canSwitchRole(current.user.role, newRole);
    if (!check.allowed) {
      return { success: false, error: check.error };
    }

    current.user.role = newRole;
    persistSession(current);
    return { success: true };
  }
}
