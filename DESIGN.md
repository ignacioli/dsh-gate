# dsh-gate Design

English | [中文](DESIGN.zh.md)

> Version 0.2.0 · Unofficial open-source tool.
> Code: repository root · User manual: [MANUAL.md](MANUAL.md)

## 1. Problem and positioning

Sandboxed AI coding agents confine shell commands to workspace writes (and frequently block network
access or nested sandboxes). Native build toolchains conflict with that posture:

- **Xcode / iOS:** Swift macro plugins spawn an inner `sandbox-exec` that fails under any outer
  `(deny file-write*)` profile; simulator tests need `/dev/ptmx` and writes under
  `~/Library/Developer/CoreSimulator`.
- **Gradle / Android:** Projects often live in a subdirectory (`android/`), require pinned JDKs and
  isolated Gradle/Android caches (`JAVA_HOME`, `GRADLE_USER_HOME`, `ANDROID_USER_HOME`), and need
  strict `--tests` filtering without letting the agent modify host caches or approved baselines.
- **Controlled host capabilities beyond build/test:** Agents may need to trigger specific
  deterministic host operations (e.g. contract verification, golden artifact generation) with tighter
  or different write boundaries than normal builds.

**Design principle:** Keep the agent's own sandbox strict and move only the user-approved,
deterministic execution into a small, auditable per-project daemon outside the agent sandbox. Do not
hardcode any specific agent or project into the daemon or built-in templates.

## 2. Goals and non-goals

Goals:

- Work with any sandboxed coding agent (currently focused on `agy` and `dsh`, with clean extension
  points for Codex, Claude Code, Cursor, and custom agents).
- Enforce write boundaries in the macOS kernel (Seatbelt), scoped down to per-capability/per-step
  `writeRoots`.
- Support builds, scoped tests, and arbitrary user-approved `run <action>` capabilities through one
  unified execution model.
- Keep all command templates, env templates, write roots, logs, and `audit.jsonl` outside the
  agent-writable repository (`~/.config/dsh-gate/<key>/`).
- Support external lock coordination, confined `preSteps`, bounded zero-test retries, per-step
  process-group timeouts, and `--only` allowlists.
- Remain small, dependency-free (Node.js standard library only), and verifiable offline via
  `./selftest.sh`.

Non-goals:

- Not a full CI orchestrator (single active execution slot per daemon; no remote runners).
- Not a replacement for host acceptance gates (self-check is not acceptance).
- Not an interactive UI/emulator controller (interactive `adb`, `android layout/screen`, Device Hub,
  and Compose Preview belong to the agent's native device tools).
- No read or network confinement beyond the host user's posture.

## 3. Architecture and extension seams

```
<tool checkout or ~/.local/share/dsh-gate>/
  bin/dsh-gate                 wrapper script
  client/dsh-gate.mjs          universal CLI (build / test / run / status / doctor / audit)
  daemon/dsh-gate-daemon.mjs   per-project daemon (validation, locking, retry, audit)
  lib/common.mjs               project key, config schema, capability planner, env & --only policy
  lib/transport.mjs            pluggable local transport (default: Unix socket, configurable path)
  lib/lock.mjs                 pluggable external lock driver (default: POSIX mkdir atomic lock)
  lib/sandbox.mjs              pluggable sandbox execution driver (default: macOS Seatbelt)
  templates/{ios,macos,android}.json
  test/selftest-suite.mjs      isolated offline test suite

~/.config/dsh-gate/<key>/      user-owned state outside agent write authority
  config.json                  command templates & policies (v1 and v2 supported)
  logs/*.log                   full run logs
  audit.jsonl                  redacted JSONL audit trail
  run/gate.sock, gate.pid      default Unix socket (0600) and PID
```

### Extension points for future agents and capabilities

1. **Transport seam (`lib/transport.mjs`):** All socket path resolution and server/client creation
   go through `resolveTransport`, `createTransportServer`, and `connectTransport`. Agents whose
   sandboxes restrict `~/.config/dsh-gate/` can point `transport.path` + `DSH_GATE_SOCKET` to an
   accessible local socket without modifying daemon security rules. New local transports can be
   added here without touching business logic.
2. **Capability seam (`planUnitsFor` + `dsh-gate run <action>`):** `build`, `test.<scope>`, and
   `actions.<name>` all normalize into the same `ExecutionUnit` structure carrying `workdir`,
   `writeRoots`, `env`, `lock`, `onlyPolicy`, `preSteps`, `steps`, and `retry`. Delegating a new
   privileged operation requires only adding a least-privilege entry under `steps.actions` in the
   user's `config.json`.
3. **Lock seam (`lib/lock.mjs`):** External coordination is isolated behind `normalizeLockConfig`
   and `acquireLock` (default driver: atomic `mkdir` directory lock with `owner.json` metadata and
   explicit `LOCK_TIMEOUT` exit `73`).
4. **Sandbox seam (`lib/sandbox.mjs`):** Profile rendering, process-group timeout termination, and
   bounded log capture live in one driver module, allowing future platform or policy extensions.

## 4. Capability & security model

### 4.1 Path & workdir confinement

- Requests must originate from a canonical `cwd` under `allowedCwdRoots` (`CWD_NOT_ALLOWED`
  otherwise).
- Every `workdir` (top-level, capability-level, or step-level) must be relative to `{workspace}` and
  stay inside `{workspace}` after symlink-aware canonicalization (`CONFIG_INVALID` otherwise).

### 4.2 Controlled environment variables

- Environment variables are declared exclusively in `config.json` (`env` maps at top, capability,
  and step levels, merged in that order).
- Variable names must match `/^[A-Z_][A-Z0-9_]*$/`; values are resolved solely from config templates
  and fixed placeholders (`{workspace}`, `{workdir}`, `{root}`, `{home}`, `{tmp}`, etc.). Using
  `{only}` inside an `env` template is rejected during config validation (`CONFIG_INVALID`).
- Clients cannot pass environment variable names or values.
- `audit.jsonl` records only sorted `envKeys`, never values.

### 4.3 `--only` allowlists and conditional argv groups

- `normalizeOnly` rejects strings longer than 200 chars, leading `-` (preventing flag injection),
  `..`, or characters outside `[A-Za-z0-9_./:$-]`.
- Capabilities can further constrain `--only` via `only: { allowed, prefixes, pattern }`.
- Conditional argv groups (`["--tests", "{only}"]`) drop the entire group when `--only` is absent
  and expand into separate argv entries when present, avoiding dangling flags such as bare `--tests`.

### 4.4 Least-privilege Seatbelt profiles

Each step runs under `/usr/bin/sandbox-exec` with:

```
(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath <workspace>) (subpath <derivedData>)
                   (subpath "/tmp") (subpath <tmpdir>) (subpath "/dev")
                   <top writeRoots...> <capability writeRoots...> <step writeRoots...>)
```

Because `writeRoots` are merged per step, a specialized `run <action>` (for example exporting golden
files) can be granted an extra writable path without exposing that path to `build` or `test`.

### 4.5 Pre-steps, bounded zero-test retries, and step timeouts

- `preSteps` run under the same Seatbelt profile and per-step timeout before `steps`.
- `retry` requires both `matchLog` and `zeroTestsPattern` regexes and caps `maxRetries <= 5`. Retries
  trigger only when a step fails without timing out **and** both regexes match the attempt output.
  Real test failures never retry.
- Each step has its own `timeoutMs`; on expiry, the daemon sends `SIGTERM` to `-child.pid` (the
  entire process group), escalates to `SIGKILL` after 5s, and marks `timedOut: true` in audit.

## 5. Request protocol

Newline-delimited JSON over local Unix socket (`0600`), protocol `v: 1`:

```json
{
  "v": 1,
  "op": "build|test|run|doctor|status",
  "cwd": "/abs/path",
  "pid": 1234,
  "scope": "unit",
  "action": "verify",
  "only": "com.example.app.SampleTest",
  "agent": "agy"
}
```

Response event types: `log`, `status`, `doctor`, `error`, `exit`.
Exit codes: mirrored command code; `2` rejected; `64` usage; `68` not git; `69` unreachable;
`70` internal; `73` `LOCK_TIMEOUT`; `75` `BUSY`.

## 6. Backward compatibility

All v0.1.0 configs (where `steps.build` and `steps.test.<scope>` are plain step arrays and new v0.2.0
fields are absent) continue to work without modification.

## 7. Verification plan and measured record (v0.2.0, 2026-12-01)

### 7.1 End-to-end verification plan

1. **Offline self-test suite (`./selftest.sh`):** Isolated temporary git repository + worktree +
   real `/usr/bin/sandbox-exec` verification covering all v0.2.0 features (Android `workdir`,
   conditional `["--tests", "{only}"]`, controlled `env` + audit redaction, `--only` allowlist,
   `run <action>` least-privilege `writeRoots`, `preSteps` + zero-test retry vs. real-failure
   no-retry, external `mkdir` lock timeout/ownership/rollback, per-step process-group timeout,
   `writeRoots`/`workdir` security guards, custom socket transport, v0.1.0 backward compatibility,
   and zero project-specific strings in code/templates).
2. **Stage A (default agent sandbox baseline):** Run `dsh-gate status`, `test`, and `build` without
   sandbox bypass to observe whether the agent's default sandbox blocks the CLI binary or socket.
3. **Stage B (`agy` prefix-allow smoke):** Allow only the `dsh-gate` entrypoint (never raw
   `xcodebuild`/`gradlew`) and run `status`, `doctor`, filtered `test --scope unit --only ... --agent agy`,
   and `build --agent agy` from a project worktree.
4. **Stage C (negative rejections & audit check):** Trigger `SCOPE_INVALID`, `ONLY_INVALID`, and
   `ACTION_INVALID` with `--agent agy`, and inspect `dsh-gate audit --json` to confirm exit codes,
   `"agent": "agy"` tagging, and redacted `envKeys`.

### 7.2 Measured results

Environment: macOS, Node v26.13.1, git 2.56.0, Xcode iOS Simulator SDK 27.2, `dsh-gate` v0.2.0.

| Stage / Check | Command / Case | Exit | Result |
|---|---|---:|---|
| Offline suite | `./selftest.sh` | `0` | **13/13 PASS** (including real `sandbox-exec` `write-outside-denied`, `env` redaction, lock ownership/rollback, Android `workdir` & conditional `--tests`) |
| Stage A (`agy` default sandbox) | `dsh-gate status` / `test` / `build` (without prefix bypass) | `127` | Blocked by default sandbox: `zsh:1: operation not permitted: dsh-gate` (confirms prefix-allow on `dsh-gate` is required) |
| Stage B (`agy` prefix-allow) | `dsh-gate status` | `0` | `version: "0.2.0"`, worktree resolved to primary checkout key |
| Stage B (`agy` prefix-allow) | `dsh-gate doctor` | `0` | **10/10 PASS** (`config-file`, `transport`, `root-match`, `capabilities`, `plan-validation`, `steps`, `workdirs`, `commands`, `write-outside-denied`, `simulator`) |
| Stage B (`agy` prefix-allow) | `dsh-gate test --scope unit --only <Suite>/<Class> --agent agy` | `0` | `Executed 2 tests, with 0 failures`, `** TEST SUCCEEDED **` (41s) |
| Stage B (`agy` prefix-allow) | `dsh-gate build --agent agy` | `0` | `** TEST BUILD SUCCEEDED **` (2s incremental) |
| Stage C (rejections) | `test --scope __invalid__`, `test --only -evil`, `run __unknown__` | `2` | Rejected as `SCOPE_INVALID`, `ONLY_INVALID`, `ACTION_INVALID` |
| Stage C (audit) | `dsh-gate audit --lines 6 --json` | `0` | All Stage B runs and Stage C rejections recorded with `"agent": "agy"`, `steps`, `durationMs`, and `envKeys` |

> Note: Real-project Android Gradle smoke on a live Android config and full Codex multi-command
> smoke remain tracked for post-reinstall project onboarding; Android `workdir`, `env`,
> `java-home`, conditional `["--tests", "{only}"]`, and `--only` prefix allowlists are verified in
> `./selftest.sh`.
