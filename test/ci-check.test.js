import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { checkCiStatus } from '../scripts/ci-check.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN_URL = 'https://github.com/example/repo/actions/runs/1';

function makeRunner({ status = '', head = SHA + '\n', runs = [], fail } = {}) {
  const calls = [];
  const runCommand = async (command, args) => {
    calls.push([command, ...args]);
    const name = command === 'gh' ? 'gh' : args[0];
    if (fail === name) throw new Error('secret-detail');
    if (name === 'status') return status;
    if (name === 'rev-parse') return head;
    return typeof runs === 'string' ? runs : JSON.stringify(runs);
  };
  return { calls, runCommand };
}

function makeRun(overrides) {
  return { status: 'completed', conclusion: 'success', headSha: SHA, url: RUN_URL, ...overrides };
}

test('현재 커밋의 GitHub 검사가 성공이면 통과하고, 그 커밋과 check.yml만 한 번 조회한다', async () => {
  const { calls, runCommand } = makeRunner({ runs: [makeRun()] });
  assert.deepEqual(await checkCiStatus(runCommand), { ok: true, errors: [] });
  const ghCalls = calls.filter(([command]) => command === 'gh');
  assert.equal(ghCalls.length, 1);
  assert.equal(ghCalls[0][ghCalls[0].indexOf('--commit') + 1], SHA);
  assert.equal(ghCalls[0][ghCalls[0].indexOf('--workflow') + 1], 'check.yml');
});

test('커밋하지 않은 변경이나 추적하지 않는 파일이 있으면 GitHub를 조회하지 않고 막는다', async () => {
  for (const status of [' M worker/app.ts\n', '?? worker/new.ts\n']) {
    const { calls, runCommand } = makeRunner({ status, runs: [makeRun()] });
    const result = await checkCiStatus(runCommand);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /커밋하지 않은/);
    assert.equal(calls.some(([command]) => command === 'gh'), false);
  }
});

test('검사 기록이 없으면 푸시하라고 안내하고 막는다', async () => {
  const result = await checkCiStatus(makeRunner().runCommand);
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /푸시/);
});

test('검사가 진행 중이면 기다리거나 다시 조회하지 않고 막는다', async () => {
  for (const status of ['queued', 'in_progress', 'waiting']) {
    const { calls, runCommand } = makeRunner({ runs: [makeRun({ status, conclusion: '' })] });
    const result = await checkCiStatus(runCommand);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /끝나지 않/);
    assert.equal(calls.filter(([command]) => command === 'gh').length, 1);
  }
});

test('성공이 아닌 결론은 모두 막고 실행 주소를 보여 준다', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', '', null]) {
    const result = await checkCiStatus(makeRunner({ runs: [makeRun({ conclusion })] }).runCommand);
    assert.equal(result.ok, false, String(conclusion));
    assert(result.errors[0].includes(RUN_URL));
  }
});

test('같은 커밋의 실행이 여러 개면 하나라도 성공이 아닐 때 막는다', async () => {
  const mixed = [makeRun(), makeRun({ conclusion: 'failure' })];
  for (const runs of [mixed, mixed.toReversed()]) {
    assert.equal((await checkCiStatus(makeRunner({ runs }).runCommand)).ok, false);
  }
  assert.equal((await checkCiStatus(makeRunner({ runs: [makeRun(), makeRun()] }).runCommand)).ok, true);
});

test('다른 커밋의 성공 기록은 인정하지 않는다', async () => {
  const runs = [makeRun({ headSha: 'f'.repeat(40) })];
  assert.equal((await checkCiStatus(makeRunner({ runs }).runCommand)).ok, false);
});

test('명령 실패나 읽을 수 없는 응답은 통과로 처리하지 않고 오류 원문을 노출하지 않는다', async () => {
  const cases = [
    { fail: 'status' },
    { fail: 'rev-parse' },
    { fail: 'gh' },
    { head: 'not-a-sha\n', runs: [makeRun()] },
    { runs: '' },
    { runs: '{}' },
    { runs: '[null]' },
    { runs: 'not json' },
  ];
  for (const options of cases) {
    const result = await checkCiStatus(makeRunner(options).runCommand);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.errors.length, 1);
    assert(!result.errors[0].includes('secret-detail'));
  }
});

test('배포 명령은 빌드와 배포보다 먼저 GitHub 검사 결과를 확인한다', async () => {
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(scripts['ci:check'], 'node scripts/ci-check.js');
  assert(scripts.deploy.startsWith('npm run ci:check && '));
  assert(scripts.deploy.includes('npm run build && npm run deploy:check && '));
  assert(scripts['test:unit'].includes('test/ci-check.test.js'));
});
