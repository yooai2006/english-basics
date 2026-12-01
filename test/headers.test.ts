import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function assertValidHeaders(content: string) {
  assert(content.includes('Content-Security-Policy:'));
  assert(
    content.includes(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ),
  );
  assert(content.includes('X-Content-Type-Options: nosniff'));
  assert(content.includes('Referrer-Policy: no-referrer'));
  assert(content.includes('X-Frame-Options: DENY'));
  assert(content.includes('Permissions-Policy:'));
  assert(content.includes('camera=()'));
  assert(content.includes('microphone=()'));
  assert(content.includes('geolocation=()'));
  assert(!/unsafe-/i.test(content), 'Headers must not contain unsafe-* directives');
}

test('보안 헤더 파일(public/_headers)이 필수 지시어를 포함하고 unsafe-*가 없다', async () => {
  const publicHeaders = await readFile(join(ROOT, 'public', '_headers'), 'utf8');
  assertValidHeaders(publicHeaders);

  const buildHeadersPath = join(ROOT, 'build', '_headers');
  let hasBuildHeaders = false;
  try {
    await access(buildHeadersPath);
    hasBuildHeaders = true;
  } catch {
    hasBuildHeaders = false;
  }
  if (hasBuildHeaders) {
    const buildHeaders = await readFile(buildHeadersPath, 'utf8');
    assert.equal(buildHeaders, publicHeaders);
    assertValidHeaders(buildHeaders);
  }
});
