import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {readFileSync} from 'fs';
import {defineConfig} from 'vite';

// The app's version has ONE source of truth: package.json. It is injected at
// build time so the sidebar shows the same number the desktop installer and
// the release carry — a hand-typed version drifted (it still said v1.0 after
// package.json moved to 1.1.0).
const APP_VERSION = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')).version as string;

export default defineConfig(({ mode }) => {
  // The web build (Cloudflare Worker) is served from the domain root, so it
  // needs absolute asset paths ('/'). The desktop (Electron) build loads
  // dist/index.html via file://, where absolute paths resolve to disk root
  // and fail — it needs relative paths ('./'). Triggered by "--mode desktop"
  // (see package.json's "build:desktop" and .env.desktop).
  const isDesktop = mode === 'desktop';
  return {
    base: isDesktop ? './' : '/',
    define: {
      __APP_VERSION__: JSON.stringify(APP_VERSION),
      // `--mode demo` builds the public demo bundle. It swaps in the neutral
      // catalog and drops the factory's own product/material names, so nobody
      // who opens dev tools on the shared demo link can read them.
      __DEMO_BUILD__: JSON.stringify(mode === 'demo'),
    },
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        // Two pages: the app itself, and the /demo landing page that carries
        // the SEO head (title, description, OG card, structured data) the demo
        // link is shared with.
        input: {
          main: path.resolve(__dirname, 'index.html'),
          demo: path.resolve(__dirname, 'demo.html'),
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
