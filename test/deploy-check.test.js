import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkDeployConfigFile,
  parseJsonc,
  validateDeployConfig,
} from '../scripts/deploy-check.js';

const deployCheckScript = fileURLToPath(new URL('../scripts/deploy-check.js', import.meta.url));
const exampleConfigPath = fileURLToPath(
  new URL('../wrangler.local.example.jsonc', import.meta.url),
);

const FAKE_TEAM_DOMAIN = 'https://example-team.cloudflareaccess.com';
const FAKE_POLICY_AUD = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const FAKE_DATABASE_ID = '11111111-2222-4333-8444-555555555555';

function makeValidConfig() {
  return {
    name: 'english-basics',
    main: 'worker/index.ts',
    compatibility_date: '2026-11-01',
    send_metrics: false,
    workers_dev: true,
    preview_urls: false,
    vars: {
      TEAM_DOMAIN: FAKE_TEAM_DOMAIN,
      POLICY_AUD: FAKE_POLICY_AUD,
    },
    assets: {
      directory: 'build',
      run_worker_first: ['/api/*'],
    },
    d1_databases: [
      {
        binding: 'DB',
        database_name: 'english-basics-db',
        database_id: FAKE_DATABASE_ID,
        migrations_dir: 'migrations',
      },
    ],
  };
}

async function makeTempDir(t) {
  const dir = await mkdtemp(fileURLToPath(new URL('./tmp-deploy-', import.meta.url)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(cwd) {
  const result = spawnSync(process.execPath, [deployCheckScript], {
    cwd,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

test('정상 JSONC 설정(주석·끝 쉼표·문자열 내 // 및 /* 포함)을 통과하고 민감 값을 출력하지 않는다', async (t) => {
  const jsonc = `
    // 한 줄 주석
    {
      /* 여러 줄
         주석 */
      "name": "english-basics",
      "main": "worker/index.ts",
      "compatibility_date": "2026-11-01",
      "send_metrics": false,
      "workers_dev": true,
      "preview_urls": false,
      "vars": {
        "TEAM_DOMAIN": "${FAKE_TEAM_DOMAIN}", // URL 안의 // 유지
        "POLICY_AUD": "${FAKE_POLICY_AUD}",
      },
      "assets": {
        "directory": "build",
        "run_worker_first": ["/api/*",], // 문자열 안의 /* 유지
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "english-basics-db",
          "database_id": "${FAKE_DATABASE_ID}",
          "migrations_dir": "migrations",
        },
      ],
    }
  `;

  const parsed = parseJsonc(jsonc);
  assert.equal(parsed.vars.TEAM_DOMAIN, FAKE_TEAM_DOMAIN);
  assert.deepEqual(parsed.assets.run_worker_first, ['/api/*']);
  assert.deepEqual(validateDeployConfig(parsed), { ok: true, errors: [] });

  const dir = await makeTempDir(t);
  await writeFile(join(dir, 'wrangler.local.jsonc'), jsonc, 'utf8');

  const cli = runCli(dir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, '배포 설정 확인 완료\n');
  assert.equal(cli.stderr, '');
  assert.ok(!cli.stdout.includes(FAKE_TEAM_DOMAIN));
  assert.ok(!cli.stdout.includes(FAKE_POLICY_AUD));
  assert.ok(!cli.stdout.includes(FAKE_DATABASE_ID));
});

test('wrangler.local.jsonc 파일이 없거나 JSONC 문법이 잘못되면 실패한다', async (t) => {
  const dir = await makeTempDir(t);

  const missingResult = await checkDeployConfigFile(join(dir, 'wrangler.local.jsonc'));
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.errors.join('\n'), /파일이 없습니다/);

  const missingCli = runCli(dir);
  assert.equal(missingCli.status, 1);
  assert.equal(missingCli.stdout, '');
  assert.match(missingCli.stderr, /파일이 없습니다/);

  await writeFile(join(dir, 'wrangler.local.jsonc'), '{ "main": "worker/index.ts" /* unclosed', 'utf8');
  const syntaxResult = await checkDeployConfigFile(join(dir, 'wrangler.local.jsonc'));
  assert.equal(syntaxResult.ok, false);
  assert.match(syntaxResult.errors.join('\n'), /JSONC 문법/);
});

test('커밋된 템플릿 wrangler.local.example.jsonc는 자리표시자 때문에 그대로 통과하지 않는다', async () => {
  const result = await checkDeployConfigFile(exampleConfigPath);
  assert.equal(result.ok, false);
  const combined = result.errors.join('\n');
  assert.match(combined, /database_id/);
  assert.match(combined, /TEAM_DOMAIN/);
  assert.match(combined, /POLICY_AUD/);
});

test('database_id 누락·0 자리표시자·UUID 형식 오류와 DB 바인딩 누락을 거부한다', () => {
  const missingDb = makeValidConfig();
  missingDb.d1_databases = [];
  assert.match(validateDeployConfig(missingDb).errors.join('\n'), /binding이 "DB"/);

  const emptyId = makeValidConfig();
  emptyId.d1_databases[0].database_id = '';
  assert.match(validateDeployConfig(emptyId).errors.join('\n'), /database_id가 비어/);

  const zeroId = makeValidConfig();
  zeroId.d1_databases[0].database_id = '00000000-0000-0000-0000-000000000000';
  assert.match(validateDeployConfig(zeroId).errors.join('\n'), /0으로 된 자리표시자/);

  const invalidUuid = makeValidConfig();
  invalidUuid.d1_databases[0].database_id = 'not-a-valid-uuid';
  assert.match(validateDeployConfig(invalidUuid).errors.join('\n'), /올바른 UUID 형식/);
});

test('TEAM_DOMAIN과 POLICY_AUD 형식 오류를 거부한다', () => {
  const invalidDomains = [
    undefined,
    '',
    'http://example-team.cloudflareaccess.com',
    'https://example-team.cloudflareaccess.com/',
    'https://example-team.cloudflareaccess.com:443',
    'https://example-team.cloudflareaccess.com/cdn-cgi/access/certs',
    'https://evil.example',
    'https://a.b.cloudflareaccess.com',
  ];
  for (const domain of invalidDomains) {
    const config = makeValidConfig();
    config.vars.TEAM_DOMAIN = domain;
    const result = validateDeployConfig(config);
    assert.equal(result.ok, false, `Expected invalid TEAM_DOMAIN: ${String(domain)}`);
    assert.match(result.errors.join('\n'), /TEAM_DOMAIN/);
  }

  const invalidAuds = [
    undefined,
    '',
    '0'.repeat(63),
    '0'.repeat(65),
    'A'.repeat(64),
    'g'.repeat(64),
  ];
  for (const aud of invalidAuds) {
    const config = makeValidConfig();
    config.vars.POLICY_AUD = aud;
    const result = validateDeployConfig(config);
    assert.equal(result.ok, false, `Expected invalid POLICY_AUD: ${String(aud)}`);
    assert.match(result.errors.join('\n'), /POLICY_AUD/);
  }
});

test('main, workers_dev, preview_urls, assets.directory, run_worker_first 오류를 모두 검사한다', async (t) => {
  const broken = makeValidConfig();
  broken.main = 'worker/dev.ts';
  broken.workers_dev = false;
  broken.preview_urls = true;
  broken.assets.directory = 'dist';
  broken.assets.run_worker_first = ['/other/*'];

  const result = validateDeployConfig(broken);
  assert.equal(result.ok, false);
  const combined = result.errors.join('\n');
  assert.match(combined, /main은 "worker\/index\.ts"/);
  assert.match(combined, /workers_dev는 true/);
  assert.match(combined, /preview_urls는 false/);
  assert.match(combined, /assets\.directory는 "build"/);
  assert.match(combined, /run_worker_first에 "\/api\/\*"/);

  const dir = await makeTempDir(t);
  await writeFile(join(dir, 'wrangler.local.jsonc'), JSON.stringify(broken), 'utf8');
  const cli = runCli(dir);
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /main은 "worker\/index\.ts"/);
  assert.ok(!cli.stderr.includes(FAKE_TEAM_DOMAIN));
  assert.ok(!cli.stderr.includes(FAKE_POLICY_AUD));
  assert.ok(!cli.stderr.includes(FAKE_DATABASE_ID));
});
