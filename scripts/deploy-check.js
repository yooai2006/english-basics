import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEAM_DOMAIN_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const POLICY_AUD_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidTeamDomain(value) {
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

export function isValidPolicyAud(value) {
  return typeof value === 'string' && POLICY_AUD_PATTERN.test(value);
}

function stripJsoncComments(source) {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError('닫히지 않은 블록 주석입니다.');
      }
      out += ' ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function stripTrailingCommas(source) {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j])) {
        j += 1;
      }
      if (source[j] === '}' || source[j] === ']') {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function parseJsonc(text) {
  if (typeof text !== 'string') {
    throw new TypeError('JSONC 입력은 문자열이어야 합니다.');
  }
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const withoutComments = stripJsoncComments(normalized);
  const withoutTrailingCommas = stripTrailingCommas(withoutComments);
  return JSON.parse(withoutTrailingCommas);
}

export function validateDeployConfig(config) {
  if (!isPlainObject(config)) {
    return {
      ok: false,
      errors: ['설정 파일 최상위 값은 JSON 객체여야 합니다.'],
    };
  }

  const errors = [];

  if (config.main !== 'worker/index.ts') {
    errors.push('main은 "worker/index.ts"여야 합니다.');
  }

  if (config.workers_dev !== true) {
    errors.push('workers_dev는 true여야 합니다.');
  }

  if (config.preview_urls !== false) {
    errors.push('preview_urls는 false여야 합니다.');
  }

  const assets = isPlainObject(config.assets) ? config.assets : null;
  if (!assets || assets.directory !== 'build') {
    errors.push('assets.directory는 "build"여야 합니다.');
  }
  if (
    !assets ||
    !Array.isArray(assets.run_worker_first) ||
    !assets.run_worker_first.includes('/api/*')
  ) {
    errors.push('assets.run_worker_first에 "/api/*"가 포함되어야 합니다.');
  }

  const dbEntry = Array.isArray(config.d1_databases)
    ? config.d1_databases.find((entry) => isPlainObject(entry) && entry.binding === 'DB')
    : undefined;
  if (!dbEntry) {
    errors.push('d1_databases에 binding이 "DB"인 D1 설정이 없습니다.');
  } else if (typeof dbEntry.database_id !== 'string' || dbEntry.database_id.trim() === '') {
    errors.push('d1_databases의 database_id가 비어 있습니다.');
  } else if (dbEntry.database_id === ZERO_UUID) {
    errors.push('d1_databases의 database_id가 0으로 된 자리표시자입니다. 실제 D1 database_id를 입력하세요.');
  } else if (!UUID_PATTERN.test(dbEntry.database_id)) {
    errors.push('d1_databases의 database_id가 올바른 UUID 형식이 아닙니다.');
  }

  const vars = isPlainObject(config.vars) ? config.vars : null;
  if (!vars || !isValidTeamDomain(vars.TEAM_DOMAIN)) {
    errors.push(
      'vars.TEAM_DOMAIN은 "https://<팀>.cloudflareaccess.com" 형식(경로·포트·끝 슬래시 없음)이어야 합니다.',
    );
  }
  if (!vars || !isValidPolicyAud(vars.POLICY_AUD)) {
    errors.push('vars.POLICY_AUD는 소문자 16진수 64자리여야 합니다.');
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export async function checkDeployConfigFile(
  filePath = resolve(process.cwd(), 'wrangler.local.jsonc'),
) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return {
        ok: false,
        errors: [
          'wrangler.local.jsonc 파일이 없습니다. wrangler.local.example.jsonc를 복사해 작성하세요.',
        ],
      };
    }
    return {
      ok: false,
      errors: ['wrangler.local.jsonc 파일을 읽을 수 없습니다.'],
    };
  }

  let config;
  try {
    config = parseJsonc(text);
  } catch {
    return {
      ok: false,
      errors: ['wrangler.local.jsonc의 JSONC 문법이 올바르지 않습니다.'],
    };
  }

  return validateDeployConfig(config);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = await checkDeployConfigFile();
  if (result.ok) {
    console.log('배포 설정 확인 완료');
  } else {
    for (const error of result.errors) {
      console.error(error);
    }
    process.exitCode = 1;
  }
}
