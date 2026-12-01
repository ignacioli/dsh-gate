// Optional external lock coordination (disabled unless configured).
//
// Default driver: POSIX atomic `mkdir` directory lock, compatible with shell
// host gates that coordinate on a shared lock directory.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalOrAncestor, configError, expandHome, hasUnresolvedPlaceholder, resolveArg } from './common.mjs';

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_POLL_MS = 500;

export function normalizeLockConfig(rawLock, context) {
  if (!rawLock) return null;
  if (typeof rawLock !== 'object' || Array.isArray(rawLock)) {
    throw configError('lock must be an object or false');
  }
  const type = rawLock.type ?? 'mkdir';
  if (type !== 'mkdir') {
    throw configError(`unsupported lock type: ${type} (supported: mkdir)`);
  }
  if (typeof rawLock.path !== 'string' || rawLock.path.trim() === '') {
    throw configError('lock.path must be a non-empty string');
  }
  const resolved = expandHome(resolveArg(rawLock.path.trim(), context));
  if (hasUnresolvedPlaceholder(resolved)) {
    throw configError(`lock.path has an unresolved placeholder: ${resolved}`);
  }
  if (!path.isAbsolute(resolved)) {
    throw configError(`lock.path must resolve to an absolute path: ${resolved}`);
  }
  const canon = canonicalOrAncestor(resolved);
  if (canon === path.parse(canon).root) {
    throw configError(`lock.path cannot be filesystem root: ${resolved}`);
  }
  const timeoutMs = Number(rawLock.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw configError('lock.timeoutMs must be a non-negative number');
  }
  const pollMs = Number(rawLock.pollMs ?? DEFAULT_POLL_MS);
  if (!Number.isFinite(pollMs) || pollMs < 10) {
    throw configError('lock.pollMs must be a number >= 10');
  }
  const staleMs = rawLock.staleMs === undefined || rawLock.staleMs === null ? null : Number(rawLock.staleMs);
  if (staleMs !== null && (!Number.isFinite(staleMs) || staleMs <= 0)) {
    throw configError('lock.staleMs must be a positive number');
  }
  return { type, path: resolved, timeoutMs, pollMs, staleMs };
}

function tryReadOwner(lockPath) {
  const ownerFile = path.join(lockPath, 'owner.json');
  try {
    return JSON.parse(readFileSync(ownerFile, 'utf8'));
  } catch {
    return null;
  }
}

function isPidDead(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/**
 * Only break a stale lock when:
 *   1. `staleMs` is configured,
 *   2. `owner.json` exists with a valid integer `pid`,
 *   3. that `pid` is confirmed dead on this host (`ESRCH`), AND
 *   4. the lock directory mtime is older than `staleMs`.
 * Locks without `owner.json` (e.g. bash `mkdir` locks) are NEVER broken.
 */
function maybeBreakStaleLock(lockConfig) {
  if (!lockConfig.staleMs) return false;
  const owner = tryReadOwner(lockConfig.path);
  if (!owner || !isPidDead(owner.pid)) return false;
  try {
    const info = statSync(lockConfig.path);
    if (Date.now() - info.mtimeMs < lockConfig.staleMs) return false;
    rmSync(lockConfig.path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire the configured external lock, polling until `timeoutMs`.
 * Returns `{ acquired: true, release, waitedMs, path }` or `{ acquired: false, waitedMs, path, owner }`.
 */
export async function acquireLock(
  lockConfig,
  { meta = {}, onWait = null, isAborted = () => false, writeOwner = writeFileSync } = {},
) {
  const startedMs = Date.now();
  mkdirSync(path.dirname(lockConfig.path), { recursive: true });
  let notifiedWait = false;

  while (true) {
    if (isAborted()) {
      return {
        acquired: false,
        path: lockConfig.path,
        waitedMs: Date.now() - startedMs,
        owner: existsSync(lockConfig.path) ? tryReadOwner(lockConfig.path) : null,
      };
    }

    try {
      mkdirSync(lockConfig.path);
      const token = randomUUID();
      const ownerPayload = {
        token,
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
        ...meta,
      };
      try {
        writeOwner(path.join(lockConfig.path, 'owner.json'), `${JSON.stringify(ownerPayload)}\n`);
      } catch (writeError) {
        try {
          rmSync(lockConfig.path, { recursive: true, force: true });
        } catch {
          // Best-effort rollback of the lock directory we just created.
        }
        throw writeError;
      }
      let released = false;
      return {
        acquired: true,
        path: lockConfig.path,
        waitedMs: Date.now() - startedMs,
        release() {
          if (released) return;
          released = true;
          try {
            const currentOwner = tryReadOwner(lockConfig.path);
            if (!currentOwner || currentOwner.token !== token) {
              return;
            }
            rmSync(lockConfig.path, { recursive: true, force: true });
          } catch {
            // Already removed.
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    if (maybeBreakStaleLock(lockConfig)) continue;

    const elapsed = Date.now() - startedMs;
    if (isAborted() || elapsed >= lockConfig.timeoutMs) {
      return {
        acquired: false,
        path: lockConfig.path,
        waitedMs: elapsed,
        owner: existsSync(lockConfig.path) ? tryReadOwner(lockConfig.path) : null,
      };
    }

    if (!notifiedWait && onWait) {
      notifiedWait = true;
      onWait(lockConfig.path, lockConfig.timeoutMs);
    }

    const remaining = Math.max(0, lockConfig.timeoutMs - elapsed);
    const delay = Math.min(lockConfig.pollMs, remaining);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
