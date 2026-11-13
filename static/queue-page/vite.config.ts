import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// Custom UI is served from a relative path inside Atlassian's iframe: base must be './'.
export default defineConfig({ plugins: [react()], base: './', build: { outDir: 'build' } });
