#!/usr/bin/env node
// Comprehensive offline self-test suite for dsh-gate v0.2.0.
//
// Exercises daemon, client, Seatbelt write boundaries, external mkdir locks,
// preSteps + bounded zero-test retries, per-step process-group timeouts,
// controlled env injection + audit redaction, --only allowlists, conditional
// argv groups, generic `run <action>` least-privilege writeRoots, worktree
// allowedCwdRoots, configurable socket transport, v0.1.0 backward compatibility,
// template de-projectization, and install.sh --dry-run.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VERSION,
  projectKey,
  resolveControlledEnv,
  resolveWorkdir,
  resolveWriteRoots,
} from '../lib/common.mjs';
import { acquireLock, normalizeLockConfig } from '../lib/lock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLIENT_BIN = path.join(REPO, 'bin', 'dsh-gate');
const DAEMON_JS = path.join(REPO, 'daemon', 'dsh-gate-daemon.mjs');
const INSTALL_SH = path.join(REPO, 'install.sh');

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-gate-suite-'));
const configHome = path.join(tmpRoot, 'config-home');
const extraCleanupPaths = [];
const children = [];

function cleanup() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already exited.
    }
  }
  for (const extra of extraCleanupPaths) {
    rmSync(extra, { recursive: true, force: true });
  }
  rmSync(tmpRoot, { recursive: true, force: true });
}
process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

let passed = 0;
async function test(name, fn) {
  process.stdout.write(`  [RUN]  ${name}\n`);
  await fn();
  passed += 1;
  process.stdout.write(`  [PASS] ${name}\n`);
}

function runClient(args, { cwd, env = {} }) {
  return new Promise((resolve) => {
    const proc = spawn(CLIENT_BIN, args, {
      cwd,
      env: { ...process.env, DSH_GATE_CONFIG_HOME: configHome, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function startDaemon(rootDir, { socket = null } = {}) {
  const daemonArgs = [DAEMON_JS, '--root', rootDir];
  if (socket) daemonArgs.push('--socket', socket);
  const proc = spawn(process.execPath, daemonArgs, {
    env: { ...process.env, DSH_GATE_CONFIG_HOME: configHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errLog = '';
  proc.stderr.on('data', (chunk) => {
    errLog += chunk.toString('utf8');
  });
  children.push(proc);

  const clientEnv = socket ? { DSH_GATE_SOCKET: socket } : {};
  for (let i = 0; i < 60; i += 1) {
    const res = await runClient(['status'], { cwd: rootDir, env: clientEnv });
    if (res.code === 0) return { proc, errLog: () => errLog };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`daemon failed to start for ${rootDir}:\n${errLog}`);
}

async function stopDaemon(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: dir });
  writeFileSync(path.join(dir, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

function makeExecutable(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function readAudit(key) {
  const file = path.join(configHome, key, 'audit.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

async function main() {
  process.stdout.write(`dsh-gate v${VERSION} offline self-test suite\n`);

  await test('no project-specific FineCoach strings in code or built-in templates', async () => {
    const scanTargets = [
      ...collectFiles(path.join(REPO, 'bin')),
      ...collectFiles(path.join(REPO, 'client')),
      ...collectFiles(path.join(REPO, 'daemon')),
      ...collectFiles(path.join(REPO, 'lib')),
      ...collectFiles(path.join(REPO, 'templates')),
      path.join(REPO, 'install.sh'),
      path.join(REPO, 'uninstall.sh'),
    ];
    for (const file of scanTargets) {
      const content = readFileSync(file, 'utf8');
      assert.equal(
        /finecoach/i.test(content),
        false,
        `unexpected project-specific reference in ${path.relative(REPO, file)}`,
      );
    }
  });

  await test('install.sh --dry-run renders android template with auto-detected workdir and custom socket', async () => {
    const androidFixture = path.join(tmpRoot, 'android-install-fixture');
    initGitRepo(androidFixture);
    makeExecutable(path.join(androidFixture, 'android', 'gradlew'), '#!/bin/sh\necho ok\n');
    const out = execFileSync(
      INSTALL_SH,
      ['--root', androidFixture, '--template', 'android', '--socket', '/tmp/custom-{key}.sock', '--dry-run'],
      { encoding: 'utf8', env: { ...process.env, DSH_GATE_CONFIG_HOME: configHome } },
    );
    assert.match(out, /"workdir": "android"/);
    assert.match(out, /"path": "\/tmp\/custom-\{key\}\.sock"/);
    assert.match(out, /"--tests",\s*"\{only\}"/);
  });

  // Main v0.2.0 fixture repo
  const projectDir = path.join(tmpRoot, 'sample-app');
  initGitRepo(projectDir);
  const worktreeDir = path.join(projectDir, '.worktrees', 'wt1');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', worktreeDir], { cwd: projectDir });

  // Fake Android gradlew & fake JDK
  const fakeJdk = path.join(tmpRoot, 'fake-jdk');
  makeExecutable(path.join(fakeJdk, 'bin', 'java'), '#!/bin/sh\necho "openjdk 21"\n');

  const gradlewScript = `#!/bin/sh
echo "CWD=$PWD"
echo "ARGS=$*"
echo "ARGC=$#"
echo "JAVA_HOME=$JAVA_HOME"
echo "GRADLE_USER_HOME=$GRADLE_USER_HOME"
echo "SECRET_MARKER=$SECRET_MARKER"
exit 0
`;
  makeExecutable(path.join(projectDir, 'android', 'gradlew'), gradlewScript);
  makeExecutable(path.join(worktreeDir, 'android', 'gradlew'), gradlewScript);

  // Action script that writes to an action-only writeRoot outside workspace and /tmp
  const actionWriteDir = path.join(os.homedir(), '.dsh-gate-selftest-action-out-' + process.pid);
  extraCleanupPaths.push(actionWriteDir);
  mkdirSync(actionWriteDir, { recursive: true });
  const writeProbeScript = `#!/bin/sh
target="$1"
printf "ok" > "$target/probe.txt"
`;
  makeExecutable(path.join(projectDir, 'scripts', 'write-probe.sh'), writeProbeScript);

  // Retry & preStep scripts
  const retryStateFile = path.join(tmpRoot, 'retry-attempts.txt');
  const preStepLogFile = path.join(tmpRoot, 'prestep-count.txt');
  const preStepScript = `#!/bin/sh
echo pre >> "${preStepLogFile}"
echo "prestep-ran"
`;
  const flakyZeroTestScript = `#!/bin/sh
count=$(wc -l < "${retryStateFile}" 2>/dev/null || echo 0)
echo attempt >> "${retryStateFile}"
if [ "$count" -lt 1 ]; then
  echo "hung before establishing connection"
  echo "Executed 0 tests"
  exit 1
fi
echo "Executed 5 tests, 0 failures"
exit 0
`;
  const realFailureScript = `#!/bin/sh
echo fail >> "${tmpRoot}/real-fail-count.txt"
echo "hung before establishing connection"
echo "Executed 3 tests, 1 failure"
exit 1
`;
  const timeoutScript = `#!/bin/sh
(sleep 30) &
child_pid=$!
echo "$child_pid" > "${tmpRoot}/timeout-child.pid"
wait "$child_pid"
`;
  makeExecutable(path.join(projectDir, 'scripts', 'pre.sh'), preStepScript);
  makeExecutable(path.join(projectDir, 'scripts', 'flaky.sh'), flakyZeroTestScript);
  makeExecutable(path.join(projectDir, 'scripts', 'real-fail.sh'), realFailureScript);
  makeExecutable(path.join(projectDir, 'scripts', 'timeout.sh'), timeoutScript);

  const lockPath = path.join(tmpRoot, 'locks', 'host.lock');
  const key = projectKey(projectDir);
  mkdirSync(path.join(configHome, key), { recursive: true });

  const v2Config = {
    version: 2,
    root: projectDir,
    workdir: 'android',
    derivedDataRoot: path.join(tmpRoot, 'derived'),
    allowedCwdRoots: ['.', '.worktrees'],
    writeRoots: [tmpRoot],
    env: {
      JAVA_HOME: fakeJdk,
      GRADLE_USER_HOME: '{workspace}/.gradle-cache',
      SECRET_MARKER: 'super-secret-value-never-audit',
    },
    steps: {
      build: {
        steps: [
          {
            label: 'assembleDebug',
            argv: ['{workdir}/gradlew', 'assembleDebug', '--console=plain', '--no-daemon'],
            timeoutMs: 30000,
          },
        ],
      },
      test: {
        unit: {
          only: {
            prefixes: ['com.example.app.'],
            pattern: '^com\\.example\\.app\\.[A-Za-z0-9_.$]+$',
          },
          steps: [
            {
              label: 'testDebugUnitTest',
              argv: [
                '{workdir}/gradlew',
                'testDebugUnitTest',
                '--console=plain',
                '--no-daemon',
                ['--tests', '{only}'],
              ],
              timeoutMs: 30000,
            },
          ],
        },
        flaky: {
          workdir: '.',
          preSteps: [{ label: 'warmup', argv: ['{workspace}/scripts/pre.sh'], timeoutMs: 10000 }],
          steps: [{ label: 'flaky-run', argv: ['{workspace}/scripts/flaky.sh'], timeoutMs: 10000 }],
          retry: {
            maxRetries: 2,
            matchLog: 'hung before establishing connection',
            zeroTestsPattern: 'Executed 0 tests',
            delayMs: 50,
          },
        },
        realfail: {
          workdir: '.',
          steps: [{ label: 'real-fail', argv: ['{workspace}/scripts/real-fail.sh'], timeoutMs: 10000 }],
          retry: {
            maxRetries: 2,
            matchLog: 'hung before establishing connection',
            zeroTestsPattern: 'Executed 0 tests',
            delayMs: 50,
          },
        },
        locked: {
          workdir: '.',
          lock: { type: 'mkdir', path: lockPath, timeoutMs: 350, pollMs: 40 },
          steps: [{ label: 'locked-step', argv: ['/bin/echo', 'locked-ok'], timeoutMs: 10000 }],
        },
        slow: {
          workdir: '.',
          steps: [{ label: 'slow-step', argv: ['{workspace}/scripts/timeout.sh'], timeoutMs: 600 }],
        },
      },
      actions: {
        'probe-allowed': {
          workdir: '.',
          writeRoots: [actionWriteDir],
          steps: [
            {
              label: 'write-to-action-root',
              argv: ['{workspace}/scripts/write-probe.sh', actionWriteDir],
              timeoutMs: 10000,
            },
          ],
        },
        'probe-denied': {
          workdir: '.',
          steps: [
            {
              label: 'write-without-grant',
              argv: ['{workspace}/scripts/write-probe.sh', actionWriteDir],
              timeoutMs: 10000,
            },
          ],
        },
      },
    },
    timeoutsMs: { build: 30000, test: 30000, run: 30000 },
    testStopOnFirstFailure: false,
  };
  writeFileSync(path.join(configHome, key, 'config.json'), JSON.stringify(v2Config, null, 2));

  const daemon = await startDaemon(projectDir);

  try {
    await test('status and doctor report v0.2.0, actions, java-home, and Seatbelt write-outside-denied', async () => {
      const verRes = await runClient(['--version'], { cwd: projectDir });
      assert.equal(verRes.code, 0);
      assert.equal(verRes.stdout.trim(), VERSION);

      const statusRes = await runClient(['status'], { cwd: projectDir });
      assert.equal(statusRes.code, 0);
      const status = JSON.parse(statusRes.stdout);
      assert.equal(status.version, VERSION);
      assert.deepEqual(status.actions, ['probe-allowed', 'probe-denied']);

      const docRes = await runClient(['doctor', '--json'], { cwd: projectDir });
      assert.equal(docRes.code, 0, `doctor failed:\n${docRes.stdout}\n${docRes.stderr}`);
      const doc = JSON.parse(docRes.stdout);
      const byName = Object.fromEntries(doc.checks.map((c) => [c.name, c]));
      assert.equal(byName['plan-validation'].ok, true);
      assert.equal(byName['workdirs'].ok, true);
      assert.equal(byName['commands'].ok, true);
      assert.equal(byName['java-home'].ok, true);
      assert.equal(byName['write-outside-denied'].ok, true);
    });

    await test('build uses workdir=android, injects controlled env, and redacts env values from audit', async () => {
      const res = await runClient(['build', '--agent', 'agy'], { cwd: projectDir });
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /CWD=.*\/android\n/);
      assert.match(res.stdout, new RegExp(`JAVA_HOME=${fakeJdk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(res.stdout, /GRADLE_USER_HOME=.*\/\.gradle-cache/);
      assert.match(res.stdout, /SECRET_MARKER=super-secret-value-never-audit/);

      const auditRaw = readFileSync(path.join(configHome, key, 'audit.jsonl'), 'utf8');
      assert.equal(auditRaw.includes('super-secret-value-never-audit'), false, 'audit leaked env value');
      const last = readAudit(key).at(-1);
      assert.equal(last.agent, 'agy');
      assert.deepEqual(last.envKeys, ['GRADLE_USER_HOME', 'JAVA_HOME', 'SECRET_MARKER']);
    });

    await test('conditional argv group drops ["--tests", "{only}"] cleanly and enforces --only allowlist', async () => {
      const noOnly = await runClient(['test', '--scope', 'unit'], { cwd: projectDir });
      assert.equal(noOnly.code, 0, noOnly.stderr);
      assert.equal(noOnly.stdout.includes('--tests'), false, 'dangling --tests must not be passed');
      assert.match(noOnly.stdout, /ARGC=3/);

      const withOnly = await runClient(['test', '--scope', 'unit', '--only', 'com.example.app.FooTest'], {
        cwd: projectDir,
      });
      assert.equal(withOnly.code, 0, withOnly.stderr);
      assert.match(withOnly.stdout, /ARGS=testDebugUnitTest --console=plain --no-daemon --tests com\.example\.app\.FooTest/);
      assert.match(withOnly.stdout, /ARGC=5/);

      const blockedPrefix = await runClient(['test', '--scope', 'unit', '--only', 'com.other.BadTest'], {
        cwd: projectDir,
      });
      assert.equal(blockedPrefix.code, 2);
      assert.match(blockedPrefix.stderr, /ONLY_NOT_ALLOWED/);

      const blockedFlag = await runClient(['test', '--scope', 'unit', '--only', '-rf'], { cwd: projectDir });
      assert.equal(blockedFlag.code, 2);
      assert.match(blockedFlag.stderr, /ONLY_INVALID/);

      const badScope = await runClient(['test', '--scope', 'nonexistent'], { cwd: projectDir });
      assert.equal(badScope.code, 2);
      assert.match(badScope.stderr, /SCOPE_INVALID/);
    });

    await test('generic `run <action>` enforces action allowlist and per-action least-privilege writeRoots', async () => {
      const denied = await runClient(['run', 'probe-denied'], { cwd: projectDir });
      assert.notEqual(denied.code, 0, 'action without writeRoot grant should be denied by Seatbelt');

      const allowed = await runClient(['run', 'probe-allowed'], { cwd: projectDir });
      assert.equal(allowed.code, 0, allowed.stderr);
      assert.equal(readFileSync(path.join(actionWriteDir, 'probe.txt'), 'utf8'), 'ok');

      const unknown = await runClient(['run', 'not-configured'], { cwd: projectDir });
      assert.equal(unknown.code, 2);
      assert.match(unknown.stderr, /ACTION_INVALID/);
    });

    await test('worktree under allowedCwdRoots succeeds while disallowed sibling worktree is rejected', async () => {
      const okWt = await runClient(['build'], { cwd: worktreeDir });
      assert.equal(okWt.code, 0, okWt.stderr);
      assert.match(okWt.stdout, new RegExp(`CWD=.*\\.worktrees/wt1/android`));

      const disallowedWt = path.join(tmpRoot, 'outside-wt');
      execFileSync('git', ['worktree', 'add', '-q', '-b', 'outside-branch', disallowedWt], { cwd: projectDir });
      const deniedWt = await runClient(['build'], { cwd: disallowedWt });
      assert.equal(deniedWt.code, 2);
      assert.match(deniedWt.stderr, /CWD_NOT_ALLOWED/);
    });

    await test('preSteps and bounded retry rerun only when log matches AND 0 tests executed', async () => {
      const flakyRes = await runClient(['test', '--scope', 'flaky'], { cwd: projectDir });
      assert.equal(flakyRes.code, 0, flakyRes.stderr);
      assert.match(flakyRes.stdout, /retrying flaky \(1\/2\)/);
      const preRuns = readFileSync(preStepLogFile, 'utf8').trim().split('\n').length;
      assert.equal(preRuns, 2, 'preSteps should rerun on retry');
      const lastFlaky = readAudit(key).at(-1);
      assert.equal(lastFlaky.retries, 1);

      const failRes = await runClient(['test', '--scope', 'realfail'], { cwd: projectDir });
      assert.notEqual(failRes.code, 0);
      const failRuns = readFileSync(path.join(tmpRoot, 'real-fail-count.txt'), 'utf8').trim().split('\n').length;
      assert.equal(failRuns, 1, 'real test failure must never retry');
      const lastFail = readAudit(key).at(-1);
      assert.equal(lastFail.retries, 0);
    });

    await test('external mkdir lock times out with exit 73 when held, and acquires + releases when freed', async () => {
      mkdirSync(lockPath, { recursive: true });
      const timedOut = await runClient(['test', '--scope', 'locked'], { cwd: projectDir });
      assert.equal(timedOut.code, 73);
      assert.match(timedOut.stderr, /LOCK_TIMEOUT/);
      const timeoutAudit = readAudit(key).at(-1);
      assert.equal(timeoutAudit.error, 'LOCK_TIMEOUT');

      setTimeout(() => rmSync(lockPath, { recursive: true, force: true }), 120);
      const acquired = await runClient(['test', '--scope', 'locked'], { cwd: projectDir });
      assert.equal(acquired.code, 0, acquired.stderr);
      assert.match(acquired.stdout, /locked-ok/);
      assert.equal(existsSync(lockPath), false, 'lock directory must be released after run');
    });

    await test('per-step timeout kills entire process group and records timedOut in audit', async () => {
      const res = await runClient(['test', '--scope', 'slow'], { cwd: projectDir });
      assert.notEqual(res.code, 0);
      assert.match(res.stdout, /timed out/);
      const childPid = Number(readFileSync(path.join(tmpRoot, 'timeout-child.pid'), 'utf8').trim());
      await new Promise((r) => setTimeout(r, 150));
      let alive = false;
      try {
        process.kill(childPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `grandchild pid ${childPid} should have been terminated with process group`);
      const last = readAudit(key).at(-1);
      assert.equal(last.timedOut, true);
    });

    await test('security hardening: writeRoots/workdir guards, CLI missing-value, ONLY_UNSUPPORTED, BUSY, audit --lines 0', async () => {
      const dummyCtx = { config: v2Config, workspace: projectDir, workdir: projectDir, only: null };
      assert.throws(() => resolveWriteRoots(['~/.gradle'], dummyCtx), /writeRoots must be an array/);
      assert.throws(() => resolveWriteRoots([['']], dummyCtx), /non-empty strings/);
      assert.throws(() => resolveWriteRoots([['relative/path']], dummyCtx), /absolute path/);
      assert.throws(() => resolveWriteRoots([['/']], dummyCtx), /filesystem root/);
      assert.throws(() => resolveWriteRoots([['/{unknown}']], dummyCtx), /unresolved placeholder/);

      assert.throws(() => resolveWorkdir(projectDir, '../escape'), /escapes workspace/);
      assert.throws(() => resolveWorkdir(projectDir, '/tmp'), /must be relative/);
      const escapeLink = path.join(projectDir, 'escape-link');
      symlinkSync('/tmp', escapeLink);
      assert.throws(() => resolveWorkdir(projectDir, 'escape-link'), /escapes workspace/);
      rmSync(escapeLink, { force: true });

      const missingVal = await runClient(['test', '--scope', 'unit', '--only'], { cwd: projectDir });
      assert.equal(missingVal.code, 64);

      const dotdotOnly = await runClient(['test', '--scope', 'unit', '--only', 'com.example..Bad'], { cwd: projectDir });
      assert.equal(dotdotOnly.code, 2);
      assert.match(dotdotOnly.stderr, /ONLY_INVALID/);

      const unsupportedOnly = await runClient(['build', '--only', 'com.example.app.Foo'], { cwd: projectDir });
      assert.equal(unsupportedOnly.code, 2);
      assert.match(unsupportedOnly.stderr, /ONLY_UNSUPPORTED/);

      const auditZero = await runClient(['audit', '--lines', '0', '--json'], { cwd: projectDir });
      assert.equal(auditZero.code, 0);
      assert.deepEqual(JSON.parse(auditZero.stdout), []);

      const slowPromise = runClient(['test', '--scope', 'slow'], { cwd: projectDir });
      await new Promise((r) => setTimeout(r, 150));
      const busyRes = await runClient(['build'], { cwd: projectDir });
      assert.equal(busyRes.code, 75);
      assert.match(busyRes.stderr, /BUSY/);
      await slowPromise;

      // P3: {only} in env template must fail config validation with CONFIG_INVALID
      assert.throws(
        () => resolveControlledEnv([{ BAD_ENV: 'prefix-{only}' }], dummyCtx),
        (err) => err?.code === 'CONFIG_INVALID' && /cannot use \{only\}/.test(err.message),
      );
    });

    await test('external lock stale/ownership safety: live pid, bash lock (no owner.json), dead pid, mismatched token', async () => {
      const oldDate = new Date(Date.now() - 10_000);
      const makeLockCfg = (name) =>
        normalizeLockConfig(
          { type: 'mkdir', path: path.join(tmpRoot, 'lock-safety', name), timeoutMs: 120, pollMs: 30, staleMs: 50 },
          { config: v2Config, workspace: projectDir, workdir: projectDir, only: null },
        );

      // 1. Live holder pid + old mtime -> must NOT break
      const liveCfg = makeLockCfg('live.lock');
      mkdirSync(liveCfg.path, { recursive: true });
      writeFileSync(path.join(liveCfg.path, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-tok' }));
      utimesSync(liveCfg.path, oldDate, oldDate);
      const liveRes = await acquireLock(liveCfg);
      assert.equal(liveRes.acquired, false, 'live pid lock must not be broken even when mtime > staleMs');
      assert.equal(existsSync(liveCfg.path), true);

      // 2. Old directory without owner.json (bash mkdir protocol) -> must NOT break, and release() must NOT delete
      const bashCfg = makeLockCfg('bash.lock');
      mkdirSync(bashCfg.path, { recursive: true });
      utimesSync(bashCfg.path, oldDate, oldDate);
      const bashWait = await acquireLock(bashCfg);
      assert.equal(bashWait.acquired, false, 'lock without owner.json must never be treated as stale');
      assert.equal(existsSync(bashCfg.path), true);

      const swapCfg = makeLockCfg('swap-to-bash.lock');
      const swapHeld = await acquireLock(swapCfg);
      assert.equal(swapHeld.acquired, true);
      rmSync(path.join(swapCfg.path, 'owner.json'), { force: true });
      swapHeld.release();
      assert.equal(existsSync(swapCfg.path), true, 'release() must not delete a lock directory lacking owner.json');

      // 3. Dead holder pid + old mtime > staleMs -> break and acquire
      const deadChild = spawn('/usr/bin/true');
      const deadPid = deadChild.pid;
      await new Promise((resolve) => deadChild.once('close', resolve));
      const deadCfg = makeLockCfg('dead.lock');
      mkdirSync(deadCfg.path, { recursive: true });
      writeFileSync(path.join(deadCfg.path, 'owner.json'), JSON.stringify({ pid: deadPid, token: 'dead-tok' }));
      utimesSync(deadCfg.path, oldDate, oldDate);
      const deadRes = await acquireLock(deadCfg);
      assert.equal(deadRes.acquired, true, 'dead pid lock older than staleMs should be broken and acquired');
      deadRes.release();
      assert.equal(existsSync(deadCfg.path), false, 'own lock should be deleted on release()');

      // 4. Mismatched token -> release() must NOT delete
      const mismatchCfg = makeLockCfg('mismatch.lock');
      const held = await acquireLock(mismatchCfg);
      assert.equal(held.acquired, true);
      writeFileSync(
        path.join(mismatchCfg.path, 'owner.json'),
        JSON.stringify({ pid: process.pid, token: 'other-holder-token' }),
      );
      held.release();
      assert.equal(existsSync(mismatchCfg.path), true, 'release() must not delete a lock with a different token');

      // 5. owner.json write failure -> newly created lock directory must be rolled back and error thrown
      const failWriteCfg = makeLockCfg('owner-write-fail.lock');
      await assert.rejects(
        () =>
          acquireLock(failWriteCfg, {
            writeOwner: () => {
              const err = new Error('simulated owner.json write failure');
              err.code = 'EACCES';
              throw err;
            },
          }),
        /simulated owner\.json write failure/,
      );
      assert.equal(existsSync(failWriteCfg.path), false, 'lock directory must be removed when owner.json write fails');

      // 6. Daemon end-to-end lock acquisition error -> fails request with LOCK_ERROR and writes audit
      const lockParent = path.dirname(lockPath);
      rmSync(lockPath, { recursive: true, force: true });
      mkdirSync(lockParent, { recursive: true });
      chmodSync(lockParent, 0o555);
      try {
        const errRes = await runClient(['test', '--scope', 'locked'], { cwd: projectDir });
        assert.equal(errRes.code, 70);
        assert.match(errRes.stderr, /LOCK_ERROR/);
        assert.equal(existsSync(lockPath), false, 'no lock directory should remain after LOCK_ERROR');
        const errAudit = readAudit(key).at(-1);
        assert.equal(errAudit.error, 'LOCK_ERROR');
      } finally {
        chmodSync(lockParent, 0o755);
      }
    });
  } finally {
    await stopDaemon(daemon.proc);
    rmSync(actionWriteDir, { recursive: true, force: true });
  }

  // Test configurable socket path + v0.1.0 backward compatibility
  await test('configurable socket path and v0.1.0 array-steps config remain compatible', async () => {
    const legacyRepo = path.join(tmpRoot, 'legacy-v1-app');
    initGitRepo(legacyRepo);
    const legacyKey = projectKey(legacyRepo);
    const customSock = path.join(tmpRoot, 'custom.sock');
    mkdirSync(path.join(configHome, legacyKey), { recursive: true });
    writeFileSync(
      path.join(configHome, legacyKey, 'config.json'),
      JSON.stringify(
        {
          version: 1,
          root: legacyRepo,
          transport: { type: 'unix', path: customSock },
          allowedCwdRoots: ['.'],
          writeRoots: [tmpRoot],
          steps: {
            build: [{ label: 'legacy-build', argv: ['/bin/echo', 'v1-build-ok'] }],
            test: {
              unit: [{ label: 'legacy-unit', argv: ['/bin/echo', 'v1-test-ok', '-only:{only}'] }],
            },
          },
          timeoutsMs: { build: 10000, test: 10000 },
          testStopOnFirstFailure: false,
        },
        null,
        2,
      ),
    );

    const legacyDaemon = await startDaemon(legacyRepo);
    try {
      const statusRes = await runClient(['status'], { cwd: legacyRepo });
      assert.equal(statusRes.code, 0);
      const status = JSON.parse(statusRes.stdout);
      assert.equal(status.socket, customSock);

      const buildRes = await runClient(['build'], { cwd: legacyRepo, env: { DSH_GATE_AGENT: 'dsh' } });
      assert.equal(buildRes.code, 0, buildRes.stderr);
      assert.match(buildRes.stdout, /v1-build-ok/);

      const testRes = await runClient(['test', '--scope', 'unit', '--only', 'Suite/Case'], { cwd: legacyRepo });
      assert.equal(testRes.code, 0, testRes.stderr);
      assert.match(testRes.stdout, /v1-test-ok -only:Suite\/Case/);
    } finally {
      await stopDaemon(legacyDaemon.proc);
    }
  });

  process.stdout.write(`All ${passed} selftest checks passed.\n`);
}

main().catch((error) => {
  process.stderr.write(`SELFTEST FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
