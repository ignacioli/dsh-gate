# dsh-gate 使用手册

[English](MANUAL.md) | 中文

> **非官方开源工具。** 面向 macOS 上受沙箱约束的 AI coding agent 的通用本地构建、测试与受控能力门禁。
> 设计细节见 [DESIGN.zh.md](DESIGN.zh.md)。

## 1. 它是什么

每个 git 主 checkout 对应一个用户级后台守护进程（macOS LaunchAgent）以及统一的 `dsh-gate` CLI：

```sh
dsh-gate build [--agent A]                  运行项目配置的构建步骤
dsh-gate test [--scope S] [--only F]        运行配置的测试 scope
dsh-gate run <action> [--only F]            运行配置的最小权限受控能力 action
dsh-gate status                             查看 daemon 状态、scope、action 与传输配置
dsh-gate doctor [--json]                    自检配置、workdir、env、命令、Seatbelt 写边界与工具链
dsh-gate audit [--lines N] [--json]         查看近期审计记录
```

受沙箱约束的 agent 不再直接调用 `xcodebuild` 或 `gradlew`，而是调用 `dsh-gate`。Daemon 只执行用户持有的 `~/.config/dsh-gate/<key>/config.json` 中的命令模板，并用内核级 Seatbelt 限制写入边界。**Agent 无法注入任意命令行参数、无法注入任意环境变量，也无法修改配置文件。**

## 2. 前置条件

- macOS（具备 `/usr/bin/sandbox-exec`）
- Node.js 18+（`brew install node`）
- git 2.31+（客户端依赖 `git rev-parse --path-format=absolute --git-common-dir`）
- 项目对应的本机工具链（iOS/macOS 需 Xcode；Android 需 JDK 与 Android SDK）

## 3. 安装（每个项目一次，由人在普通终端执行）

> 请在普通终端运行 `install.sh`，不要在 agent 沙箱内运行。

```sh
cd <dsh-gate-checkout>
./install.sh --root /path/to/project-checkout                   # iOS（自动探测 .xcodeproj 与模拟器）
./install.sh --root /path/to/project --template android         # Android（自动探测 . 或 android/）
./install.sh --root /path/to/project --template macos           # macOS 应用
./install.sh --root /path/to/project --workdir android --socket /tmp/dsh-gate-{key}.sock --dry-run
```

常用参数：

- `--template <ios|macos|android|<file.json>>`：内置模板或自定义 JSON 模板。
- `--project <path/to.xcodeproj>`：相对项目根的 Xcode 工程路径。
- `--workdir <rel/dir>`：默认相对工作目录（Android 模板自动探测 `.` 或 `android/`）。
- `--destination <dest>`：显式指定 `xcodebuild` destination。
- `--socket <path>`：在生成的 `config.json` 中写入 `transport: { type: "unix", path }`。
- `--prefix <dir>`：运行时安装前缀（默认 `~/.local`）。
- `--force`：覆盖已有 `config.json`。
- `--dry-run`：仅打印渲染后的 config 与 plist，不写文件。
- `--no-launchctl`：写入配置、运行时与 plist，但不加载 LaunchAgent。

### 3.1 为什么配置不放在项目仓库内

命令模板、受控环境变量模板、写路径白名单、日志和 `audit.jsonl` 均位于 `~/.config/dsh-gate/<key>/`（离线测试可用 `DSH_GATE_CONFIG_HOME` 覆写）。Agent 对项目仓库有写权限，若模板留在仓库内，agent 就能改写 daemon 要执行的命令。仓库里的 `templates/` 仅在安装时读取一次。

## 4. 配置模型（v0.2.0，完全兼容 v0.1.0）

每个能力单元（`steps.build`、`steps.test.<scope>`、`steps.actions.<name>`）既可以是 v0.1.0 的步骤数组，也可以是 v0.2.0 的能力对象：

```jsonc
{
  "version": 2,
  "root": "/abs/primary/checkout",
  "workdir": "android",
  "derivedDataRoot": "/tmp/dsh-gate",
  "allowedCwdRoots": [".", ".worktrees", ".agents/worktrees"],
  "writeRoots": ["~/.gradle", "~/.android", "~/Library/Android", "~/Library/Caches"],
  "transport": { "type": "unix", "path": "~/.config/dsh-gate/{key}/run/gate.sock" },
  "lock": { "type": "mkdir", "path": "{root}/.locks/host.lock", "timeoutMs": 2400000, "pollMs": 500 },
  "env": {
    "JAVA_HOME": "/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home",
    "GRADLE_USER_HOME": "{home}/.cache/project-android/gradle"
  },
  "steps": {
    "build": {
      "steps": [
        { "label": "assembleDebug", "argv": ["{workdir}/gradlew", "assembleDebug", "--console=plain", "--no-daemon"], "timeoutMs": 1200000 }
      ]
    },
    "test": {
      "unit": {
        "only": { "prefixes": ["com.example.app."], "pattern": "^com\\.example\\.app\\.[A-Za-z0-9_.$]+$" },
        "preSteps": [
          { "label": "prepare", "argv": ["/bin/echo", "preparing"], "timeoutMs": 30000 }
        ],
        "steps": [
          { "label": "testDebugUnitTest", "argv": ["{workdir}/gradlew", "testDebugUnitTest", "--console=plain", "--no-daemon", ["--tests", "{only}"]], "timeoutMs": 1200000 }
        ],
        "retry": {
          "maxRetries": 1,
          "matchLog": "hung before establishing connection",
          "zeroTestsPattern": "Executed 0 tests|0 tests completed",
          "delayMs": 1000
        }
      }
    },
    "actions": {
      "verify": {
        "writeRoots": ["{workspace}/build-reports"],
        "steps": [
          { "label": "verify", "argv": ["{workdir}/gradlew", "check", "--offline", "--console=plain", "--no-daemon"], "timeoutMs": 1200000 }
        ]
      }
    }
  },
  "timeoutsMs": { "build": 1200000, "test": 1800000, "run": 1800000 },
  "testStopOnFirstFailure": false
}
```

### 核心字段说明

| 字段 | 生效层级 | 行为 |
|---|---|---|
| `workdir` | 顶层 / 能力 / 步骤 | 相对 `{workspace}` 的子目录。禁止绝对路径或 `..` 逃逸（`CONFIG_INVALID`）。 |
| `env` | 顶层 / 能力 / 步骤 | 受控环境变量表（变量名须匹配 `[A-Z_][A-Z0-9_]*`），值只能由占位符模板拼出；客户端不可注入。**审计只记 `envKeys`，绝不记值。** |
| `writeRoots` | 顶层 / 能力 / 步骤 | 额外允许 Seatbelt 写入的路径。能力/步骤级 `writeRoots` 支持为特定 `run <action>` 授予最小写权限，而不暴露给普通 `build`/`test`。 |
| `argv` 条件参数组 | 步骤 | 数组项如 `["--tests", "{only}"]` 在未传 `--only` 时整组丢弃；传入 `--only` 时展开为两个独立参数。 |
| `only` | 顶层 / 能力 | `--only` 白名单策略：`{ allowed, prefixes, pattern }`。始终禁止以 `-` 开头或含 `..`（`ONLY_INVALID`）；不满足白名单返回 `ONLY_NOT_ALLOWED`。 |
| `preSteps` | 能力 | 主步骤前执行的固定命令，同样受 Seatbelt 与单步超时约束。 |
| `retry` | 能力 | 有限重跑（`maxRetries <= 5`）。强制同时配置 `matchLog` 与 `zeroTestsPattern`，确保真实测试失败绝不重跑。 |
| `lock` | 顶层 / 能力 | 可选外部 `mkdir` 原子锁（单个能力可设 `false` 关闭）。等待超时返回 `LOCK_TIMEOUT`（退出码 `73`）并写审计。 |
| `timeoutMs` | 步骤 / 能力 / `timeoutsMs` | 每步硬时限。超时后杀死整个进程组（先 `SIGTERM`，5 秒后 `SIGKILL`），审计记录 `timedOut: true`。 |
| `transport` | 顶层 | 本地传输配置（`{ type: "unix", path }`），支持 `{key}`、`{projectDir}`、`{runDir}`、`{home}`、`{tmp}`。 |

可用占位符：`{workspace}`、`{workdir}`、`{root}`、`{home}`、`{tmp}`、`{project}`、`{derivedData}`、`{destination}`、`{scheme:<name>}`、`{only}`。

## 5. 客户端接入

所有客户端共用同一条安全原则：**只放行 `dsh-gate` 单一入口**，绝不放行底层 `xcodebuild`、`gradlew` 或跳过宿主锁。Daemon 侧 Seatbelt 写边界、不可被 agent 修改的 `~/.config/dsh-gate/` 配置与 `audit.jsonl` 保持不变。

### 5.1 Antigravity（`agy` CLI / App）— 本轮重点支持

- **沙箱形态**：默认断网并限制工作区外路径写入。
- **推荐接入步骤**：
  1. 在普通终端完成安装与自检（`./install.sh --root ...` 与 `dsh-gate doctor`）。
  2. 在 Antigravity 中仅对 `dsh-gate` 做命令前缀级「始终允许」（不放行 `xcodebuild` / `gradlew` 本身）。
  3. 建议传入 `--agent agy` 或设置 `DSH_GATE_AGENT=agy`，便于在 `audit.jsonl` 中区分来源。
  4. 若某些受限沙箱无法访问 `~/.config/dsh-gate/<key>/run/gate.sock`，可在 `config.json` 中配置 `transport.path`（例如 `/tmp/dsh-gate-{key}.sock`）并在客户端配置 `DSH_GATE_SOCKET`（或 `--socket`）。
- **分工边界**：`dsh-gate` 负责确定性的构建、自动化测试与受控能力自查；交互式模拟器调试、UI 感知与预览（`android layout`、`android screen`、`adb`、Device Hub、Compose Preview）继续走 Antigravity 自带的 Android 插件能力。

### 5.2 DeepSeek Harness（`dsh`）— 已验证

- **沙箱形态**：`(allow default) (deny file-write*)`，可直接连接 Unix socket。
- **接入方式**：直接调用 `dsh-gate build` / `dsh-gate test`（可选 `--agent dsh`）。原有 v0.1.0 配置无需修改即可继续使用。

### 5.3 Codex、Claude Code、Cursor 及其他 Agent — 通用接口已就绪（实机待验证）

- **当前状态**：本版本尚未对 Codex 等客户端做完整宿主冒烟验证。
- **后续接入方法**：
  1. 确认目标 agent 沙箱是否能连接默认 Unix socket。
  2. 若无法访问 `~/.config/dsh-gate`，通过 `config.transport.path`（如 `/tmp/dsh-gate-{key}.sock`）与客户端 `DSH_GATE_SOCKET` / `--socket` 调整到可达路径。
  3. 设置 `DSH_GATE_AGENT=<client-name>` 记录审计来源。
  4. 在目标 agent 沙箱内实跑 `dsh-gate status`、`dsh-gate doctor`、一次 `build` 和一次带 `--only` 的 `test`，核对 `audit.jsonl` 留痕。

## 6. 案例：跨端移动项目配置示例（脱敏）

以下示例展示一个同时包含 iOS 与 Android 的多端项目（如 FineCoach，以下路径与包名均为脱敏占位示例，不含任何学员或业务隐私数据）如何仅通过用户侧 `~/.config/dsh-gate/<key>/config.json` 完成配置，而不在 `dsh-gate` 代码或内置模板中引入任何项目硬编码：

- **共享外部锁**：`lock.path` 指向 `{root}/.handoff/locks/host.lock`（`timeoutMs: 2400000`，即 40 分钟），与宿主 iOS / Android 正式门禁共用同一把原子锁。
- **iOS 测试配置**：
  - `destination` 固定指向专用测试模拟器 UDID，绝不占用开发者日常模拟器。
  - 通过 `preSteps` 执行卸载宿主 App、重启模拟器、启动并关闭 Preferences 预热等前置缓解步骤。
  - 配置 `retry`（`maxRetries: 1`、`matchLog: "hung before establishing connection"`、`zeroTestsPattern: "Executed 0 tests"`），仅在模拟器未启动测试就挂死时重跑一次，真实单测失败绝不重跑。
  - 通过独立的 `actions.golden` 能力单独注入 `TEST_RUNNER_GOLDEN_OUT={workspace}/shared/contracts` 与 `-only-testing:AppTests/InteropGoldenGeneratorTests`，不把该变量暴露给普通 build/test。
- **Android 构建与测试配置**：
  - 设置 `workdir: "android"`，通过受控 `env` 固定 `JAVA_HOME`（JDK 21）以及位于 `~/.cache/example-android/...` 的 `GRADLE_USER_HOME` / `ANDROID_USER_HOME`（同步加入 `writeRoots`）。
  - 命令参数包含 `--offline` 与 `-Pkotlin.compiler.execution.strategy=in-process`。
  - 使用条件参数组 `["--tests", "{only}"]` 并配合 `only.prefixes: ["com.example.app."]` 限制单测过滤范围。
  - 只放行 verify / conformance 类检查任务，**不提供 record 或修改 baseline 的 scope / action**（baseline 只由负责人手工更新）。

## 7. 退出码与排障

| 退出码 | 含义 |
|---|---|
| `0` | 成功（或透传目标命令退出码 `0`） |
| `2` | 请求被拒绝（`CONFIG_*`、`CWD_NOT_ALLOWED`、`SCOPE_INVALID`、`ACTION_INVALID`、`ONLY_INVALID`、`ONLY_NOT_ALLOWED`、`ONLY_UNSUPPORTED`、`WORKDIR_MISSING`） |
| `64` | CLI 参数错误 |
| `68` | 当前目录不在 git 仓库内 |
| `69` | 无法连接 daemon（socket 不存在或被拒绝） |
| `70` | Daemon 内部错误或异常断连 |
| `73` | 外部锁等待超时（`LOCK_TIMEOUT`） |
| `75` | Daemon 正忙（`BUSY`） |

常见排障：

- `cannot reach the daemon`：检查 LaunchAgent（`launchctl print gui/$(id -u)/com.dsh-gate.<key>`），或确认 `DSH_GATE_SOCKET` 与 `config.transport.path` 一致。
- `sandbox-exec: ... Operation not permitted`：将工具链新增的缓存路径加入对应最小范围的 `writeRoots`，然后重载 daemon。
- `doctor` 报 `java-home` 失败：检查 `config.json` 中 `env.JAVA_HOME` 路径。
- `LOCK_TIMEOUT`（退出码 73）：宿主门禁或其他构建正持有外部锁，稍后重试即可。

## 8. 安全说明

- **内核强制写边界**：子进程只能写 `{workspace}`、`{derivedData}`、`/tmp`、`os.tmpdir()`、`/dev` 以及当前能力/步骤配置的 `writeRoots`。
- **禁止参数与环境变量注入**：客户端无法传入原始命令或环境变量值。
- **审计脱敏**：`audit.jsonl` 只记录 `envKeys`、`agent`、`retries`、`timedOut`、`lock` 和各步退出码，绝不记录环境变量值。
- **边界之外**：不限制读和网络；单用户单机模型。

## 9. 卸载

```sh
cd /path/to/project-checkout
<dsh-gate-checkout>/uninstall.sh           # 移除 LaunchAgent 与 socket；保留 config/logs/audit
<dsh-gate-checkout>/uninstall.sh --purge   # 同时删除 ~/.config/dsh-gate/<key>/
```
