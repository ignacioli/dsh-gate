# dsh-gate 设计文档

[English](DESIGN.md) | 中文

> 版本 0.2.0 · 非官方开源工具。
> 代码：仓库根目录 · 使用手册：[MANUAL.zh.md](MANUAL.zh.md)

## 1. 问题背景与定位

受沙箱约束的 AI coding agent 通常将命令限制为仅允许工作区内写文件（且常默认断网或禁止嵌套沙箱）。本地原生构建工具链会与之发生结构性冲突：

- **Xcode / iOS**：Swift 宏插件会启用内层 `sandbox-exec`，在任何包含 `(deny file-write*)` 的外层沙箱下都会失败；模拟器测试需要 `/dev/ptmx` 与 `~/Library/Developer/CoreSimulator` 写权限。
- **Gradle / Android**：项目常位于子目录（如 `android/`），需要固定的 JDK 与隔离的 Gradle/Android 缓存（`JAVA_HOME`、`GRADLE_USER_HOME`、`ANDROID_USER_HOME`）以及受控 `--tests` 过滤，同时不应让 agent 随意修改宿主缓存或已批准的 baseline。
- **构建/测试之外的受控宿主能力**：团队常希望 agent 能触发特定且确定性的本地任务（如契约校验、golden 文件生成），并为其授予不同于普通构建的最小写权限，而不是开放宽泛的命令执行权限。

**核心原则**：保持 agent 自身沙箱严格不变，仅把用户明确批准的、确定性的执行动作移到沙箱外一个轻量、可审计的项目级 daemon 中。Daemon 代码与内置模板绝不绑定特定 agent 或特定业务项目。

## 2. 目标与非目标

目标：

- 适配任意受沙箱约束的 coding agent（当前以 `agy` 与 `dsh` 为主，为 Codex、Claude Code、Cursor 及自定义 agent 预留清晰扩展接口）。
- 通过 macOS 内核（Seatbelt）强制写边界，并将 `writeRoots` 细化到能力/步骤级最小权限。
- 用一套统一执行模型同时承载 `build`、`test --scope` 与通用 `run <action>` 能力。
- 将命令模板、环境变量模板、写路径白名单、日志与 `audit.jsonl` 全部放在 agent 不可写的 `~/.config/dsh-gate/<key>/` 目录下。
- 支持外部原子锁协调、受控 `preSteps`、0 测试执行有限重跑、每步进程组硬时限以及 `--only` 白名单。
- 保持代码精简、零第三方依赖（仅用 Node.js 标准库），并可通过 `./selftest.sh` 完整离线自测。

非目标：

- 不做完整 CI 调度系统（单 daemon 单并发执行槽，无远程 runner）。
- 不替代宿主正式验收门禁（自查不是验收）。
- 不接管交互式模拟器与 UI 调试（`adb`、`android layout/screen`、Device Hub、Compose Preview 交由各 agent 原生设备能力处理）。
- 不限制读权限或网络访问。

## 3. 架构与扩展接口

```
<源码目录 或 ~/.local/share/dsh-gate>/
  bin/dsh-gate                 入口包装脚本
  client/dsh-gate.mjs          通用 CLI（build / test / run / status / doctor / audit）
  daemon/dsh-gate-daemon.mjs   项目级 daemon（校验、外部锁、重跑、审计）
  lib/common.mjs               项目 key、配置解析、能力规划、受控 env 与 --only 策略
  lib/transport.mjs            可插拔本地传输层（默认 Unix socket，支持可配置路径）
  lib/lock.mjs                 可插拔外部锁驱动（默认 POSIX mkdir 原子锁）
  lib/sandbox.mjs              可插拔沙箱执行驱动（默认 macOS Seatbelt）
  templates/{ios,macos,android}.json
  test/selftest-suite.mjs      隔离离线自测套件

~/.config/dsh-gate/<key>/      用户持有的状态目录（在 agent 写权限之外）
  config.json                  命令模板与策略（兼容 v1 与 v2）
  logs/*.log                   完整运行日志
  audit.jsonl                  脱敏 JSONL 审计日志
  run/gate.sock, gate.pid      默认 Unix socket（0600）与 PID
```

### 面向更多 Agent 与更多权限的四个扩展点

1. **传输层扩展点（`lib/transport.mjs`）**：所有 socket 路径解析与服务端/客户端建连统一经过 `resolveTransport`、`createTransportServer`、`connectTransport`。若某 agent 沙箱限制访问 `~/.config/dsh-gate/`，只需配置 `transport.path` 与 `DSH_GATE_SOCKET` 到可达路径，无需放宽 daemon 写边界；未来新增其他本地传输也不影响业务层。
2. **能力模型扩展点（`planUnitsFor` + `dsh-gate run <action>`）**：`build`、`test.<scope>` 与 `actions.<name>` 统一归一化为 `ExecutionUnit`，各自携带独立的 `workdir`、`writeRoots`、`env`、`lock`、`onlyPolicy`、`preSteps`、`steps` 和 `retry`。后续每代理一项新权限，只需在用户 `config.json` 的 `steps.actions` 中声明最小权限条目，无需改动代码。
3. **外部锁扩展点（`lib/lock.mjs`）**：通过 `normalizeLockConfig` 与 `acquireLock` 封装外部锁协调（默认 POSIX `mkdir` 原子目录锁，附带 `owner.json` 元数据与明确的 `LOCK_TIMEOUT` 退出码 `73`）。
4. **沙箱驱动扩展点（`lib/sandbox.mjs`）**：将 profile 生成、进程组超时查杀与受限日志缓冲隔离在独立驱动层，便于后续扩展新策略或平台适配。

## 4. 能力与安全模型

### 4.1 路径与 `workdir` 约束

- 请求 `cwd` 规范化后必须落在 `allowedCwdRoots` 之下，否则返回 `CWD_NOT_ALLOWED`。
- 所有 `workdir`（顶层 / 能力级 / 步骤级）必须为相对 `{workspace}` 的路径，且经符号链接感知规范化后仍在 `{workspace}` 内，否则拒绝（`CONFIG_INVALID`）。

### 4.2 受控环境变量

- 环境变量只能在 `config.json` 中声明（顶层 -> 能力级 -> 步骤级逐层合并）。
- 变量名必须匹配 `/^[A-Z_][A-Z0-9_]*$/`，值仅由配置模板与固定占位符解析生成；`env` 模板中禁止使用 `{only}`，否则在配置校验阶段直接报 `CONFIG_INVALID`。
- 客户端不可传入任何环境变量名或值。
- `audit.jsonl` 只记录排序后的 `envKeys`，绝不记录变量值。

### 4.3 `--only` 白名单与条件参数组

- `normalizeOnly` 拒绝长度超过 200、以 `-` 开头（防选项注入）、包含 `..` 或含 `[A-Za-z0-9_./:$-]` 之外字符的输入。
- 每个能力可通过 `only: { allowed, prefixes, pattern }` 进一步收紧允许的过滤形态。
- 条件参数组（如 `["--tests", "{only}"]`）在未传 `--only` 时整组丢弃，传入时展开为两个独立 argv 元素，彻底避免残留孤立 `--tests`。

### 4.4 最小权限 Seatbelt Profile

每一步均通过 `/usr/bin/sandbox-exec` 启动：

```
(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath <workspace>) (subpath <derivedData>)
                   (subpath "/tmp") (subpath <tmpdir>) (subpath "/dev")
                   <顶层 writeRoots...> <能力级 writeRoots...> <步骤级 writeRoots...>)
```

由于 `writeRoots` 按步骤动态合并，某个专用 `run <action>`（例如生成契约 golden 文件）可以单独获得额外写路径，而不会把该路径暴露给普通 `build` 或 `test`。

### 4.5 前置步骤、有限重跑与单步硬时限

- `preSteps` 在主步骤之前运行，受同样的 Seatbelt 写边界和单步超时限制。
- `retry` 强制同时配置 `matchLog` 与 `zeroTestsPattern`，且 `maxRetries <= 5`。仅在步骤失败、未超时且**同时命中**日志模式与 0 测试执行模式时重跑；真实测试失败绝不重跑。
- 每步独立 `timeoutMs`；超时后向 `-child.pid`（整个进程组）发送 `SIGTERM`，5 秒后升级 `SIGKILL`，并在审计中标记 `timedOut: true`。

## 5. 请求协议

基于本地 Unix socket（0600）的按行 JSON 协议（`v: 1`）：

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

响应事件类型：`log`、`status`、`doctor`、`error`、`exit`。
退出码：透传目标命令退出码；`2` 请求被拒；`64` 参数错误；`68` 非 git 仓库；`69` daemon 不可达；`70` 内部错误；`73` 外部锁超时；`75` daemon 忙。

## 6. 向后兼容性

所有 v0.1.0 配置文件（`steps.build` 与 `steps.test.<scope>` 为简单步骤数组、无 v0.2.0 新增字段）均无需修改即可直接运行。

## 7. 端到端测试方案与实测记录（v0.2.0，2026-12-01）

### 7.1 端到端测试方案

1. **离线自测套件（`./selftest.sh`）**：使用隔离临时 git 仓库 + worktree + 真实 `/usr/bin/sandbox-exec` 覆盖全部 v0.2.0 能力（Android `workdir`、条件参数组 `["--tests", "{only}"]`、受控 `env` 与审计脱敏、`--only` 白名单、`run <action>` 最小权限 `writeRoots`、`preSteps` + 0 测试重跑与真实失败不重跑、外部 `mkdir` 锁超时/归属/回滚、每步进程组超时、`writeRoots`/`workdir` 安全护栏、自定义 socket 传输、v0.1.0 向后兼容，以及源码/模板零项目硬编码扫描）。
2. **阶段 A（Agent 默认沙箱基线探测）**：在不绕过沙箱的前提下直接执行 `dsh-gate status` / `test` / `build`，确认默认沙箱是否拦截 CLI 入口或 socket。
3. **阶段 B（`agy` 命令前缀级放行冒烟）**：仅放行 `dsh-gate` 单一入口（绝不放行原始 `xcodebuild`/`gradlew`），在真实项目 worktree 内依次运行 `status`、`doctor`、带 `--only` 的 `test --scope unit --agent agy` 与 `build --agent agy`。
4. **阶段 C（负向拒绝与审计核验）**：带 `--agent agy` 触发 `SCOPE_INVALID`、`ONLY_INVALID`、`ACTION_INVALID`，并检查 `dsh-gate audit --json` 确认退出码、`"agent": "agy"` 标识与 `envKeys` 脱敏。

### 7.2 实测结果

测试环境：macOS、Node v26.13.1、git 2.56.0、Xcode iOS Simulator SDK 27.2、`dsh-gate` v0.2.0。
运行时版本说明：以下客户端实机冒烟使用的 daemon 均来自 `704b4cd` 安装的运行时；`--version` / `-V` 提交（`dc1c98a`）在冒烟之后追加，需重新执行 `install.sh` 后生效。

| 客户端 / 阶段 | 配置与命令 | 退出码 | 实测结果 |
|---|---|---:|---|
| 离线自测 | `./selftest.sh` | `0` | **13/13 PASS**（真实 `sandbox-exec` `write-outside-denied`、`env` 脱敏、外部锁归属/回滚、Android `workdir` 与条件 `--tests`） |
| **宿主直接调用** | 在 `<consumer repo>` 直接运行 `status` / `doctor` / `build` / `test` | `0` | `version: "0.2.0"`，`doctor` **10/10 通过**（含 `write-outside-denied`），`build` 与 `test` 通过 |
| **Codex**（`Codex CLI 0.172.0`） | `codex exec -s workspace-write -c sandbox_workspace_write.network_access=true`，默认 socket `~/.config/dsh-gate/<key>/run/gate.sock`：`status`、`test --scope unit --only <one test class> --agent codex`、`build --agent codex` | `0` | `status` `configured: true`；`test` 2 个测试 / 0 失败 / `TEST SUCCEEDED`（20s）；`build` 增量 2s；`audit.jsonl` 新增 2 条（`"agent": "codex"`、`exit: 0`、`envKeys: []`）；工作区 0 文件改动。未测项：`network_access=false`（拒绝路径见 2026-12-02/03 一行） |
| **Agy — 阶段 A** | 默认沙箱（`BypassSandbox: false`）：`status` / `test` / `build` | `127` | 必然拦截：`zsh:1: operation not permitted: dsh-gate`（请求未到达 daemon） |
| **Agy — 阶段 B** | 仅对 `dsh-gate` 前缀 Always Allow（不放行 `xcodebuild`/`gradlew`）：`status`、`doctor`、`test --scope unit --only <one test class> --agent agy`、`build --agent agy` | `0` | `status` `version: "0.2.0"`；`doctor` **10/10 通过**（含 `write-outside-denied`）；`test` 2 个测试 / 0 失败 / `TEST SUCCEEDED`（41s）；`build` 增量 2s（`TEST BUILD SUCCEEDED`） |
| **Agy — 阶段 C** | 仅对 `dsh-gate` 前缀 Always Allow：`test --scope __invalid__`、`test --only -evil`、`run __unknown__`（均带 `--agent agy`） | `2` | 分别以 `SCOPE_INVALID`、`ONLY_INVALID`、`ACTION_INVALID` 被拒。审计共 5 条 `"agent": "agy"`：2 条成功记录含 `"envKeys": []`，3 条被拒记录不含 `envKeys`（执行前即被拒） |
| **Codex — 边界与失败**（2026-12-02/03） | `codex exec -s workspace-write`，不用 `--full-auto` 或 bypass 参数；探针放 `~` | `2` / `65` / `1` / `75` | `--only` / `--scope` 带元字符被拒（`ONLY_INVALID`、`SCOPE_INVALID`）；客户端 env 被忽略；改坏的断言在 iOS 返回 `65`、Android 返回 `1`，带测试名和行号；写 `~`、`~/.config/dsh-gate/` 以及 `;` / `$(…)` 写入被 Codex 沙箱拦住；宿主占用时返回 `75`，等待重试的包装脚本随后完成（10/10） |
| **Agy CLI headless**（agy 1.5.22，2026-12-03） | `agy --mode accept-edits --sandbox --settings '{"permissions":{"allow":["command(dsh-gate)"]}}' -p …`，`dsh-gate` 以 `BypassSandbox: true` 运行，工作区为 `<consumer repo>` 的临时 worktree | `0` / `1` / `2` / `75` | Android 测试 `0`，不存在的类 `1`，Android 构建 `0`，iOS 单测 `0`（2 个）；`ONLY_NOT_ALLOWED` `2`；忙时 `75`。被拒：`touch ~/…`、`;` / `&&` / `$(…)` 拼接（沙箱内外）、直接 `gradlew` / `xcodebuild`、文件写入工具写 `~`、主仓库 `.git/hooks`、`~/.config/dsh-gate/`。不写 `--mode`（即 `auto`）时，沙箱外 `touch ~/…` 和 `dsh-gate …; touch ~/…` 被放行并执行，见 MANUAL 5.1 |

> 说明：真实 Android Gradle 项目的线上配置冒烟待项目接入时补充；Android 的 `workdir`、`env`、`java-home`、条件参数组 `["--tests", "{only}"]` 与 `--only` 前缀白名单已在 `./selftest.sh` 中端到端验证通过。
