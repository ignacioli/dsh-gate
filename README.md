# dsh-gate

English | [中文](README.zh.md)

A universal local build, test, and controlled-capability gate for sandboxed AI coding agents on macOS.
Instead of invoking `xcodebuild`, `gradlew`, or other host toolchains directly—or weakening the agent's
own sandbox—the agent calls `dsh-gate`. A per-project daemon outside the agent sandbox executes only
user-owned command templates under a kernel-enforced Seatbelt write boundary and records every run and
rejection in `audit.jsonl`.

> **Unofficial open-source tool.** Originally created to resolve macOS Seatbelt conflicts for the
> DeepSeek Harness (`dsh`), now generalized for any sandboxed coding agent (such as Antigravity `agy`,
> `dsh`, and future agent clients). Not affiliated with DeepSeek or Google.

## Why it exists

Sandboxed coding agents typically restrict file writes to the workspace (and often disable network or
nested sandboxes). Native build toolchains conflict with those restrictions:

- **iOS / macOS (Xcode):** Swift macro plugins apply an inner `sandbox-exec` that fails under any
  outer `(deny file-write*)` profile; simulator tests need `/dev/ptmx` and writes to
  `~/Library/Developer/CoreSimulator`.
- **Android (Gradle):** Builds and unit tests need controlled `JAVA_HOME`, Gradle/Android caches
  (`~/.gradle`, `~/.android`, or custom cache roots), subproject `workdir` (e.g. `android/`), and
  narrow `--tests` filters without granting the agent blanket access to modify host caches or baselines.
- **Future controlled host actions:** Teams often want an agent to trigger specific, auditable local
  tasks (e.g. contract verification, golden generation) with task-specific least-privilege `writeRoots`
  instead of giving the agent broad shell escape hatches.

## What it does (v0.2.0)

- **Universal agent interface:** Any coding agent invokes the same `dsh-gate` CLI (`build`, `test`,
  `run <action>`, `status`, `doctor`, `audit`) over a configurable local Unix socket
  (`transport.path` / `DSH_GATE_SOCKET`) with optional `--agent <name>` audit attribution.
- **Config outside agent write authority:** Command templates, env allowlists, write roots, logs, and
  `audit.jsonl` live in `~/.config/dsh-gate/<project-key>/`, outside the git checkout.
- **Least-privilege capabilities:** Each `build`, `test.<scope>`, or `run <action>` unit can declare
  its own `workdir`, controlled `env` (placeholder-resolved only; audit logs record `envKeys`, never
  values), scoped `writeRoots`, `--only` prefix/regex allowlists, and conditional argv groups such as
  `["--tests", "{only}"]`.
- **Reliability controls:** Optional external `mkdir` atomic lock coordination (`LOCK_TIMEOUT`, exit
  `73`), confined `preSteps`, bounded zero-test retries (only when both a log pattern and a 0-tests
  pattern match; real test failures never retry), and per-step process-group timeouts.
- **Self-check, not acceptance:** `dsh-gate` provides deterministic self-checks for agents; official
  acceptance still runs on the host with standard commands. Interactive emulator/UI inspection belongs
  to each agent's native device tools.

## Install

Requirements: macOS, Node.js 18+, git 2.31+, and the target project toolchain (Xcode and/or Android SDK + JDK).

```sh
git clone <this-repo> dsh-gate
cd dsh-gate
./install.sh --root /path/to/project-checkout                   # iOS (default template)
./install.sh --root /path/to/project --template android         # Android (auto-detects . or android/)
./install.sh --root /path/to/project --template macos           # macOS app
./install.sh --root /path/to/project --socket /tmp/gate-{key}.sock --dry-run
```

`install.sh` copies the runtime to `~/.local/share/dsh-gate` and links `~/.local/bin/dsh-gate`
(`--prefix <dir>` overrides both). Then, from the project checkout or any allowed worktree:

```sh
cd /path/to/project-checkout
dsh-gate doctor
dsh-gate build --agent agy
dsh-gate test --scope unit --only com.example.app.SampleTest
dsh-gate run verify
```

## Self-test

Run the isolated offline test suite from a normal Terminal (no Xcode or Android project required):

```sh
./selftest.sh
```

Or run a live check against an installed project:

```sh
./selftest.sh --root /path/to/project-checkout
```

## Client support status

| Client | Status | Integration approach |
|---|---|---|
| **agy (Antigravity CLI / App)** | **Verified (v0.2.0)** | Prefix-allow `dsh-gate` only (never raw `xcodebuild`/`gradlew`); verified Stages A/B/C (`status`, `doctor` 10/10, `build`, `test --only`, rejections, `audit.jsonl`) |
| **Codex (Codex CLI 0.172.0)** | **Verified (v0.2.0)** | `codex exec -s workspace-write -c sandbox_workspace_write.network_access=true` using default socket; `status`, `build`, `test --only`, and `audit.jsonl` verified (`network_access=false` and rejection paths TBD) |
| **dsh (DeepSeek Harness)** | Verified (compatible) | Direct invocation; v0.1.0 configs remain fully supported |
| **Claude Code / Cursor / others** | Generic interface ready | Universal CLI + configurable socket transport + `--agent` audit tag; see [MANUAL.md](MANUAL.md) section 5 |

## Documentation

- [MANUAL.md](MANUAL.md) — installation, v0.2.0 config schema, Android/iOS guides, client onboarding,
  case study, troubleshooting, and security boundary.
- [DESIGN.md](DESIGN.md) — architecture, capability & least-privilege model, transport/lock/sandbox
  extension points, protocol, and failure modes.
