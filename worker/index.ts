import { createApp } from './app.ts';
import { createAccessAuthenticator } from './auth.ts';
import { defaultContent } from './content.ts';

const PROD_LOGOUT_URL = '/cdn-cgi/access/logout';

const app = createApp({
  authenticate: createAccessAuthenticator(),
  allowedOrigins: (request) => [new URL(request.url).origin],
  content: defaultContent,
  logoutUrl: PROD_LOGOUT_URL,
});

export default app;
