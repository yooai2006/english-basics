import { createApp } from './app.ts';
import { defaultContent } from './content.ts';
import type { WorkerEnv } from './d1.ts';

const DEV_USER_ID = 'dev-user';
const DEV_ALLOWED_ORIGINS = ['http://127.0.0.1:5173', 'http://localhost:5173'] as const;

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function isLocalRequest(request: Request): boolean {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (!isLocalHostname(url.hostname)) return false;
  const hostHeader = request.headers.get('Host');
  if (hostHeader !== null) {
    const hostWithoutPort = hostHeader.replace(/:\d+$/, '').toLowerCase();
    if (!isLocalHostname(hostWithoutPort)) return false;
  }
  return true;
}

const app = createApp({
  authenticate: () => DEV_USER_ID,
  allowedOrigins: DEV_ALLOWED_ORIGINS,
  content: defaultContent,
  logoutUrl: null,
});

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    if (!isLocalRequest(request)) {
      return new Response(
        JSON.stringify({ error: 'forbidden', message: '로컬 개발 주소에서만 요청할 수 있어요.' }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
          },
        },
      );
    }
    return app.fetch(request, env);
  },
};
