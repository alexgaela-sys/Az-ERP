import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {CloudGate} from './components/cloud/CloudGate.tsx';
import {LicenseGate} from './components/license/LicenseGate.tsx';
import {CLOUD_STORAGE_MODE} from './services/db.ts';
import {DEMO_MODE} from './services/demoMode.ts';
import {DemoGate} from './components/demo/DemoGate.tsx';
import {startAutoBackup} from './services/autoBackup.ts';
import './index.css';

// Default build: the ERP exactly as before (data in this browser).
// Cloud build (VITE_ERP_STORAGE=supabase): the same ERP, started behind the
// cloud gate (sign-in, load shared data, first-time import).
//
// LicenseGate wraps BOTH builds, outside everything else: it checks the
// software's own activation (separate from Supabase sign-in and from which
// ERP user is logged in) before any of the rest of the app runs.
//
// Deploy safety: a tab left open on an older build asks for a lazy chunk whose
// hashed name the new deployment no longer serves, the worker answers with
// index.html, and the import fails with "Failed to fetch dynamically imported
// module". The screen then goes blank because the module never arrives. Vite
// raises `vite:preloadError` for exactly that case, so reload ONCE onto the new
// build with a short message instead of the white screen. The timestamp guard
// stops a reload loop when the deployment itself is broken.
const STALE_BUILD_FLAG = 'yz_erp_stale_build_reload';
function recoverFromStaleBuild() {
  const now = Date.now();
  const last = Number(sessionStorage.getItem(STALE_BUILD_FLAG) || 0);
  if (now - last < 15000) return; // reloaded a moment ago and still failing
  sessionStorage.setItem(STALE_BUILD_FLAG, String(now));
  if (!document.getElementById('yz-stale-build-note')) {
    const note = document.createElement('div');
    note.id = 'yz-stale-build-note';
    note.textContent = 'تم نشر نسخة جديدة من النظام — جاري إعادة التحميل…';
    note.style.cssText =
      'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;' +
      'background:#ffffff;color:#111827;font-size:18px;z-index:99999;direction:rtl;text-align:center;padding:24px';
    document.body.appendChild(note);
  }
  setTimeout(() => window.location.reload(), 900);
}
window.addEventListener('vite:preloadError', (event: Event) => {
  event.preventDefault();
  recoverFromStaleBuild();
});
window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  const message = String((event.reason && (event.reason.message || event.reason)) || '');
  // Only the module-loading failure, never an ordinary failed API request.
  if (/dynamically imported module|Importing a module script failed/i.test(message)) {
    event.preventDefault();
    recoverFromStaleBuild();
  }
});

// Automatic local backups (desktop build only; no-ops everywhere else).
startAutoBackup();

// Demo link (/demo): no license gate and no cloud gate — the demo shell seeds
// its own company in the browser's storage and signs the visitor in itself.
// Nothing here talks to the license server or to Supabase.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {DEMO_MODE ? (
      <DemoGate>
        <App />
      </DemoGate>
    ) : (
      <LicenseGate>
        {CLOUD_STORAGE_MODE ? (
          <CloudGate>
            <App />
          </CloudGate>
        ) : (
          <App />
        )}
      </LicenseGate>
    )}
  </StrictMode>,
);
