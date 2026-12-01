// Sandbox execution driver for dsh-gate.
//
// Default driver: macOS Seatbelt (`/usr/bin/sandbox-exec`).
// Isolates profile generation, process-group timeout enforcement, and log
// capture so additional platforms or sandbox strategies can plug in cleanly.

import { spawn } from 'node:child_process';
import { derivedDataFor, seatbeltProfile } from './common.mjs';

const LOG_TAIL_LIMIT = 256 * 1024;

export function killProcessGroup(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }, 5000).unref();
}

export function buildStepEnv(step) {
  return { ...process.env, ...(step.env ?? {}) };
}

/**
 * Run one resolved step inside the configured sandbox driver.
 * Captures a bounded tail of stdout/stderr so retry rules can inspect output
 * without unbounded memory growth.
 */
export function runConfinedStep(step, { config, workspace, writeBoth, onSpawn, onDone }) {
  return new Promise((resolve) => {
    const context = { config, workspace, workdir: step.workdir, only: null };
    const profile = seatbeltProfile({
      workspace,
      derivedData: derivedDataFor(workspace, config),
      config,
      context,
      writeRoots: step.writeRoots,
    });
    const timeoutMs = step.timeoutMs;
    const startedMs = Date.now();
    let timedOut = false;
    let outputTail = '';
    let child;

    try {
      child = spawn('/usr/bin/sandbox-exec', ['-p', profile, ...step.argv], {
        cwd: step.workdir,
        env: buildStepEnv(step),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      writeBoth(`dsh-gate: failed to spawn sandbox-exec: ${error.message}\n`);
      return resolve({ code: 1, timedOut: false, durationMs: Date.now() - startedMs, outputTail });
    }

    if (onSpawn) onSpawn(child);

    const timer = setTimeout(() => {
      timedOut = true;
      writeBoth(`dsh-gate: ${step.label} timed out after ${Math.round(timeoutMs / 1000)}s; stopping process group\n`);
      killProcessGroup(child);
    }, timeoutMs);

    const onChunk = (chunk) => {
      const text = chunk.toString('utf8');
      writeBoth(text);
      outputTail += text;
      if (outputTail.length > LOG_TAIL_LIMIT) {
        outputTail = outputTail.slice(outputTail.length - LOG_TAIL_LIMIT);
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('error', (error) => {
      clearTimeout(timer);
      if (onDone) onDone(child);
      writeBoth(`dsh-gate: ${step.label} failed to start: ${error.message}\n`);
      resolve({ code: 1, timedOut: false, durationMs: Date.now() - startedMs, outputTail });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (onDone) onDone(child);
      if (signal && !timedOut) writeBoth(`dsh-gate: ${step.label} terminated by ${signal}\n`);
      resolve({ code: code ?? 1, timedOut, durationMs: Date.now() - startedMs, outputTail });
    });
  });
}
