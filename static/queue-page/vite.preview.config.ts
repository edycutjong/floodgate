import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

// Local preview build, served by scripts/preview.ts: the same queue page with @forge/bridge swapped for a fetch shim.
// The Forge resource is built by vite.config.ts into build/; this writes preview-build/ (gitignored).
export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: { alias: { '@forge/bridge': fileURLToPath(new URL('./preview/bridge.ts', import.meta.url)) } },
  build: { outDir: 'preview-build', emptyOutDir: true },
});
