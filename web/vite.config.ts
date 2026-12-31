import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Fills the list of files the service worker keeps for offline use. */
const offlineShell = (): Plugin => ({
  name: 'offline-shell',
  apply: 'build',
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      const files = Object.keys(bundle).filter((name) => !name.endsWith('.map')).map((name) => `/${name === 'index.html' ? '' : name}`);
      const list = [...new Set(['/', ...files, '/manifest.webmanifest', '/icon-192.png', '/icon.svg'])].sort();
      const html = bundle['index.html'];
      const version = createHash('sha256').update(list.join()).update(html && 'source' in html ? html.source : '').digest('hex').slice(0, 12);
      const source = readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8').replace('__VERSION__', version).replace("'__FILES__'", JSON.stringify(list));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  },
});

export default defineConfig({
  define: { __VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version) },
  plugins: [react(), offlineShell()],
  build: { outDir: '../dist', emptyOutDir: true, assetsInlineLimit: 0, target: ['es2022', 'safari16.4'], modulePreload: { polyfill: false } },
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:3000' } } },
});
