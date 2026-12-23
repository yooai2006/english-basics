import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const COMMAND_TIMEOUT_MS = 30_000;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const execFileAsync = promisify(execFile);

async function runWithExecFile(command, args) {
  const { stdout } = await execFileAsync(command, args, { timeout: COMMAND_TIMEOUT_MS });
  return stdout;
}

function blocked(error) {
  return { ok: false, errors: [error] };
}

function isRunOfCommit(run, sha) {
  return typeof run === 'object' && run !== null && run.headSha === sha;
}

export async function checkCiStatus(runCommand = runWithExecFile) {
  let changes;
  try {
    changes = await runCommand('git', ['status', '--porcelain']);
  } catch {
    return blocked('git 저장소 폴더에서 `git status`가 실행되는지 확인한 뒤 다시 실행하세요.');
  }
  if (changes.trim() !== '') {
    return blocked('커밋하지 않은 변경이나 추적하지 않는 파일을 정리하고 커밋·푸시한 뒤 다시 실행하세요.');
  }

  let sha;
  try {
    sha = (await runCommand('git', ['rev-parse', 'HEAD'])).trim();
  } catch {
    sha = '';
  }
  if (!COMMIT_SHA_PATTERN.test(sha)) {
    return blocked('`git rev-parse HEAD`로 현재 커밋을 확인할 수 있게 한 뒤 다시 실행하세요.');
  }

  let runs;
  try {
    runs = JSON.parse(
      await runCommand('gh', [
        'run',
        'list',
        '--workflow',
        'check.yml',
        '--commit',
        sha,
        '--json',
        'status,conclusion,headSha,url',
      ]),
    );
  } catch {
    return blocked('`gh auth status`로 GitHub 로그인과 네트워크 연결을 확인한 뒤 다시 실행하세요.');
  }
  if (!Array.isArray(runs) || !runs.every((run) => isRunOfCommit(run, sha))) {
    return blocked('GitHub 응답을 확인할 수 없으니 GitHub Actions 화면에서 현재 커밋의 검사를 확인한 뒤 다시 실행하세요.');
  }
  if (runs.length === 0) {
    return blocked('현재 커밋의 검사 기록이 없으니 푸시하고 검사가 끝난 뒤 다시 실행하세요.');
  }

  const unfinished = runs.find((run) => run.status !== 'completed');
  if (unfinished) {
    return blocked(`GitHub 검사가 끝나지 않았으니 완료된 뒤 다시 실행하세요: ${unfinished.url}`);
  }
  const unsuccessful = runs.find((run) => run.conclusion !== 'success');
  if (unsuccessful) {
    return blocked(`GitHub 검사가 성공하지 않았으니 실행 결과를 확인해 해결한 뒤 다시 실행하세요: ${unsuccessful.url}`);
  }

  return { ok: true, errors: [] };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = await checkCiStatus();
  if (result.ok) {
    console.log('GitHub 검사 확인 완료');
  } else {
    for (const error of result.errors) {
      console.error(error);
    }
    process.exitCode = 1;
  }
}
