# dsh-gate

[English](README.md) | 中文

面向 macOS 上受沙箱约束的 AI coding agent 的通用本地构建、测试与受控能力门禁。
Agent 不再直接调用 `xcodebuild`、`gradlew` 或其他宿主工具链，也不需要放宽自身沙箱，而是统一调用 `dsh-gate`。沙箱外的项目级 daemon 仅执行用户持有的固定命令模板，通过内核级 Seatbelt 限制写入边界，并将每次执行与拒绝记录到 `audit.jsonl`。

> **非官方开源工具。** 最初用于解决 DeepSeek Harness（`dsh`）在 macOS 下的 Seatbelt 冲突，现已通用化以支持任意受沙箱约束的 coding agent（如 Antigravity `agy`、`dsh` 及后续接入的其他 agent）。与 DeepSeek 或 Google 无任何隶属关系。

## 为什么需要它

受沙箱约束的 coding agent 通常将写入限制在工作区内部（且常伴随断网或禁止嵌套沙箱），而本地原生工具链会与之冲突：

- **iOS / macOS（Xcode）**：Swift 宏插件会施加内层 `sandbox-exec`，在任何包含 `(deny file-write*)` 的外层沙箱下都会失败；模拟器测试需要 `/dev/ptmx` 与 `~/Library/Developer/CoreSimulator` 写权限。
- **Android（Gradle）**：构建与单测需要受控 `JAVA_HOME`、Gradle/Android 缓存目录（`~/.gradle`、`~/.android` 或项目独立缓存）、子目录 `workdir`（如 `android/`）以及受白名单约束的 `--tests` 过滤，同时不应放权让 agent 随意修改宿主缓存或基线文件。
- **后续更多受控宿主权限**：团队常希望 agent 能触发特定且可审计的本地操作（例如契约校验、golden 生成），并通过按能力隔离的最小 `writeRoots` 控制边界，而不是开放宽泛的 shell 逃逸口。

## 核心能力（v0.2.0）

- **通用 Agent 接口**：所有 coding agent 复用同一套 `dsh-gate` CLI（`build`、`test`、`run <action>`、`status`、`doctor`、`audit`），支持可配置本地 Unix socket（`transport.path` / `DSH_GATE_SOCKET`）与可选 `--agent <name>` 审计来源标识。
- **配置位于 Agent 写权限之外**：命令模板、环境变量白名单、写路径白名单、日志与 `audit.jsonl` 均存于 `~/.config/dsh-gate/<project-key>/`，不在项目仓库内。
- **最小权限能力模型**：每个 `build`、`test.<scope>` 与 `run <action>` 单元均可独立声明 `workdir`、受控 `env`（仅由占位符模板生成；审计只记 `envKeys`，绝不记值）、局部 `writeRoots`、`--only` 前缀/正则白名单，以及条件参数组（如 `["--tests", "{only}"]`）。
- **可靠性保障**：可选外部 `mkdir` 原子锁协调（超时退出码 `73` / `LOCK_TIMEOUT`）、受 Seatbelt 约束的前置步骤（`preSteps`）、有限重跑（仅当同时命中日志模式且 0 条测试执行时触发，真实测试失败绝不重跑）以及每步独立进程组硬时限。
- **自查而非正式验收**：`dsh-gate` 用于 agent 的确定性构建与测试自查；正式验收仍由宿主使用标准命令执行。交互式模拟器调试、UI 感知与预览交由各 agent 自带的设备工具完成。

## 安装

环境要求：macOS、Node.js 18+、git 2.31+，以及目标项目所需工具链（Xcode 和/或 Android SDK + JDK）。

```sh
git clone <this-repo> dsh-gate
cd dsh-gate
./install.sh --root /path/to/project-checkout                   # iOS（默认模板）
./install.sh --root /path/to/project --template android         # Android（自动探测 . 或 android/）
./install.sh --root /path/to/project --template macos           # macOS 应用
./install.sh --root /path/to/project --socket /tmp/gate-{key}.sock --dry-run
```

`install.sh` 会将运行时复制到 `~/.local/share/dsh-gate` 并软链 `~/.local/bin/dsh-gate`（可用 `--prefix <dir>` 修改）。安装后在项目根目录或任意允许的 worktree 中使用：

```sh
cd /path/to/project-checkout
dsh-gate doctor
dsh-gate build --agent agy
dsh-gate test --scope unit --only com.example.app.SampleTest
dsh-gate run verify
```

## 自测

在普通终端运行完整的隔离离线自测套件（无需真实 Xcode 或 Android 项目）：

```sh
./selftest.sh
```

或针对某个已安装的真实项目跑前台冒烟自检：

```sh
./selftest.sh --root /path/to/project-checkout
```

## 客户端支持状态

| 客户端 | 当前状态 | 接入方式 |
|---|---|---|
| **agy（Antigravity CLI / App）** | **已验证（v0.2.0）** | 仅对 `dsh-gate` 入口做命令前缀级始终允许（不放行底层 `xcodebuild`/`gradlew`）；已完成 A/B/C 三阶段实测（`status`、`doctor` 10/10、`build`、`test --only`、负向拦截与 `audit.jsonl`） |
| **Codex（Codex CLI 0.172.0）** | **已验证（v0.2.0）** | `codex exec -s workspace-write -c sandbox_workspace_write.network_access=true`，直连默认 socket；已实测 `status`、`build`、`test --only` 与 `audit.jsonl`（未测 `network_access=false` 与拒绝路径） |
| **dsh（DeepSeek Harness）** | 已验证（保持兼容） | 直接调用；完全兼容 v0.1.0 配置文件 |
| **Claude Code / Cursor / 其他** | 通用接口就绪 | 通用 CLI + 可配置 socket 传输 + `--agent` 审计标识；接入说明见 [MANUAL.zh.md](MANUAL.zh.md) 第 5 节 |

## 文档

- [MANUAL.zh.md](MANUAL.zh.md) — 安装、v0.2.0 配置参考、Android/iOS 配置指南、客户端接入、完整案例、排障与安全边界。
- [DESIGN.zh.md](DESIGN.zh.md) — 架构、最小权限能力模型、传输/锁/沙箱扩展接口、协议与失败模式。
