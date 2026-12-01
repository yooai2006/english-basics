import { createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';
import type { FetchImplementation, RemoteJWKSet } from 'jose';
import type { WorkerEnv } from './d1.ts';

const MAX_JWT_BYTES = 16 * 1024;
const CLOCK_TOLERANCE_SECONDS = 5;
const TEAM_DOMAIN_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const POLICY_AUD_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AccessAuthResult =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 503 };

export type AccessAuthOptions = {
  now?: () => number;
  fetchImpl?: FetchImplementation;
  cooldownDuration?: number;
  cacheMaxAge?: number;
  timeoutDuration?: number;
};

export function isValidTeamDomain(value: unknown): value is string {
  if (typeof value !== 'string' || !TEAM_DOMAIN_PATTERN.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      parsed.origin === value &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

export function isValidPolicyAud(value: unknown): value is string {
  return typeof value === 'string' && POLICY_AUD_PATTERN.test(value);
}

function classifyJoseError(error: unknown): 401 | 503 {
  if (error instanceof errors.JOSEError) {
    switch (error.code) {
      // Token / signature / claims / algorithm / unknown kid -> 401
      case 'ERR_JOSE_ALG_NOT_ALLOWED':
      case 'ERR_JOSE_NOT_SUPPORTED':
      case 'ERR_JWS_INVALID':
      case 'ERR_JWT_INVALID':
      case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
      case 'ERR_JWT_EXPIRED':
      case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      case 'ERR_JWKS_NO_MATCHING_KEY':
      case 'ERR_JWKS_MULTIPLE_MATCHING_KEYS':
      case 'ERR_JWE_INVALID':
      case 'ERR_JWE_DECRYPTION_FAILED':
        return 401;
      // Remote JWKS timeout / invalid JWKS payload / non-200 or invalid JSON from certs endpoint -> 503
      case 'ERR_JWKS_TIMEOUT':
      case 'ERR_JWKS_INVALID':
      case 'ERR_JWK_INVALID':
      case 'ERR_JOSE_GENERIC':
      default:
        return 503;
    }
  }
  // Network errors or unexpected verification infrastructure failures -> 503 (never treated as authenticated)
  return 503;
}

export function createAccessAuthenticator(options?: AccessAuthOptions) {
  const getNow = options?.now ?? (() => Date.now());
  const jwksByDomain = new Map<string, RemoteJWKSet>();

  function getJwks(teamDomain: string): RemoteJWKSet {
    let jwks = jwksByDomain.get(teamDomain);
    if (!jwks) {
      const certsUrl = new URL('/cdn-cgi/access/certs', teamDomain);
      jwks = createRemoteJWKSet(certsUrl, {
        ...(options?.fetchImpl ? { [customFetch]: options.fetchImpl } : {}),
        ...(options?.cooldownDuration !== undefined
          ? { cooldownDuration: options.cooldownDuration }
          : {}),
        ...(options?.cacheMaxAge !== undefined ? { cacheMaxAge: options.cacheMaxAge } : {}),
        ...(options?.timeoutDuration !== undefined
          ? { timeoutDuration: options.timeoutDuration }
          : {}),
      });
      jwksByDomain.set(teamDomain, jwks);
    }
    return jwks;
  }

  return async function authenticateAccess(
    request: Request,
    env: WorkerEnv,
  ): Promise<AccessAuthResult> {
    // 1. Validate server configuration BEFORE any network call.
    if (!isValidTeamDomain(env.TEAM_DOMAIN) || !isValidPolicyAud(env.POLICY_AUD)) {
      return { ok: false, status: 401 };
    }

    // 2. Read token ONLY from Cf-Access-Jwt-Assertion header and enforce 16KB cap.
    const token = request.headers.get('Cf-Access-Jwt-Assertion');
    if (!token || new TextEncoder().encode(token).byteLength > MAX_JWT_BYTES) {
      return { ok: false, status: 401 };
    }

    // 3. Verify JWT using jose with strict RS256, iss, aud, exp, nbf, iat, sub and 5s clock tolerance.
    const nowMs = getNow();
    const jwks = getJwks(env.TEAM_DOMAIN);
    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'],
        issuer: env.TEAM_DOMAIN,
        audience: env.POLICY_AUD,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        currentDate: new Date(nowMs),
        requiredClaims: ['exp', 'nbf', 'iat', 'sub'],
      });

      // 4. Reject future iat (beyond 5s tolerance), non-app tokens, service tokens, and non-UUID sub.
      const nowSec = Math.floor(nowMs / 1000);
      if (
        typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp) ||
        typeof payload.nbf !== 'number' ||
        !Number.isFinite(payload.nbf) ||
        typeof payload.iat !== 'number' ||
        !Number.isFinite(payload.iat) ||
        payload.iat > nowSec + CLOCK_TOLERANCE_SECONDS
      ) {
        return { ok: false, status: 401 };
      }

      if (payload.type !== 'app') {
        return { ok: false, status: 401 };
      }

      if (typeof payload.sub !== 'string' || !UUID_PATTERN.test(payload.sub)) {
        return { ok: false, status: 401 };
      }

      return { ok: true, userId: payload.sub.toLowerCase() };
    } catch (error) {
      return { ok: false, status: classifyJoseError(error) };
    }
  };
}
