import { createApp } from './app.ts';
import { defaultContent } from './content.ts';

// TODO(security): Connect Cloudflare Access authentication in Stage 3; fail closed with 401 until then.
const app = createApp({
  authenticate: () => null,
  allowedOrigins: (request) => [new URL(request.url).origin],
  content: defaultContent,
});

export default app;
