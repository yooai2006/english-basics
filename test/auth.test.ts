import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FetchImplementation, JWK } from 'jose';
import type { ContentData } from '../shared/types.ts';
import { createApp } from '../worker/app.ts';
import { createAccessAuthenticator, isValidPolicyAud, isValidTeamDomain } from '../worker/auth.ts';
import type { D1Database, WorkerEnv } from '../worker/d1.ts';
import prodWorker from '../worker/index.ts';

const TEAM_DOMAIN = 'https://example-team.cloudflareaccess.com';
const POLICY_AUD = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const EXAMPLE_SUB = '12345678-1234-4123-8123-1234567890AB';
const FIXED_NOW_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

const EMPTY_CONTENT: ContentData = { lessons: [] };

function makeCountingDb(): { db: D1Database; getCalls: () => number } {
  let calls = 0;
  const db: D1Database = {
    prepare() {
      calls++;
      throw new Error('DB should not be called');
    },
    async batch() {
      calls++;
      throw new Error('DB should not be called');
    },
    async exec() {
      calls++;
      throw new Error('DB should not be called');
    },
  };
  return { db, getCalls: () => calls };
}

async function createRsaKey(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return { publicKey, privateKey, publicJwk };
}

function makeJwksFetch(getResponse: (url: string) => Promise<Response> | Response): {
  fetchImpl: FetchImplementation;
  getCount: () => number;
  getUrls: () => string[];
} {
  let count = 0;
  const urls: string[] = [];
  const fetchImpl: FetchImplementation = async (url) => {
    count++;
    urls.push(url);
    return getResponse(url);
  };
  return { fetchImpl, getCount: () => count, getUrls: () => urls };
}

async function signAccessToken(
  privateKey: CryptoKey,
  options?: {
    kid?: string;
    iss?: string | null;
    aud?: string | string[] | null;
    sub?: string | null;
    type?: string | null;
    exp?: number | null;
    nbf?: number | null;
    iat?: number | null;
    extraHeader?: Record<string, unknown>;
    extraPayload?: Record<string, unknown>;
  },
): Promise<string> {
  const payload: Record<string, unknown> = {
    ...(options?.extraPayload ?? {}),
  };
  if (options?.iss !== null) payload.iss = options?.iss ?? TEAM_DOMAIN;
  if (options?.aud !== null) payload.aud = options?.aud ?? [POLICY_AUD];
  if (options?.sub !== null) payload.sub = options?.sub ?? EXAMPLE_SUB;
  if (options?.type !== null) payload.type = options?.type ?? 'app';
  if (options?.exp !== null) payload.exp = options?.exp ?? FIXED_NOW_SEC + 300;
  if (options?.nbf !== null) payload.nbf = options?.nbf ?? FIXED_NOW_SEC - 10;
  if (options?.iat !== null) payload.iat = options?.iat ?? FIXED_NOW_SEC - 10;

  return new SignJWT(payload)
    .setProtectedHeader({
      alg: 'RS256',
      ...(options?.kid !== undefined ? { kid: options.kid } : { kid: 'key-1' }),
      ...(options?.extraHeader ?? {}),
    })
    .sign(privateKey);
}

test('TEAM_DOMAIN과 POLICY_AUD 형식 검사는 잘못된 설정일 때 네트워크 없이 401을 반환한다', async () => {
  const invalidDomains = [
    undefined,
    '',
    'http://example-team.cloudflareaccess.com',
    'https://evil.example',
    'https://example-team.cloudflareaccess.com.evil.example',
    'https://notcloudflareaccess.com',
    'https://example-team.cloudflareaccess.com/',
    'https://example-team.cloudflareaccess.com/cdn-cgi/access/certs',
    'https://example-team.cloudflareaccess.com:443',
    'https://user:pass@example-team.cloudflareaccess.com',
    'https://a.b.cloudflareaccess.com',
  ];
  for (const domain of invalidDomains) {
    assert.equal(isValidTeamDomain(domain), false, `Expected invalid domain: ${String(domain)}`);
  }
  assert.equal(isValidTeamDomain(TEAM_DOMAIN), true);

  const invalidAuds = [
    undefined,
    '',
    '0'.repeat(63),
    '0'.repeat(65),
    'A'.repeat(64),
    'g'.repeat(64),
  ];
  for (const aud of invalidAuds) {
    assert.equal(isValidPolicyAud(aud), false, `Expected invalid AUD: ${String(aud)}`);
  }
  assert.equal(isValidPolicyAud(POLICY_AUD), true);

  const jwksFetch = makeJwksFetch(() => {
    throw new Error('Must not fetch JWKS when config is invalid');
  });
  const auth = createAccessAuthenticator({ fetchImpl: jwksFetch.fetchImpl, now: () => FIXED_NOW_MS });
  const { db } = makeCountingDb();

  for (const env of [
    { DB: db },
    { DB: db, TEAM_DOMAIN: 'http://example-team.cloudflareaccess.com', POLICY_AUD },
    { DB: db, TEAM_DOMAIN: `${TEAM_DOMAIN}/extra`, POLICY_AUD },
    { DB: db, TEAM_DOMAIN, POLICY_AUD: 'INVALID' },
  ]) {
    const res = await auth(
      new Request('https://app.example/api/state', {
        headers: { 'Cf-Access-Jwt-Assertion': 'a.b.c' },
      }),
      env,
    );
    assert.deepEqual(res, { ok: false, status: 401 });
  }
  assert.equal(jwksFetch.getCount(), 0);
});

test('Access JWT 검증: 정상 토큰(단일·복수 AUD), 5초 시계 오차 경계, 위변조·알고리즘·클레임·서비스 토큰·크기·jku/jwk 거부', async () => {
  const key1 = await createRsaKey('key-1');
  const otherKey = await createRsaKey('key-1');
  const jwksFetch = makeJwksFetch(
    () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const auth = createAccessAuthenticator({
    fetchImpl: jwksFetch.fetchImpl,
    now: () => FIXED_NOW_MS,
  });
  const { db } = makeCountingDb();
  const env: WorkerEnv = { DB: db, TEAM_DOMAIN, POLICY_AUD };

  async function verifyToken(token: string | null, extraHeaders?: Record<string, string>) {
    const headers = new Headers(extraHeaders);
    if (token !== null) headers.set('Cf-Access-Jwt-Assertion', token);
    return auth(new Request('https://app.example/api/state', { headers }), env);
  }

  // 1. Valid token (array AUD & single string AUD) -> returns lowercased sub UUID!
  const validMultiAud = await signAccessToken(key1.privateKey, {
    aud: ['other-aud', POLICY_AUD],
    extraPayload: { email: 'ignored@example.test' },
  });
  assert.deepEqual(await verifyToken(validMultiAud), {
    ok: true,
    userId: EXAMPLE_SUB.toLowerCase(),
  });
  assert.deepEqual(jwksFetch.getUrls(), [`${TEAM_DOMAIN}/cdn-cgi/access/certs`]);

  const validSingleAud = await signAccessToken(key1.privateKey, { aud: POLICY_AUD });
  assert.deepEqual(await verifyToken(validSingleAud), {
    ok: true,
    userId: EXAMPLE_SUB.toLowerCase(),
  });
  // Cache reused!
  assert.equal(jwksFetch.getCount(), 1);

  // 2. Missing header, cookie-only, email-header-only -> 401
  assert.deepEqual(await verifyToken(null), { ok: false, status: 401 });
  assert.deepEqual(
    await verifyToken(null, {
      Cookie: `CF_Authorization=${validSingleAud}`,
      'Cf-Access-Authenticated-User-Email': 'user@example.test',
    }),
    { ok: false, status: 401 },
  );

  // 3. Tampered payload & tampered signature -> 401
  const parts = validSingleAud.split('.');
  const tamperedPayload = `${parts[0]}.${parts[1].slice(0, -2)}AA.${parts[2]}`;
  const tamperedSig = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
  assert.deepEqual(await verifyToken(tamperedPayload), { ok: false, status: 401 });
  assert.deepEqual(await verifyToken(tamperedSig), { ok: false, status: 401 });

  // 4. Signed with different key -> 401
  const wrongKeyToken = await signAccessToken(otherKey.privateKey);
  assert.deepEqual(await verifyToken(wrongKeyToken), { ok: false, status: 401 });

  // 5. alg: none and HS256 -> 401
  const algNone =
    Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') +
    '.' +
    Buffer.from(
      JSON.stringify({
        iss: TEAM_DOMAIN,
        aud: [POLICY_AUD],
        sub: EXAMPLE_SUB,
        type: 'app',
        exp: FIXED_NOW_SEC + 60,
        nbf: FIXED_NOW_SEC,
        iat: FIXED_NOW_SEC,
      }),
    ).toString('base64url') +
    '.';
  assert.deepEqual(await verifyToken(algNone), { ok: false, status: 401 });

  const hs256Token = await new SignJWT({
    iss: TEAM_DOMAIN,
    aud: [POLICY_AUD],
    sub: EXAMPLE_SUB,
    type: 'app',
    exp: FIXED_NOW_SEC + 60,
    nbf: FIXED_NOW_SEC,
    iat: FIXED_NOW_SEC,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode('test-secret-key-for-unit-test-only'));
  assert.deepEqual(await verifyToken(hs256Token), { ok: false, status: 401 });

  // 6. Wrong iss / wrong aud -> 401
  assert.deepEqual(
    await verifyToken(await signAccessToken(key1.privateKey, { iss: 'https://other.cloudflareaccess.com' })),
    { ok: false, status: 401 },
  );
  assert.deepEqual(
    await verifyToken(await signAccessToken(key1.privateKey, { aud: ['f'.repeat(64)] })),
    { ok: false, status: 401 },
  );

  // 7. 5-second clock tolerance boundaries (exp, nbf, iat)
  // exp = now - 4 -> valid; exp = now - 5 -> expired (401)
  assert.equal((await verifyToken(await signAccessToken(key1.privateKey, { exp: FIXED_NOW_SEC - 4 }))).ok, true);
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { exp: FIXED_NOW_SEC - 5 })), {
    ok: false,
    status: 401,
  });
  // nbf = now + 5 -> valid; nbf = now + 6 -> rejected (401)
  assert.equal((await verifyToken(await signAccessToken(key1.privateKey, { nbf: FIXED_NOW_SEC + 5 }))).ok, true);
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { nbf: FIXED_NOW_SEC + 6 })), {
    ok: false,
    status: 401,
  });
  // iat = now + 5 -> valid; iat = now + 6 -> rejected (401)
  assert.equal((await verifyToken(await signAccessToken(key1.privateKey, { iat: FIXED_NOW_SEC + 5 }))).ok, true);
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { iat: FIXED_NOW_SEC + 6 })), {
    ok: false,
    status: 401,
  });

  // 8. Missing required claims (exp, nbf, iat, sub) -> 401
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { exp: null })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { nbf: null })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { iat: null })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { sub: null })), {
    ok: false,
    status: 401,
  });

  // 9. Wrong type ('org' or missing), empty sub, non-UUID sub, service token -> 401
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { type: 'org' })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { type: null })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { sub: '' })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(await verifyToken(await signAccessToken(key1.privateKey, { sub: 'not-a-uuid' })), {
    ok: false,
    status: 401,
  });
  assert.deepEqual(
    await verifyToken(
      await signAccessToken(key1.privateKey, {
        sub: '',
        extraPayload: { common_name: 'service-token-client-id' },
      }),
    ),
    { ok: false, status: 401 },
  );

  // 10. Token > 16KB -> 401 without calling JWKS!
  const fetchCountBeforeBig = jwksFetch.getCount();
  assert.deepEqual(await verifyToken('a'.repeat(16 * 1024 + 1)), { ok: false, status: 401 });
  assert.equal(jwksFetch.getCount(), fetchCountBeforeBig);

  // 11. Token jku and embedded jwk headers are ignored -> 401 and trap URL never fetched!
  const rogueKey = await createRsaKey('rogue-kid');
  const tokenWithJkuAndJwk = await signAccessToken(rogueKey.privateKey, {
    kid: 'rogue-kid',
    extraHeader: {
      jku: 'https://attacker.example/jwks.json',
      jwk: rogueKey.publicJwk,
    },
  });
  assert.deepEqual(await verifyToken(tokenWithJkuAndJwk), { ok: false, status: 401 });
  assert(jwksFetch.getUrls().every((url) => url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`));
});

test('JWKS 키 교체, 캐시 재사용, 알 수 없는 kid(401), 키 서버 장애·시간 초과·잘못된 응답(503) 및 DB 0회 호출', async () => {
  const key1 = await createRsaKey('key-1');
  const key2 = await createRsaKey('key-2');
  let activeKeys: JWK[] = [key1.publicJwk];

  const jwksFetch = makeJwksFetch(
    () =>
      new Response(JSON.stringify({ keys: activeKeys }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const auth = createAccessAuthenticator({
    fetchImpl: jwksFetch.fetchImpl,
    now: () => FIXED_NOW_MS,
    cooldownDuration: 0,
  });
  const { db, getCalls } = makeCountingDb();
  const env: WorkerEnv = { DB: db, TEAM_DOMAIN, POLICY_AUD };

  // First verify with key-1 -> fetches once
  const t1 = await signAccessToken(key1.privateKey, { kid: 'key-1' });
  assert.equal(
    (await auth(new Request('https://app.example/api/state', { headers: { 'Cf-Access-Jwt-Assertion': t1 } }), env)).ok,
    true,
  );
  assert.equal(jwksFetch.getCount(), 1);

  // Rotate to key-2 -> refetch triggered automatically on new kid!
  activeKeys = [key1.publicJwk, key2.publicJwk];
  const t2 = await signAccessToken(key2.privateKey, { kid: 'key-2' });
  assert.equal(
    (await auth(new Request('https://app.example/api/state', { headers: { 'Cf-Access-Jwt-Assertion': t2 } }), env)).ok,
    true,
  );
  assert.equal(jwksFetch.getCount(), 2);

  // Unknown kid -> 401!
  const tUnknown = await signAccessToken(key2.privateKey, { kid: 'unknown-kid' });
  assert.deepEqual(
    await auth(
      new Request('https://app.example/api/state', { headers: { 'Cf-Access-Jwt-Assertion': tUnknown } }),
      env,
    ),
    { ok: false, status: 401 },
  );

  // 503 scenarios: HTTP 500, timeout, network error, invalid JSON, malformed JWKS
  const failureFetchers: FetchImplementation[] = [
    async () => new Response('error', { status: 500 }),
    async () => {
      const err = new Error('Timed out');
      err.name = 'TimeoutError';
      throw err;
    },
    async () => {
      throw new TypeError('fetch failed');
    },
    async () => new Response('not-json', { status: 200 }),
    async () => new Response(JSON.stringify({ keys: 'not-an-array' }), { status: 200 }),
  ];

  for (const failingFetch of failureFetchers) {
    const failingAuth = createAccessAuthenticator({
      fetchImpl: failingFetch,
      now: () => FIXED_NOW_MS,
    });
    const app = createApp({
      authenticate: failingAuth,
      allowedOrigins: ['https://app.example'],
      content: EMPTY_CONTENT,
    });
    const res = await app.fetch(
      new Request('https://app.example/api/state', {
        headers: { 'Cf-Access-Jwt-Assertion': t1 },
      }),
      env,
    );
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }

  // Also verify 401 through createApp makes 0 DB calls and prodWorker rejects localhost without env.
  const prodRes = await prodWorker.fetch(
    new Request('http://localhost:8787/api/state', {
      headers: {
        'X-User-Id': 'dev-user',
        'Cf-Access-Authenticated-User-Email': 'admin@example.test',
      },
    }),
    { DB: db },
  );
  assert.equal(prodRes.status, 401);
  assert.equal(getCalls(), 0);
});
