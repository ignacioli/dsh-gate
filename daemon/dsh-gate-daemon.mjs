#!/usr/bin/env node
// dsh-gate daemon — executes project build, test, and configured capability
// actions outside the agent sandbox under a write-restricted Seatbelt profile.
//
// One daemon per primary git checkout. It binds a local transport (default:
// ~/.config/dsh-gate/<key>/run/gate.sock), reads user-owned templates from
// that project's config directory, enforces write boundaries via Seatbelt,
// optionally coordinates with external locks, and writes audit.jsonl.
//
// Clients only supply: op, scope/action, optional --only filter, cwd, and
// optional agent label (for audit). Clients never supply argv or env values.

import { execFile } from 'node:child_process';
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  EXIT_CODES,
  GATE_DIR,
  PROTOCOL_VERSION,
  VERSION,
  actionsOf,
  allowedWorkspaces,
  auditPath,
  canonical,
  configPath,
  cwdAllowed,
  derivedDataFor,
  findExecutable,
  gitPrimaryRoot,
  loadConfig,
  logsDir,
  normalizeAgent,
  normalizeOnly,
  pidPath,
  planUnitsFor,
  projectKey,
  runDir,
  scopesOf,
  seatbeltProfile,
  tryLoadConfig,
  validateOnlyForUnits,
} from '../lib/common.mjs';
import { acquireLock, normalizeLockConfig } from '../lib/lock.mjs';
import { killProcessGroup, runConfinedStep } from '../lib/sandbox.mjs';
import { createTransportServer, resolveTransport } from '../lib/transport.mjs';

const args = process.argv.slice(2);
let rootOverride = null;
let socketOverride = null;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--root') rootOverride = args[++index];
  else if (arg.startsWith('--root=')) rootOverride = arg.slice('--root='.length);
  else if (arg === '--socket') socketOverride = args[++index];
  else if (arg.startsWith('--socket=')) socketOverride = arg.slice('--socket='.length);
  else if (arg === '--help' || arg === '-h') {
    process.stdout.write(`dsh-gate daemon ${VERSION}
Usage: node dsh-gate-daemon.mjs [--root <primary-checkout>] [--socket <path>] [--help]
Default root: the primary checkout that contains this file (git common dir).
State: ~/.config/dsh-gate/<project-key>/ (or $DSH_GATE_CONFIG_HOME/<project-key>/).
`);
    process.exit(0);
  }
}

const ROOT = canonical(rootOverride ?? gitPrimaryRoot(GATE_DIR) ?? path.resolve(GATE_DIR, '..', '..'));
const KEY = projectKey(ROOT);
const RUN = runDir(KEY);
const LOGS = logsDir(KEY);
const AUDIT = auditPath(KEY);
const PID = pidPath(KEY);
const OPS = new Set(['build', 'test', 'run', 'doctor']);

const bootConfig = tryLoadConfig(KEY);
const TRANSPORT = resolveTransport(KEY, { config: bootConfig, socketOverride });
const SOCKET = TRANSPORT.path;

const startedIso = new Date().toISOString();
let busy = false;
let activeChild = null;
let activeLockReleases = [];
let shuttingDown = false;

function logLine(...parts) {
  process.stderr.write(`[dsh-gate] ${new Date().toISOString()} ${parts.join(' ')}\n`);
}

function send(socket, payload) {
  if (!socket || socket.destroyed) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Client gone; the audit record still lands.
  }
}

function audit(entry) {
  try {
    mkdirSync(path.dirname(AUDIT), { recursive: true });
    appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch (error) {
    logLine('audit write failed:', error.message);
  }
}

function statusPayload() {
  let config = null;
  let configError = null;
  try {
    config = loadConfig(KEY);
  } catch (error) {
    configError = error.message;
  }
  return {
    type: 'status',
    v: PROTOCOL_VERSION,
    version: VERSION,
    key: KEY,
    root: ROOT,
    pid: process.pid,
    startedAt: startedIso,
    busy,
    configured: Boolean(config),
    configError,
    configFile: configPath(KEY),
    destination: config?.destination ?? null,
    scopes: config ? scopesOf(config) : [],
    actions: config ? actionsOf(config) : [],
    allowedRoots: config ? allowedWorkspaces(config).map(canonical) : [],
    transport: TRANSPORT,
    socket: SOCKET,
    auditFile: AUDIT,
    logDir: LOGS,
  };
}

async function dispatch(socket, line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send(socket, { type: 'error', code: 'BAD_REQUEST', message: 'request is not JSON' });
    send(socket, { type: 'exit', code: EXIT_CODES.REJECTED });
    socket.end();
    return;
  }
  if (request.v !== PROTOCOL_VERSION) {
    send(socket, { type: 'error', code: 'BAD_VERSION', message: `protocol ${PROTOCOL_VERSION} required` });
    send(socket, { type: 'exit', code: EXIT_CODES.REJECTED });
    socket.end();
    return;
  }
  const op = request.op;
  if (op === 'status') {
    send(socket, statusPayload());
    socket.end();
    return;
  }
  if (!OPS.has(op)) {
    send(socket, { type: 'error', code: 'BAD_OP', message: `unknown op: ${String(op)}` });
    send(socket, { type: 'exit', code: EXIT_CODES.REJECTED });
    socket.end();
    return;
  }
  if (busy) {
    send(socket, { type: 'error', code: 'BUSY', message: 'another dsh-gate request is still running' });
    send(socket, { type: 'exit', code: EXIT_CODES.BUSY });
    socket.end();
    return;
  }
  busy = true;
  try {
    if (op === 'doctor') await runDoctor(socket);
    else await runExecution(socket, request);
  } catch (error) {
    send(socket, { type: 'error', code: 'INTERNAL', message: String(error?.message ?? error) });
    send(socket, { type: 'exit', code: EXIT_CODES.INTERNAL });
  } finally {
    busy = false;
    if (!socket.destroyed) socket.end();
  }
}

function rejectAndExit(socket, request, id, code, message, { exitCode = EXIT_CODES.REJECTED, extra = {} } = {}) {
  const agent = normalizeAgent(request.agent);
  send(socket, { type: 'error', code, message });
  audit({
    id,
    op: request.op,
    scope: request.scope ?? null,
    action: request.action ?? null,
    only: request.only ?? null,
    agent,
    cwd: request.cwd ?? null,
    exit: null,
    error: code,
    durationMs: 0,
    log: null,
    ...extra,
  });
  send(socket, { type: 'exit', code: exitCode, id, durationMs: 0, log: null, audit: AUDIT });
}

function releaseActiveLocks() {
  while (activeLockReleases.length > 0) {
    const release = activeLockReleases.pop();
    try {
      release();
    } catch {
      // Best-effort cleanup.
    }
  }
}

async function runExecution(socket, request) {
  const startedMs = Date.now();
  const id = randomUUID();
  const agent = normalizeAgent(request.agent);
  const reject = (code, message, opts) => rejectAndExit(socket, request, id, code, message, opts);

  let config;
  try {
    config = loadConfig(KEY);
  } catch (error) {
    return reject(error.code ?? 'CONFIG_INVALID', error.message);
  }
  if (canonical(config.root) !== ROOT) {
    return reject('CONFIG_ROOT_MISMATCH', `config root ${config.root} does not match daemon root ${ROOT}`);
  }
  if (typeof request.cwd !== 'string' || !path.isAbsolute(request.cwd)) {
    return reject('CWD_INVALID', 'cwd must be an absolute path');
  }
  const workspace = canonical(request.cwd);
  if (!cwdAllowed(workspace, config)) {
    return reject('CWD_NOT_ALLOWED', `cwd is outside the allowed roots: ${workspace}`);
  }

  const scope =
    request.op === 'test'
      ? typeof request.scope === 'string' && request.scope !== ''
        ? request.scope
        : 'all'
      : null;
  if (request.op === 'test' && scope !== 'all' && !scopesOf(config).includes(scope)) {
    return reject('SCOPE_INVALID', `scope must be all or one of: ${scopesOf(config).join(', ') || '(none)'}`);
  }

  const action =
    request.op === 'run'
      ? typeof request.action === 'string' && request.action.trim() !== ''
        ? request.action.trim()
        : null
      : null;
  if (request.op === 'run' && (!action || !actionsOf(config).includes(action))) {
    return reject(
      'ACTION_INVALID',
      `action must be one of: ${actionsOf(config).join(', ') || '(none configured)'}`,
    );
  }

  const only = normalizeOnly(request.only);
  if (request.only !== undefined && only === null) {
    return reject('ONLY_INVALID', 'only must match [A-Za-z0-9_./:$-]{1,200} and cannot start with "-" or contain ".."');
  }

  let units;
  try {
    units = planUnitsFor(request.op, { config, workspace, scope, action, only });
  } catch (error) {
    return reject(error.code ?? 'CONFIG_INVALID', error.message);
  }

  const totalSteps = units.reduce((sum, unit) => sum + unit.steps.length, 0);
  if (units.length === 0 || totalSteps === 0) {
    return reject(
      'NO_STEPS',
      `no configured steps for op ${request.op}${scope && scope !== 'all' ? ` scope ${scope}` : ''}${action ? ` action ${action}` : ''}`,
    );
  }

  const onlyCheck = validateOnlyForUnits(only, units);
  if (!onlyCheck.ok) {
    return reject(onlyCheck.code, onlyCheck.message);
  }

  for (const unit of units) {
    for (const step of [...unit.preSteps, ...unit.steps]) {
      if (!existsSync(step.workdir)) {
        return reject('WORKDIR_MISSING', `configured workdir does not exist: ${step.workdir}`);
      }
    }
  }

  const uniqueLocks = [];
  const seenLockPaths = new Set();
  try {
    for (const unit of units) {
      if (!unit.lock) continue;
      const lockConfig = normalizeLockConfig(unit.lock, { config, workspace, workdir: unit.workdir, only: null });
      if (lockConfig && !seenLockPaths.has(lockConfig.path)) {
        seenLockPaths.add(lockConfig.path);
        uniqueLocks.push(lockConfig);
      }
    }
  } catch (error) {
    return reject(error.code ?? 'CONFIG_INVALID', error.message);
  }

  const logTag = action ? `${request.op}-${action}` : request.op;
  const logPath = path.join(LOGS, `${new Date().toISOString().replaceAll(':', '-')}-${id.slice(0, 8)}-${logTag}.log`);
  mkdirSync(LOGS, { recursive: true });
  const logStream = createWriteStream(logPath, { flags: 'a' });
  const writeBoth = (text) => {
    logStream.write(text);
    send(socket, { type: 'log', data: text });
  };

  const lockAudit = [];
  let lockFailed = null;
  let lockError = null;

  try {
    for (const lockConfig of uniqueLocks) {
      let outcome;
      try {
        outcome = await acquireLock(lockConfig, {
          meta: { key: KEY, id, op: request.op, scope, action, agent },
          onWait: (lockPath, timeoutMs) => {
            writeBoth(`dsh-gate: waiting for external lock ${lockPath} (timeout ${Math.round(timeoutMs / 1000)}s)\n`);
          },
          isAborted: () => shuttingDown,
        });
      } catch (error) {
        lockError = { path: lockConfig.path, message: String(error?.message ?? error) };
        break;
      }
      if (!outcome.acquired) {
        lockFailed = outcome;
        break;
      }
      if (shuttingDown) {
        outcome.release();
        lockFailed = { ...outcome, acquired: false };
        break;
      }
      activeLockReleases.push(outcome.release);
      lockAudit.push({ path: outcome.path, waitedMs: outcome.waitedMs });
    }

    if (lockError) {
      const msg = `failed to acquire external lock ${lockError.path}: ${lockError.message}`;
      writeBoth(`dsh-gate: LOCK_ERROR: ${msg}\n`);
      await new Promise((resolve) => logStream.end(resolve));
      const durationMs = Date.now() - startedMs;
      send(socket, { type: 'error', code: 'LOCK_ERROR', message: msg });
      send(socket, {
        type: 'exit',
        code: EXIT_CODES.INTERNAL,
        id,
        durationMs,
        log: logPath,
        audit: AUDIT,
      });
      audit({
        id,
        op: request.op,
        scope,
        action,
        only,
        agent,
        cwd: workspace,
        exit: EXIT_CODES.INTERNAL,
        error: 'LOCK_ERROR',
        durationMs,
        log: logPath,
        lock: { path: lockError.path, error: lockError.message },
      });
      return;
    }

    if (lockFailed) {
      const msg = `timed out waiting for external lock ${lockFailed.path} after ${Math.round(lockFailed.waitedMs / 1000)}s`;
      writeBoth(`dsh-gate: LOCK_TIMEOUT: ${msg}\n`);
      await new Promise((resolve) => logStream.end(resolve));
      const durationMs = Date.now() - startedMs;
      send(socket, { type: 'error', code: 'LOCK_TIMEOUT', message: msg });
      send(socket, {
        type: 'exit',
        code: EXIT_CODES.LOCK_TIMEOUT,
        id,
        durationMs,
        log: logPath,
        audit: AUDIT,
      });
      audit({
        id,
        op: request.op,
        scope,
        action,
        only,
        agent,
        cwd: workspace,
        exit: EXIT_CODES.LOCK_TIMEOUT,
        error: 'LOCK_TIMEOUT',
        durationMs,
        log: logPath,
        lock: { path: lockFailed.path, waitedMs: lockFailed.waitedMs, owner: lockFailed.owner },
      });
      return;
    }

    const labelSuffix = `${scope && scope !== 'all' ? ` --scope ${scope}` : ''}${action ? ` ${action}` : ''}${only ? ` (only ${only})` : ''}`;
    writeBoth(`dsh-gate: ${request.op}${labelSuffix} in ${workspace}\n`);

    let exitCode = 0;
    let anyTimedOut = false;
    let totalRetries = 0;
    const stepRecords = [];
    const envKeySet = new Set();

    for (const unit of units) {
      let attempt = 0;
      let unitExit = 0;
      let unitTimedOut = false;

      while (true) {
        unitExit = 0;
        unitTimedOut = false;
        let preStepFailed = false;
        let attemptOutput = '';

        const runPreSteps = attempt === 0 || (unit.retry?.rerunPreSteps ?? true);
        if (runPreSteps) {
          for (const preStep of unit.preSteps) {
            for (const key of preStep.envKeys) envKeySet.add(key);
            writeBoth(`dsh-gate: [pre] ${preStep.label} starting\n`);
            const outcome = await runConfinedStep(preStep, {
              config,
              workspace,
              writeBoth,
              onSpawn: (child) => {
                activeChild = child;
              },
              onDone: () => {
                activeChild = null;
              },
            });
            writeBoth(
              `dsh-gate: [pre] ${preStep.label} exit ${outcome.code}${outcome.timedOut ? ' (timeout)' : ''}\n`,
            );
            stepRecords.push({
              label: preStep.label,
              pre: true,
              attempt: attempt + 1,
              exit: outcome.code,
              timedOut: outcome.timedOut,
              durationMs: outcome.durationMs,
            });
            if (outcome.timedOut) unitTimedOut = true;
            if (outcome.code !== 0) {
              unitExit = outcome.code ?? 1;
              preStepFailed = true;
              break;
            }
          }
        }

        if (!preStepFailed) {
          for (const step of unit.steps) {
            for (const key of step.envKeys) envKeySet.add(key);
            writeBoth(`dsh-gate: ${step.label} starting\n`);
            const outcome = await runConfinedStep(step, {
              config,
              workspace,
              writeBoth,
              onSpawn: (child) => {
                activeChild = child;
              },
              onDone: () => {
                activeChild = null;
              },
            });
            writeBoth(`dsh-gate: ${step.label} exit ${outcome.code}${outcome.timedOut ? ' (timeout)' : ''}\n`);
            attemptOutput += outcome.outputTail;
            stepRecords.push({
              label: step.label,
              attempt: attempt + 1,
              exit: outcome.code,
              timedOut: outcome.timedOut,
              durationMs: outcome.durationMs,
            });
            if (outcome.timedOut) unitTimedOut = true;
            if (outcome.code !== 0) {
              unitExit = outcome.code ?? 1;
              if (unit.stopOnFirstFailure) break;
            }
          }
        }

        if (unitExit === 0) break;

        const canRetry =
          !shuttingDown &&
          unit.retry &&
          attempt < unit.retry.maxRetries &&
          !unitTimedOut &&
          !preStepFailed &&
          unit.retry.matchRegex.test(attemptOutput) &&
          unit.retry.zeroTestsRegex.test(attemptOutput);

        if (!canRetry) break;

        attempt += 1;
        totalRetries += 1;
        writeBoth(
          `dsh-gate: retrying ${unit.name} (${attempt}/${unit.retry.maxRetries}) — matched retry pattern with 0 tests executed\n`,
        );
        if (unit.retry.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, unit.retry.delayMs));
        }
      }

      if (unitTimedOut) anyTimedOut = true;
      if (unitExit !== 0) {
        exitCode = unitExit;
        if (unit.stopOnFirstFailure) break;
      }
    }

    await new Promise((resolve) => logStream.end(resolve));

    const durationMs = Date.now() - startedMs;
    send(socket, { type: 'exit', code: exitCode, id, durationMs, log: logPath, audit: AUDIT });
    audit({
      id,
      op: request.op,
      scope,
      action,
      only,
      agent,
      cwd: workspace,
      exit: exitCode,
      timedOut: anyTimedOut,
      retries: totalRetries,
      envKeys: [...envKeySet].sort(),
      lock: lockAudit.length > 0 ? lockAudit : null,
      durationMs,
      log: logPath,
      steps: stepRecords,
    });
  } finally {
    releaseActiveLocks();
  }
}

function runCmd(argv, timeoutMs) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      });
    });
  });
}

async function runDoctor(socket) {
  const checks = [];
  let config = null;
  try {
    config = loadConfig(KEY);
    checks.push({ name: 'config-file', ok: true, detail: configPath(KEY) });
  } catch (error) {
    checks.push({ name: 'config-file', ok: false, detail: error.message });
  }

  checks.push({
    name: 'transport',
    ok: true,
    detail: `${TRANSPORT.type}:${TRANSPORT.path} (${TRANSPORT.source})`,
  });

  if (config) {
    checks.push({
      name: 'root-match',
      ok: canonical(config.root) === ROOT,
      detail: `${config.root} (daemon: ${ROOT})`,
    });

    const scopes = scopesOf(config);
    const actions = actionsOf(config);
    checks.push({
      name: 'capabilities',
      ok: Boolean(config.steps?.build) || scopes.length > 0 || actions.length > 0,
      detail: `scopes=[${scopes.join(', ')}] actions=[${actions.join(', ')}]`,
    });

    const allUnits = [];
    const planErrors = [];
    try {
      allUnits.push(...planUnitsFor('build', { config, workspace: ROOT, only: null }));
    } catch (error) {
      planErrors.push(`build: ${error.message}`);
    }
    for (const scopeName of scopes) {
      try {
        allUnits.push(...planUnitsFor('test', { config, workspace: ROOT, scope: scopeName, only: null }));
      } catch (error) {
        planErrors.push(`test.${scopeName}: ${error.message}`);
      }
    }
    for (const actionName of actions) {
      try {
        allUnits.push(...planUnitsFor('run', { config, workspace: ROOT, action: actionName, only: null }));
      } catch (error) {
        planErrors.push(`action.${actionName}: ${error.message}`);
      }
    }
    for (const unit of allUnits) {
      if (unit.lock) {
        try {
          normalizeLockConfig(unit.lock, { config, workspace: ROOT, workdir: unit.workdir, only: null });
        } catch (error) {
          planErrors.push(`lock(${unit.name}): ${error.message}`);
        }
      }
    }
    checks.push({
      name: 'plan-validation',
      ok: planErrors.length === 0,
      detail: planErrors.length === 0 ? `${allUnits.length} unit(s) valid` : planErrors.join('; '),
    });

    const allSteps = allUnits.flatMap((unit) => [...unit.preSteps, ...unit.steps]);
    checks.push({ name: 'steps', ok: allSteps.length > 0, detail: `${allSteps.length} configured` });

    const missingWorkdirs = [...new Set(allSteps.map((step) => step.workdir))].filter((dir) => !existsSync(dir));
    checks.push({
      name: 'workdirs',
      ok: missingWorkdirs.length === 0,
      detail: missingWorkdirs.length === 0 ? 'all configured workdirs exist' : `missing: ${missingWorkdirs.join(', ')}`,
    });

    const missingCommands = [];
    const javaHomes = new Set();
    for (const step of allSteps) {
      if (step.env?.JAVA_HOME) javaHomes.add(step.env.JAVA_HOME);
      const first = step.argv[0];
      if (!first) continue;
      const effectivePath = step.env?.PATH ?? process.env.PATH ?? '';
      if (!findExecutable(first, effectivePath, step.workdir)) missingCommands.push(first);
    }
    checks.push({
      name: 'commands',
      ok: missingCommands.length === 0,
      detail:
        missingCommands.length === 0
          ? 'all step programs found'
          : `not found: ${[...new Set(missingCommands)].join(', ')}`,
    });

    if (javaHomes.size > 0) {
      const missingJava = [...javaHomes].filter((home) => !existsSync(path.join(home, 'bin', 'java')));
      checks.push({
        name: 'java-home',
        ok: missingJava.length === 0,
        detail:
          missingJava.length === 0
            ? `verified ${[...javaHomes].join(', ')}`
            : `bin/java not found under: ${missingJava.join(', ')}`,
      });
    }

    const probePath = path.join(os.homedir(), `.dsh-gate-doctor-${randomUUID().slice(0, 8)}`);
    const profile = seatbeltProfile({
      workspace: ROOT,
      derivedData: derivedDataFor(ROOT, config),
      config,
      context: { config, workspace: ROOT, workdir: ROOT, only: null },
    });
    const script = `printf probe > ${JSON.stringify(probePath)} 2>/dev/null && echo WROTE || echo DENIED`;
    const probe = await runCmd(['/usr/bin/sandbox-exec', '-p', profile, '/bin/sh', '-c', script], 20000);
    const leaked = existsSync(probePath);
    if (leaked) rmSync(probePath, { force: true });
    checks.push({
      name: 'write-outside-denied',
      ok: !leaked && probe.stdout.includes('DENIED'),
      detail: leaked ? 'profile allowed a write outside the allow-list' : `sandbox-exec exit ${probe.code}`,
    });

    const simId = /id=([0-9A-Fa-f-]+)/.exec(config.destination ?? '');
    if (simId) {
      const sim = await runCmd(['xcrun', 'simctl', 'list', 'devices', 'available', '--json'], 20000);
      let ok = false;
      let detail = 'xcrun simctl failed';
      if (sim.code === 0) {
        try {
          const devices = Object.values(JSON.parse(sim.stdout).devices ?? {})
            .flat()
            .map((device) => device.udid);
          ok = devices.includes(simId[1]);
          detail = ok ? `simulator ${simId[1]}` : `simulator ${simId[1]} is not available`;
        } catch {
          detail = 'could not parse simctl output';
        }
      }
      checks.push({ name: 'simulator', ok, detail });
    }
  }

  send(socket, { type: 'doctor', version: VERSION, root: ROOT, key: KEY, checks });
  send(socket, { type: 'exit', code: checks.every((check) => check.ok) ? 0 : 1 });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logLine(`received ${signal}; shutting down`);
  try {
    transportServer.server.close();
  } catch {
    // Not listening yet.
  }
  if (activeChild?.pid) killProcessGroup(activeChild);
  releaseActiveLocks();
  transportServer.cleanup();
  rmSync(PID, { force: true });
  setTimeout(() => process.exit(0), 200).unref();
}

mkdirSync(RUN, { recursive: true, mode: 0o700 });

const transportServer = createTransportServer(TRANSPORT, (socket) => {
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) dispatch(socket, line);
    }
  });
  socket.on('error', () => {
    // A dropped client must not take the daemon down.
  });
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
transportServer.server.on('error', (error) => {
  logLine('server error:', error.message);
  process.exit(1);
});
transportServer.listen(() => {
  writeFileSync(PID, `${process.pid}\n`);
  logLine(`v${VERSION} listening on ${TRANSPORT.type}:${SOCKET} (root ${ROOT}, key ${KEY})`);
});
