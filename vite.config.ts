import { access, cp, readFile, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const DEV_CHUNK_PATH_PATTERN = /^\/content\/([A-Za-z0-9_/-]+\.json)$/;

function includeExportedContentPlugin(): Plugin {
  let rootDir = process.cwd();
  let outDir = 'build';

  return {
    name: 'include-exported-content',
    configResolved(config) {
      rootDir = resolve(config.root);
      outDir = config.build.outDir;
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        const rawPath = (req.url ?? '').split('?', 1)[0];
        const match = DEV_CHUNK_PATH_PATTERN.exec(rawPath);
        if (!match) {
          next();
          return;
        }
        const relPath = match[1];
        if (relPath.includes('..') || relPath.startsWith('/')) {
          res.statusCode = 400;
          res.end();
          return;
        }
        const sourceDir = resolve(rootDir, 'dist', 'content-chunks');
        const targetFile = resolve(sourceDir, relPath);
        if (!targetFile.startsWith(sourceDir + sep)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        try {
          const data = await readFile(targetFile);
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.end(req.method === 'HEAD' ? undefined : data);
        } catch {
          res.statusCode = 404;
          res.end();
        }
      });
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
