// Shared helpers for the dsh-gate daemon and client.
//
// Layout: runtime code lives in the repository or installed prefix, while every
// mutable project artifact lives under ~/.config/dsh-gate/<project-key>/ (or
// $DSH_GATE_CONFIG_HOME/<project-key>/) — outside the agent-writable checkout.
// Agents can edit repository files; they must not be able to edit the command
// templates the daemon executes or the audit trail.
//
// A "project" is a primary git checkout. Any worktree of that checkout is an
// allowed request cwd when covered by allowedCwdRoots; the client resolves the
// primary root via `git rev-parse --git-common-dir`, so the same command works
// from any worktree.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Tool root directory (checkout root or <prefix>/share/dsh-gate). */
export const GATE_DIR = path.resolve(HERE, '..');
export const VERSION = '0.2.0';
export const PROTOCOL_VERSION = 1;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  REJECTED: 2,
  USAGE: 64,
  NOT_GIT: 68,
  UNREACHABLE: 69,
  INTERNAL: 70,
  LOCK_TIMEOUT: 73,
  BUSY: 75,
});

export function configHome() {
  const override = process.env.DSH_GATE_CONFIG_HOME;
  if (typeof override === 'string' && override.trim() !== '') {
    return path.resolve(expandHome(override.trim()));
  }
  return path.join(os.homedir(), '.config', 'dsh-gate');
}

/** Default config home (kept for backward compatibility). */
export const CONFIG_HOME = configHome();

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_:-]+)\}/g;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const ONLY_RE = /^[A-Za-z0-9_.\/:$-]+$/;
const AGENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 1800000;
const MAX_RETRY_LIMIT = 5;

export function configError(message, code = 'CONFIG_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function expandHome(value) {
  if (typeof value !== 'string') return value;
  if (value === '~') return os.homedir();
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

export function canonical(target) {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** Canonicalize a path even when its leaf does not exist yet (resolves existing ancestor symlinks). */
export function canonicalOrAncestor(target) {
  const abs = path.resolve(target);
  if (existsSync(abs)) return canonical(abs);
  const parts = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    parts.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(canonical(cursor), ...parts);
}

export function isUnder(child, parent) {
  const c = canonicalOrAncestor(child);
  const p = canonical(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** Primary checkout root for `startDir`, or null when it is not a git checkout. */
export function gitPrimaryRoot(startDir) {
  try {
    const out = execFileSync(
      'git',
      ['-C', startDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (!out) return null;
    return canonical(path.dirname(out));
  } catch {
    return null;
  }
}

/** Stable, human-readable key for one primary checkout. */
export function projectKey(root) {
  const base =
    path
      .basename(canonical(root))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';
  const hash = createHash('sha1').update(canonical(root)).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
}

export const projectDir = (key) => path.join(configHome(), key);
export const configPath = (key) => path.join(projectDir(key), 'config.json');
export const runDir = (key) => path.join(projectDir(key), 'run');
export const socketPath = (key) => path.join(runDir(key), 'gate.sock');
export const pidPath = (key) => path.join(runDir(key), 'gate.pid');
export const logsDir = (key) => path.join(projectDir(key), 'logs');
export const auditPath = (key) => path.join(projectDir(key), 'audit.jsonl');

/** Read a project config. Throws with `code` CONFIG_MISSING / CONFIG_INVALID. */
export function loadConfig(key) {
  const file = configPath(key);
  if (!existsSync(file)) {
    throw configError(`missing project config: ${file} (run install.sh)`, 'CONFIG_MISSING');
  }
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (cause) {
    throw configError(`invalid JSON in ${file}: ${cause.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw configError(`config.json must be a JSON object: ${file}`);
  }
  if (typeof config.root !== 'string' || !path.isAbsolute(config.root)) {
    throw configError(`config.json must contain an absolute "root": ${file}`);
  }
  if (!config.steps || typeof config.steps !== 'object' || Array.isArray(config.steps)) {
    throw configError(`config.json must contain "steps": ${file}`);
  }
  return config;
}

/** Best-effort config read for client transport discovery (returns null when unreadable). */
export function tryLoadConfig(key) {
  try {
    return loadConfig(key);
  } catch {
    return null;
  }
}

export function scopesOf(config) {
  const testMap = config?.steps?.test;
  if (!testMap || typeof testMap !== 'object' || Array.isArray(testMap)) return [];
  return Object.keys(testMap);
}

export function actionsMapOf(config) {
  const merged = {};
  if (config?.actions && typeof config.actions === 'object' && !Array.isArray(config.actions)) {
    Object.assign(merged, config.actions);
  }
  if (config?.steps?.actions && typeof config.steps.actions === 'object' && !Array.isArray(config.steps.actions)) {
    Object.assign(merged, config.steps.actions);
  }
  return merged;
}

export function actionsOf(config) {
  return Object.keys(actionsMapOf(config));
}

/** Checkout roots a request may come from (config entries relative to root). */
export function allowedWorkspaces(config) {
  const entries = config.allowedCwdRoots ?? ['.'];
  if (!Array.isArray(entries) || !entries.every((e) => typeof e === 'string' && e.trim() !== '')) {
    throw configError('allowedCwdRoots must be an array of non-empty strings');
  }
  const roots = [];
  for (const entry of entries) {
    const abs = path.isAbsolute(entry) ? entry : path.resolve(config.root, entry);
    if (existsSync(abs)) roots.push(canonical(abs));
  }
  return roots;
}

export function cwdAllowed(cwd, config) {
  return allowedWorkspaces(config).some((root) => isUnder(cwd, root));
}

export function derivedDataFor(workspace, config) {
  const base = expandHome(config.derivedDataRoot ?? '/tmp/dsh-gate');
  const hash = createHash('sha1').update(canonical(workspace)).digest('hex').slice(0, 12);
  return path.join(base, hash);
}

export function normalizeOnly(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 200) return null;
  if (value.startsWith('-') || value.includes('..')) return null;
  return ONLY_RE.test(value) ? value : null;
}

export function normalizeAgent(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return AGENT_RE.test(trimmed) ? trimmed : null;
}

/** Resolve `{placeholder}` tokens in one configured string. */
export function resolveArg(arg, context) {
  const { config, workspace, only, workdir } = context;
  return arg.replace(PLACEHOLDER_RE, (match, name) => {
    if (name === 'workspace') return workspace;
    if (name === 'workdir') return workdir ?? workspace;
    if (name === 'root') return config.root;
    if (name === 'home') return os.homedir();
    if (name === 'tmp') return os.tmpdir();
    if (name === 'project') return config.project ? path.join(workspace, config.project) : match;
    if (name === 'derivedData') return derivedDataFor(workspace, config);
    if (name === 'destination') return config.destination ?? match;
    if (name === 'only') return only ?? '';
    if (name.startsWith('scheme:')) return config.schemes?.[name.slice('scheme:'.length)] ?? match;
    return match;
  });
}

export function hasUnresolvedPlaceholder(value) {
  return /\{[a-zA-Z0-9_:-]+\}/.test(value);
}

/** Resolve a relative workdir inside `workspace`. Rejects absolute paths or escapes. */
export function resolveWorkdir(workspace, rel) {
  if (rel === undefined || rel === null || rel === '' || rel === '.') return canonical(workspace);
  if (typeof rel !== 'string') throw configError('workdir must be a string');
  if (path.isAbsolute(rel)) throw configError(`workdir must be relative to workspace: ${rel}`);
  const resolved = canonicalOrAncestor(path.resolve(workspace, rel));
  if (!isUnder(resolved, workspace)) {
    throw configError(`workdir escapes workspace: ${rel}`);
  }
  return resolved;
}

/**
 * Resolve controlled environment variables declared in config.
 * Only keys declared in config are produced, values are template-resolved,
 * and unresolved placeholders are rejected. Audit logs record keys only.
 */
export function resolveControlledEnv(layers, context) {
  const merged = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (typeof layer !== 'object' || Array.isArray(layer)) {
      throw configError('env must be an object mapping variable names to string templates');
    }
    for (const [key, rawValue] of Object.entries(layer)) {
      if (!ENV_NAME_RE.test(key)) {
        throw configError(`invalid env variable name: ${key}`);
      }
      if (typeof rawValue !== 'string') {
        throw configError(`env.${key} must be a string template`);
      }
      if (rawValue.includes('{only}')) {
        throw configError(`env.${key} cannot use {only} placeholder`);
      }
      const resolved = expandHome(resolveArg(rawValue, context));
      if (hasUnresolvedPlaceholder(resolved)) {
        throw configError(`env.${key} has an unresolved placeholder`);
      }
      merged[key] = resolved;
    }
  }
  return { env: merged, keys: Object.keys(merged).sort() };
}

/**
 * Validate and resolve Seatbelt writeRoots layers.
 * Rejects non-arrays, empty/relative paths, unresolved placeholders, and
 * filesystem root ("/") so a config typo can never collapse `(deny file-write*)`.
 */
export function resolveWriteRoots(layers, context) {
  const out = [];
  for (const layer of layers) {
    if (layer === undefined || layer === null) continue;
    if (!Array.isArray(layer)) {
      throw configError('writeRoots must be an array of absolute paths');
    }
    for (const rawEntry of layer) {
      if (typeof rawEntry !== 'string' || rawEntry.trim() === '') {
        throw configError('writeRoots entries must be non-empty strings');
      }
      const expanded = expandHome(resolveArg(rawEntry.trim(), context));
      if (hasUnresolvedPlaceholder(expanded)) {
        throw configError(`writeRoots entry has an unresolved placeholder: ${rawEntry}`);
      }
      if (!path.isAbsolute(expanded)) {
        throw configError(`writeRoots entry must resolve to an absolute path: ${rawEntry}`);
      }
      const canon = canonicalOrAncestor(expanded);
      if (canon === path.parse(canon).root) {
        throw configError(`writeRoots cannot allow filesystem root: ${rawEntry}`);
      }
      out.push(canon);
    }
  }
  return [...new Set(out)];
}

function argvContainsOnly(rawArgv) {
  if (!Array.isArray(rawArgv)) return false;
  for (const item of rawArgv) {
    if (typeof item === 'string' && item.includes('{only}')) return true;
    if (Array.isArray(item) && item.some((part) => typeof part === 'string' && part.includes('{only}'))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve one step's argv.
 * Supports string elements and conditional array groups such as ["--tests", "{only}"]:
 * if `only` is absent, any string or array group containing `{only}` is dropped as a whole.
 */
export function resolveArgv(rawArgv, context) {
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw configError('step argv must be a non-empty array');
  }
  const out = [];
  for (const item of rawArgv) {
    if (typeof item === 'string') {
      if (item.includes('{only}') && !context.only) continue;
      out.push(resolveArg(item, context));
    } else if (Array.isArray(item)) {
      if (!item.every((part) => typeof part === 'string')) {
        throw configError('conditional argv group must contain only strings');
      }
      const usesOnly = item.some((part) => part.includes('{only}'));
      if (usesOnly && !context.only) continue;
      for (const part of item) out.push(resolveArg(part, context));
    } else {
      throw configError('step argv entries must be strings or string arrays');
    }
  }
  if (out.length === 0) {
    throw configError('step argv resolved to an empty argument list');
  }
  for (const arg of out) {
    if (arg === '') throw configError('step produced an empty argument');
    if (hasUnresolvedPlaceholder(arg)) {
      throw configError(`step has an unresolved placeholder: ${arg}`);
    }
  }
  return out;
}

export function normalizeRetry(rawRetry) {
  if (!rawRetry) return null;
  if (typeof rawRetry !== 'object' || Array.isArray(rawRetry)) {
    throw configError('retry must be an object');
  }
  const maxRetries = Number(rawRetry.maxRetries ?? 0);
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRY_LIMIT) {
    throw configError(`retry.maxRetries must be an integer between 0 and ${MAX_RETRY_LIMIT}`);
  }
  if (maxRetries === 0) return null;
  if (typeof rawRetry.matchLog !== 'string' || rawRetry.matchLog.trim() === '') {
    throw configError('retry.matchLog must be a non-empty regex string');
  }
  if (typeof rawRetry.zeroTestsPattern !== 'string' || rawRetry.zeroTestsPattern.trim() === '') {
    throw configError('retry.zeroTestsPattern must be a non-empty regex string (real test failures must never retry)');
  }
  let matchRegex;
  let zeroTestsRegex;
  try {
    matchRegex = new RegExp(rawRetry.matchLog);
  } catch (error) {
    throw configError(`invalid retry.matchLog regex: ${error.message}`);
  }
  try {
    zeroTestsRegex = new RegExp(rawRetry.zeroTestsPattern);
  } catch (error) {
    throw configError(`invalid retry.zeroTestsPattern regex: ${error.message}`);
  }
  const delayMs = Number(rawRetry.delayMs ?? 1000);
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw configError('retry.delayMs must be a non-negative number');
  }
  return {
    maxRetries,
    matchLog: rawRetry.matchLog,
    zeroTestsPattern: rawRetry.zeroTestsPattern,
    matchRegex,
    zeroTestsRegex,
    delayMs,
    rerunPreSteps: rawRetry.rerunPreSteps !== false,
  };
}

export function normalizeOnlyPolicy(rawPolicy) {
  if (rawPolicy === undefined || rawPolicy === null) return null;
  if (typeof rawPolicy === 'boolean') return { allowed: rawPolicy, prefixes: null, pattern: null, regex: null };
  if (typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
    throw configError('only policy must be a boolean or object');
  }
  const allowed = rawPolicy.allowed !== false;
  let prefixes = null;
  if (rawPolicy.prefixes !== undefined) {
    if (!Array.isArray(rawPolicy.prefixes) || !rawPolicy.prefixes.every((p) => typeof p === 'string' && p.length > 0)) {
      throw configError('only.prefixes must be an array of non-empty strings');
    }
    prefixes = rawPolicy.prefixes;
  }
  let pattern = null;
  let regex = null;
  if (rawPolicy.pattern !== undefined) {
    if (typeof rawPolicy.pattern !== 'string' || rawPolicy.pattern === '') {
      throw configError('only.pattern must be a non-empty regex string');
    }
    try {
      regex = new RegExp(rawPolicy.pattern);
      pattern = rawPolicy.pattern;
    } catch (error) {
      throw configError(`invalid only.pattern regex: ${error.message}`);
    }
  }
  return { allowed, prefixes, pattern, regex };
}

export function validateOnlyForUnits(only, units) {
  if (!only) return { ok: true };
  const supported = units.some((unit) => unit.hasOnlyPlaceholder && unit.onlyPolicy?.allowed !== false);
  if (!supported) {
    return { ok: false, code: 'ONLY_UNSUPPORTED', message: 'selected steps do not accept --only' };
  }
  for (const unit of units) {
    if (!unit.hasOnlyPlaceholder) continue;
    const policy = unit.onlyPolicy;
    if (!policy) continue;
    if (policy.allowed === false) {
      return { ok: false, code: 'ONLY_UNSUPPORTED', message: `${unit.name} does not allow --only` };
    }
    if (policy.prefixes && !policy.prefixes.some((prefix) => only.startsWith(prefix))) {
      return {
        ok: false,
        code: 'ONLY_NOT_ALLOWED',
        message: `--only "${only}" must start with one of: ${policy.prefixes.join(', ')}`,
      };
    }
    if (policy.regex && !policy.regex.test(only)) {
      return {
        ok: false,
        code: 'ONLY_NOT_ALLOWED',
        message: `--only "${only}" does not match the allowed pattern for ${unit.name}`,
      };
    }
  }
  return { ok: true };
}

function normalizeCapabilitySpec(raw, fallbackName) {
  if (Array.isArray(raw)) {
    return {
      name: fallbackName,
      workdir: null,
      env: null,
      writeRoots: [],
      lock: undefined,
      only: null,
      preSteps: [],
      steps: raw,
      retry: null,
      timeoutMs: null,
      stopOnFirstFailure: undefined,
    };
  }
  if (!raw || typeof raw !== 'object') {
    throw configError(`capability "${fallbackName}" must be a step array or an object`);
  }
  if (!Array.isArray(raw.steps)) {
    throw configError(`capability "${fallbackName}" must define a "steps" array`);
  }
  if (raw.preSteps !== undefined && !Array.isArray(raw.preSteps)) {
    throw configError(`capability "${fallbackName}" preSteps must be an array`);
  }
  if (raw.writeRoots !== undefined && !Array.isArray(raw.writeRoots)) {
    throw configError(`capability "${fallbackName}" writeRoots must be an array`);
  }
  return {
    name: fallbackName,
    workdir: raw.workdir ?? null,
    env: raw.env ?? null,
    writeRoots: raw.writeRoots ?? [],
    lock: raw.lock,
    only: raw.only ?? null,
    preSteps: raw.preSteps ?? [],
    steps: raw.steps,
    retry: raw.retry ?? null,
    timeoutMs: raw.timeoutMs ?? null,
    stopOnFirstFailure: raw.stopOnFirstFailure,
  };
}

function defaultTimeoutFor(op, unitName, config) {
  const timeouts = config.timeoutsMs ?? {};
  if (op === 'build') return timeouts.build ?? DEFAULT_TIMEOUT_MS;
  if (op === 'test') return timeouts.test ?? DEFAULT_TIMEOUT_MS;
  if (op === 'run') return timeouts.actions?.[unitName] ?? timeouts.run ?? DEFAULT_TIMEOUT_MS;
  return DEFAULT_TIMEOUT_MS;
}

function resolveStepList(rawSteps, { op, unitSpec, unitWorkdir, config, workspace, only, isPreStep }) {
  const baseTimeout = unitSpec.timeoutMs ?? defaultTimeoutFor(op, unitSpec.name, config);
  return rawSteps.map((rawStep, index) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      throw configError(`step #${index + 1} in "${unitSpec.name}" must be an object`);
    }
    const stepWorkdir = rawStep.workdir !== undefined ? resolveWorkdir(workspace, rawStep.workdir) : unitWorkdir;
    const stepContext = { config, workspace, workdir: stepWorkdir, only: isPreStep ? null : only };
    const argv = resolveArgv(rawStep.argv, stepContext);
    const { env, keys: envKeys } = resolveControlledEnv([config.env, unitSpec.env, rawStep.env], stepContext);
    const stepWriteRoots = resolveWriteRoots([config.writeRoots, unitSpec.writeRoots, rawStep.writeRoots], stepContext);
    const timeoutMs = rawStep.timeoutMs ?? baseTimeout;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw configError(`step "${rawStep.label ?? unitSpec.name}" has invalid timeoutMs`);
    }
    return {
      label: rawStep.label ?? `${unitSpec.name}${isPreStep ? '-pre' : ''}-${index + 1}`,
      argv,
      workdir: stepWorkdir,
      env,
      envKeys,
      writeRoots: stepWriteRoots,
      timeoutMs,
      isPreStep,
    };
  });
}

/**
 * Build execution units for `build`, `test`, or `run`.
 * Preserves per-capability workdir, controlled env, writeRoots, lock, preSteps,
 * retry policy, and --only policy.
 */
export function planUnitsFor(op, context) {
  const { config, workspace, scope, action, only } = context;
  const targets = [];

  if (op === 'build') {
    if (config.steps.build !== undefined) {
      targets.push({ name: 'build', raw: config.steps.build });
    }
  } else if (op === 'test') {
    const allScopes = scopesOf(config);
    const chosen = scope === 'all' || !scope ? allScopes : allScopes.filter((name) => name === scope);
    for (const name of chosen) {
      targets.push({ name, raw: config.steps.test[name] });
    }
  } else if (op === 'run') {
    const actions = actionsMapOf(config);
    if (action && Object.prototype.hasOwnProperty.call(actions, action)) {
      targets.push({ name: action, raw: actions[action] });
    }
  }

  return targets.map(({ name, raw }) => {
    const spec = normalizeCapabilitySpec(raw, name);
    const unitWorkdir = resolveWorkdir(workspace, spec.workdir ?? config.workdir ?? null);
    const unitContext = { config, workspace, workdir: unitWorkdir, only };
    const hasOnlyPlaceholder = spec.steps.some((step) => argvContainsOnly(step?.argv));
    const onlyPolicy = normalizeOnlyPolicy(spec.only ?? config.only);
    const retry = normalizeRetry(spec.retry);
    const { env, keys: envKeys } = resolveControlledEnv([config.env, spec.env], unitContext);
    const preSteps = resolveStepList(spec.preSteps, {
      op,
      unitSpec: spec,
      unitWorkdir,
      config,
      workspace,
      only,
      isPreStep: true,
    });
    const steps = resolveStepList(spec.steps, {
      op,
      unitSpec: spec,
      unitWorkdir,
      config,
      workspace,
      only,
      isPreStep: false,
    });
    const unitWriteRoots = resolveWriteRoots([config.writeRoots, spec.writeRoots], unitContext);
    const effectiveLock = spec.lock === false ? null : (spec.lock ?? config.lock ?? null);
    return {
      name,
      op,
      workdir: unitWorkdir,
      writeRoots: unitWriteRoots,
      env,
      envKeys,
      lock: effectiveLock,
      onlyPolicy,
      hasOnlyPlaceholder,
      retry,
      stopOnFirstFailure: spec.stopOnFirstFailure ?? Boolean(config.testStopOnFirstFailure),
      preSteps,
      steps,
    };
  });
}

/**
 * Backward-compatible step planner returning a flat step list.
 * @returns {Array<{label: string, argv: string[]}>}
 */
export function planFor(op, context) {
  return planUnitsFor(op, context).flatMap((unit) => [
    ...unit.preSteps.map((step) => ({ label: step.label, argv: step.argv })),
    ...unit.steps.map((step) => ({ label: step.label, argv: step.argv })),
  ]);
}

function sbplLiteral(value) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * macOS Seatbelt profile for one confined step.
 *
 * Allow-default + deny-all-writes + explicit allow-list of subpaths. Reads and
 * network stay unrestricted. Any profile carrying `(deny file-write*)` breaks
 * Xcode's nested macro sandbox, so Xcode templates pass
 * `OTHER_SWIFT_FLAGS=-disable-sandbox`; that disables the compiler subprocess
 * sandbox only, not this file boundary.
 */
export function seatbeltProfile({ workspace, derivedData, config, context, writeRoots }) {
  const extra = resolveWriteRoots([writeRoots ?? config?.writeRoots], context);
  const roots = [...new Set([workspace, derivedData, '/tmp', os.tmpdir(), '/dev', ...extra].map(canonicalOrAncestor))];
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${roots.map((root) => `(subpath ${sbplLiteral(root)})`).join(' ')})`,
  ].join(' ');
}

function isExecutableFile(candidate) {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locate an executable the way a shell would, without invoking a shell. */
export function findExecutable(program, envPath = process.env.PATH ?? '', workdir = null) {
  if (program.includes('/')) {
    const candidate = !path.isAbsolute(program) && workdir ? path.resolve(workdir, program) : program;
    return isExecutableFile(candidate) ? candidate : null;
  }
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, program);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}
