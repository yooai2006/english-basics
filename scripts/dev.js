import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

function ensurePortFree(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', (error) => {
      reject(new Error(`127.0.0.1:${port} 포트를 이미 사용 중입니다. (${error.code ?? error.message})`));
    });
    server.listen(port, '127.0.0.1', () => {
      server.close((closeError) => {
        if (closeError) reject(closeError);
        else resolve();
      });
    });
  });
}

function runStep(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} 실패 (code=${code}, signal=${signal})`));
    });
  });
}

async function main() {
  await runStep(process.execPath, ['scripts/cli.js', 'export']);
  await runStep('wrangler', [
    'd1', 'migrations', 'apply', 'DB', '--local', '--config', 'wrangler.dev.jsonc',
  ]);
  await ensurePortFree(8787);
  await ensurePortFree(5173);

  const children = [
    spawn('wrangler', [
      'dev', '--local', '--config', 'wrangler.dev.jsonc', '--ip', '127.0.0.1', '--port', '8787',
    ], { stdio: 'inherit', env }),
    spawn('vite', ['--host', '127.0.0.1', '--port', '5173', '--strictPort'], { stdio: 'inherit', env }),
  ];

  let stopping = false;
  function shutdown(exitCode) {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
      }
    }
    const timer = setTimeout(() => {
      for (const child of children) {
        if (child.exitCode === null && !child.killed) {
          child.kill('SIGKILL');
        }
      }
      process.exit(exitCode);
    }, 3000);
    timer.unref();
    Promise.all(children.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', resolve);
    }))).then(() => {
      clearTimeout(timer);
      process.exit(exitCode);
    });
  }

  process.on('SIGINT', () => shutdown(130));
  process.on('SIGTERM', () => shutdown(143));

  for (const child of children) {
    child.once('error', (error) => {
      console.error(error.message);
      shutdown(1);
    });
    child.once('exit', (code) => {
      shutdown(code && code !== 0 ? code : 0);
    });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
