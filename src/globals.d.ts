/**
 * Build-time constants injected by vite.config.ts (`define`).
 *
 * __APP_VERSION__ — the version from package.json. Never hardcode a version
 * string in a component: read this so the UI, the desktop installer and the
 * release always carry the same number.
 */
declare const __APP_VERSION__: string;

declare const __DEMO_BUILD__: boolean;
