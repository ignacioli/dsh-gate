// Local transport abstraction for dsh-gate client and daemon.
//
// Keeps socket resolution and connection setup behind one boundary so different
// coding agents with different sandbox path restrictions can configure an
// accessible local socket path (or future local transport) without relaxing the
// daemon's own Seatbelt write boundary.

import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  configError,
  expandHome,
  hasUnresolvedPlaceholder,
  projectDir,
  runDir,
  socketPath as defaultSocketPath,
} from './common.mjs';

function resolveTransportPath(template, key) {
  const replaced = template.replace(/\{([a-zA-Z0-9_:-]+)\}/g, (match, name) => {
    if (name === 'key') return key;
    if (name === 'projectDir') return projectDir(key);
    if (name === 'runDir') return runDir(key);
    if (name === 'home') return os.homedir();
    if (name === 'tmp') return os.tmpdir();
    return match;
  });
  if (hasUnresolvedPlaceholder(replaced)) {
    throw configError(`transport path has an unresolved placeholder: ${template}`);
  }
  return path.resolve(expandHome(replaced));
}

/**
 * Resolve the transport endpoint for a project key.
 * Priority: explicit override > DSH_GATE_SOCKET env > config.transport/socketPath > default.
 */
export function resolveTransport(key, { config = null, socketOverride = null } = {}) {
  const envSocket = process.env.DSH_GATE_SOCKET;
  const explicit =
    (typeof socketOverride === 'string' && socketOverride.trim() !== '' ? socketOverride.trim() : null) ??
    (typeof envSocket === 'string' && envSocket.trim() !== '' ? envSocket.trim() : null);

  if (explicit) {
    return { type: 'unix', path: resolveTransportPath(explicit, key), source: 'override' };
  }

  const rawTransport = config?.transport;
  if (rawTransport && typeof rawTransport === 'object') {
    const type = rawTransport.type ?? 'unix';
    if (type !== 'unix') {
      throw configError(`unsupported transport type: ${type} (supported: unix)`);
    }
    if (typeof rawTransport.path !== 'string' || rawTransport.path.trim() === '') {
      throw configError('transport.path must be a non-empty string');
    }
    return { type: 'unix', path: resolveTransportPath(rawTransport.path.trim(), key), source: 'config' };
  }

  if (typeof config?.socketPath === 'string' && config.socketPath.trim() !== '') {
    return { type: 'unix', path: resolveTransportPath(config.socketPath.trim(), key), source: 'config' };
  }

  return { type: 'unix', path: defaultSocketPath(key), source: 'default' };
}

export function createTransportServer(transport, onConnection) {
  if (transport.type !== 'unix') {
    throw configError(`unsupported transport type: ${transport.type}`);
  }
  mkdirSync(path.dirname(transport.path), { recursive: true, mode: 0o700 });
  rmSync(transport.path, { force: true });
  const server = net.createServer(onConnection);
  return {
    server,
    listen(onListening) {
      server.listen(transport.path, () => {
        chmodSync(transport.path, 0o600);
        if (onListening) onListening();
      });
    },
    cleanup() {
      rmSync(transport.path, { force: true });
    },
  };
}

export function connectTransport(transport) {
  if (transport.type !== 'unix') {
    throw configError(`unsupported transport type: ${transport.type}`);
  }
  return net.connect(transport.path);
}
