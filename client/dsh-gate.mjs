#!/usr/bin/env node
// dsh-gate client — universal sandboxed coding-agent entrypoint for build,
// test, and user-approved local capability actions.
//
// The client resolves the project's PRIMARY checkout through git (so it works
// from any worktree), connects to that project's daemon transport, and streams
// output back. It never supplies argv or env values: command templates live in
// ~/.config/dsh-gate/<key>/config.json, outside the agent-writable checkout.

import { existsSync, readFileSync } from 'node:fs';
import {
  EXIT_CODES,
  GATE_DIR,
  PROTOCOL_VERSION,
  VERSION,
  auditPath,
  configPath,
  gitPrimaryRoot,
  normalizeAgent,
  projectKey,
  tryLoadConfig,
} from '../lib/common.mjs';
import { connectTransport, resolveTransport } from '../lib/transport.mjs';

const HELP = `dsh-gate ${VERSION} — 通用 AI coding agent 沙箱外构建、测试与受控能力门禁

用法（在项目仓库或任意 worktree 内）:
  dsh-gate build [--agent A]                运行配置的构建步骤
  dsh-gate test [--scope S] [--only F]      运行配置的测试步骤
        --scope <name|all>                  默认 all；名称由项目 config.json 定义
        --only <filter>                     过滤单测（受模板占位符与白名单约束）
  dsh-gate run <action> [--only F]          运行 config.json 中声明的受控能力 action
  dsh-gate status                           查看本项目的 daemon 状态与配置
  dsh-gate doctor [--json]                  自检（配置、命令、workdir、env、沙箱边界、工具链）
  dsh-gate audit [--lines N] [--json]       查看审计记录（默认 20 行）
  dsh-gate --version                        输出版本号
  dsh-gate --help

通用选项:
  --agent <name>                            调用方标识（或设 DSH_GATE_AGENT），仅记入审计
  --socket <path>                           覆写本地 socket 路径（或设 DSH_GATE_SOCKET）

退出码: 与目标命令一致；请求被拒 2；非 git 仓库 68；daemon 不可达 69；内部错误 70；外部锁超时 73；daemon 忙 75。

状态目录: ~/.config/dsh-gate/<project-key>/ （可用 DSH_GATE_CONFIG_HOME 覆写）
本项目 config: ${configPath('<project-key>')}
`;

const OPS = new Set(['build', 'test', 'run', 'status', 'doctor', 'audit']);
const args = process.argv.slice(2);

if (args.length === 0 || args.includes('-h') || args.includes('--help') || args[0] === 'help') {
  process.stdout.write(HELP);
  process.exit(0);
}

if (args[0] === '--version' || args[0] === '-V') {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

const op = args[0];
if (!OPS.has(op)) {
  process.stderr.write(`dsh-gate: unknown command: ${op}\n\n${HELP}`);
  process.exit(EXIT_CODES.USAGE);
}

let scope = null;
let action = null;
let only = null;
let agent = process.env.DSH_GATE_AGENT ?? null;
let socketOverride = null;
let jsonOutput = false;
let lines = 20;

let startIndex = 1;
if (op === 'run') {
  if (args[1] && !args[1].startsWith('-')) {
    action = args[1];
    startIndex = 2;
  } else {
    process.stderr.write('dsh-gate: run requires an <action> name\n');
    process.exit(EXIT_CODES.USAGE);
  }
}

function requireOptionValue(flag, index) {
  if (index + 1 >= args.length) {
    process.stderr.write(`dsh-gate: option ${flag} requires a value\n`);
    process.exit(EXIT_CODES.USAGE);
  }
  return args[index + 1];
}

for (let index = startIndex; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--scope') {
    scope = requireOptionValue('--scope', index);
    index += 1;
  } else if (arg.startsWith('--scope=')) scope = arg.slice('--scope='.length);
  else if (arg === '--action') {
    action = requireOptionValue('--action', index);
    index += 1;
  } else if (arg.startsWith('--action=')) action = arg.slice('--action='.length);
  else if (arg === '--only') {
    only = requireOptionValue('--only', index);
    index += 1;
  } else if (arg.startsWith('--only=')) only = arg.slice('--only='.length);
  else if (arg === '--agent') {
    agent = requireOptionValue('--agent', index);
    index += 1;
  } else if (arg.startsWith('--agent=')) agent = arg.slice('--agent='.length);
  else if (arg === '--socket') {
    socketOverride = requireOptionValue('--socket', index);
    index += 1;
  } else if (arg.startsWith('--socket=')) socketOverride = arg.slice('--socket='.length);
  else if (arg === '--lines') {
    lines = Number(requireOptionValue('--lines', index));
    index += 1;
  } else if (arg.startsWith('--lines=')) lines = Number(arg.slice('--lines='.length));
  else if (arg === '--json') jsonOutput = true;
  else {
    process.stderr.write(`dsh-gate: unknown option: ${arg}\n`);
    process.exit(EXIT_CODES.USAGE);
  }
}

const cwd = process.cwd();
const root = gitPrimaryRoot(cwd);
if (!root) {
  process.stderr.write(`dsh-gate: ${cwd} is not inside a git checkout\n`);
  process.exit(EXIT_CODES.NOT_GIT);
}
const key = projectKey(root);
const auditFile = auditPath(key);

if (op === 'audit') {
  if (!existsSync(auditFile)) {
    if (jsonOutput) process.stdout.write('[]\n');
    else process.stdout.write(`dsh-gate: no audit entries yet (${auditFile})\n`);
    process.exit(0);
  }
  const allRows = readFileSync(auditFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  const count = Math.max(0, Number.isFinite(lines) ? Math.floor(lines) : 20);
  const rows = count === 0 ? [] : allRows.slice(-count);
  if (jsonOutput) {
    const parsed = rows.map((row) => {
      try {
        return JSON.parse(row);
      } catch {
        return { raw: row };
      }
    });
    process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
    process.exit(0);
  }
  for (const row of rows) {
    try {
      const entry = JSON.parse(row);
      const target = entry.action ? `:${entry.action}` : entry.scope ? `:${entry.scope}` : '';
      const who = entry.agent ? ` agent=${entry.agent}` : '';
      process.stdout.write(
        `${entry.ts} ${entry.op}${target}${who} exit=${entry.exit} ${Math.round((entry.durationMs ?? 0) / 1000)}s cwd=${entry.cwd ?? '-'} log=${entry.log ?? '-'}\n`,
      );
    } catch {
      process.stdout.write(`${row}\n`);
    }
  }
  process.exit(0);
}

const request = { v: PROTOCOL_VERSION, op, cwd, pid: process.pid };
if (scope) request.scope = scope;
if (action) request.action = action;
if (only !== null) request.only = only;
const cleanAgent = normalizeAgent(agent);
if (cleanAgent) request.agent = cleanAgent;

let transport;
try {
  transport = resolveTransport(key, { config: tryLoadConfig(key), socketOverride });
} catch (error) {
  process.stderr.write(`dsh-gate: ${error.code ?? 'CONFIG_INVALID'}: ${error.message}\n`);
  process.exit(EXIT_CODES.REJECTED);
}
const socket = connectTransport(transport);
let buffer = '';
let sawExit = false;
let exitCode = 0;

function finish(code) {
  process.exitCode = code;
  socket.end();
}

function handleEvent(event) {
  if (event.type === 'log') {
    process.stdout.write(event.data);
    return;
  }
  if (event.type === 'status') {
    process.stdout.write(`${JSON.stringify(event, null, 2)}\n`);
    return;
  }
  if (event.type === 'doctor') {
    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(event, null, 2)}\n`);
      return;
    }
    process.stdout.write(`dsh-gate doctor — ${event.root} (${event.key})\n`);
    for (const check of event.checks ?? []) {
      process.stdout.write(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}\n`);
    }
    return;
  }
  if (event.type === 'error') {
    process.stderr.write(`dsh-gate: ${event.code}: ${event.message}\n`);
    return;
  }
  if (event.type === 'exit') {
    sawExit = true;
    exitCode = typeof event.code === 'number' ? event.code : 1;
    if (!jsonOutput || op === 'build' || op === 'test' || op === 'run') {
      process.stderr.write(`dsh-gate: ${op} exit=${exitCode} duration=${Math.round((event.durationMs ?? 0) / 1000)}s\n`);
      if (event.log) process.stderr.write(`dsh-gate: log ${event.log}\n`);
      if (event.audit) process.stderr.write(`dsh-gate: audit ${event.audit}\n`);
    }
    finish(exitCode);
  }
}

socket.on('error', (error) => {
  process.stderr.write(`dsh-gate: cannot reach the daemon for ${key}\n`);
  process.stderr.write(`dsh-gate: ${error.code ?? error.message} (${transport.type}:${transport.path})\n`);
  process.stderr.write(
    `dsh-gate: one-time install: run install.sh from the dsh-gate source checkout  (see ${GATE_DIR}/MANUAL.md)\n`,
  );
  process.exit(EXIT_CODES.UNREACHABLE);
});

socket.on('connect', () => {
  socket.write(`${JSON.stringify(request)}\n`);
});

socket.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    handleEvent(event);
  }
});

socket.on('end', () => {
  if (!sawExit && op !== 'status' && op !== 'doctor') {
    process.stderr.write('dsh-gate: daemon closed the connection without a result\n');
    process.exit(EXIT_CODES.INTERNAL);
  }
  process.exit(sawExit ? exitCode : 0);
});
