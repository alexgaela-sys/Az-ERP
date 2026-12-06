// Cloud mode identity: Supabase Auth proves WHO signed in (an email); the ERP's own
// shared users list says what that person may do. This file connects the two.
//
//   * a user record whose email (or authUserId) matches  -> that user
//   * no record, and the sign-in is a database admin      -> the owner is bootstrapped
//     as Super Admin (this is how the very first admin gets an ERP user)
//   * no record, anybody else                             -> refused, nothing is created
//   * record exists but is switched off                   -> refused
//
// Pure functions apart from ensureOwnerUser, so they can be tested without a browser.

import { RoleName, User } from '../../types/erp';

export interface CloudSignIn {
  email: string;
  authUserId: string;
  /** erp_members.role === 'admin' as reported by the server (never taken from the browser). */
  isDbAdmin: boolean;
  /**
   * YZ-SEC (006): the member's real role as reported by the server
   * (erp_stats().role). It governs the app; the local users list only labels the
   * person, so editing IndexedDB can no longer open a single extra screen.
   */
  serverRole?: string | null;
}

/** Every role name the app knows, in one place. */
export const APP_ROLES: RoleName[] = [
  'Super Admin', 'General Manager', 'Chief Accountant', 'Accountant',
  'Cost Accountant', 'Warehouse Manager', 'Warehouse Employee', 'Sales Manager',
  'Sales Representative', 'Purchasing Manager', 'Production Manager',
  'Treasury Accountant', 'Viewer',
];

/** Server role string → app RoleName ('admin' is the owner role). */
export function toAppRole(serverRole: string | null | undefined): RoleName | null {
  const r = (serverRole || '').trim();
  if (!r) return null;
  if (r === 'admin') return 'Super Admin';
  return (APP_ROLES as string[]).includes(r) ? (r as RoleName) : null;
}

export type IdentityResult =
  | { ok: true; user: User; needsLink: boolean }
  | { ok: false; reason: 'no_user' | 'disabled' | 'bootstrap'; messageAr: string };

const norm = (s: string | undefined) => (s || '').trim().toLowerCase();

export function findErpUser(users: User[], who: { email: string; authUserId: string }): User | undefined {
  const byId = who.authUserId ? users.find(u => u.authUserId === who.authUserId) : undefined;
  if (byId) return byId;
  const email = norm(who.email);
  return email ? users.find(u => norm(u.email) === email) : undefined;
}

export function resolveCloudIdentity(users: User[], who: CloudSignIn): IdentityResult {
  const found = findErpUser(users, who);
  if (found) {
    if (!found.active) {
      return { ok: false, reason: 'disabled', messageAr: 'هذا الحساب معطّل حاليًا، يرجى مراجعة المسؤول.' };
    }
    // YZ-SEC (006): the server's role wins over the one stored in the users list.
    const serverRole = toAppRole(who.serverRole);
    const user = serverRole && serverRole !== found.role ? { ...found, role: serverRole } : found;
    return { ok: true, user, needsLink: !!who.authUserId && found.authUserId !== who.authUserId };
  }
  if (who.isDbAdmin) {
    return { ok: false, reason: 'bootstrap', messageAr: '' };
  }
  return {
    ok: false,
    reason: 'no_user',
    messageAr: 'حسابك غير مرتبط بمستخدم داخل النظام. اطلب من المدير إضافتك من شاشة المستخدمين.',
  };
}

/** First sign-in of the database admin with no ERP user yet: the owner becomes Super Admin. */
export function buildOwnerUser(who: { email: string; authUserId: string }, id: string): User {
  const email = norm(who.email);
  return {
    id,
    username: email.split('@')[0] || 'owner',
    name: email.split('@')[0] || 'المدير',
    email,
    role: 'Super Admin',
    active: true,
    authUserId: who.authUserId || undefined,
    createdAt: new Date().toISOString(),
  };
}
