import { access, cp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

function includeExportedContentPlugin(): Plugin {
  let rootDir = process.cwd();
  let outDir = 'build';

  return {
    name: 'include-exported-content',
    configResolved(config) {
      rootDir = resolve(config.root);
      outDir = config.build.outDir;
    },
    async closeBundle() {
      const sourceDir = resolve(rootDir, 'dist', 'content-chunks');
      const targetDir = resolve(rootDir, outDir, 'content');
      if (!sourceDir.startsWith(rootDir + sep) || !targetDir.startsWith(rootDir + sep)) {
        throw new Error('Invalid content chunk directory path');
      }
      try {
        await access(sourceDir);
      } catch {
        return;
      }
      await rm(targetDir, { recursive: true, force: true });
      await cp(sourceDir, targetDir, { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), includeExportedContentPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
  build: { outDir: 'build' },
});
