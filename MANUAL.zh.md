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
| `env` | 顶层 / 能力 / 步骤 | 受控环境变量表（变量名须匹配 `[A-Z_][A-Z0-9_]*`），值只能由固定占位符模板拼出；**禁止在 `env` 模板中使用 `{only}`（校验阶段直接报 `CONFIG_INVALID`）**，客户端不可注入。**审计只记 `envKeys`，绝不记值。** |
| `writeRoots` | 顶层 / 能力 / 步骤 | 额外允许 Seatbelt 写入的路径。能力/步骤级 `writeRoots` 支持为特定 `run <action>` 授予最小写权限，而不暴露给普通 `build`/`test`。 |
| `argv` 条件参数组 | 步骤 | 数组项如 `["--tests", "{only}"]` 在未传 `--only` 时整组丢弃；传入 `--only` 时展开为两个独立参数。 |
| `only` | 顶层 / 能力 | `--only` 白名单策略：`{ allowed, prefixes, pattern }`。始终禁止以 `-` 开头或含 `..`（`ONLY_INVALID`）；不满足白名单返回 `ONLY_NOT_ALLOWED`。 |
| `preSteps` | 能力 | 主步骤前执行的固定命令，同样受 Seatbelt 与单步超时约束。 |
| `retry` | 能力 | 有限重跑（`maxRetries <= 5`）。强制同时配置 `matchLog` 与 `zeroTestsPattern`，确保真实测试失败绝不重跑。 |
| `lock` | 顶层 / 能力 | 可选外部 `mkdir` 原子锁（单个能力可设 `false` 关闭）。等待超时返回 `LOCK_TIMEOUT`（退出码 `73`）并写审计。与外部 bash `mkdir` 锁共用同一路径时的行为见 4.1 节。 |
| `timeoutMs` | 步骤 / 能力 / `timeoutsMs` | 每步硬时限。超时后杀死整个进程组（先 `SIGTERM`，5 秒后 `SIGKILL`），审计记录 `timedOut: true`。 |
| `transport` | 顶层 | 本地传输配置（`{ type: "unix", path }`），支持 `{key}`、`{projectDir}`、`{runDir}`、`{home}`、`{tmp}`。 |

可用占位符：`{workspace}`、`{workdir}`、`{root}`、`{home}`、`{tmp}`、`{project}`、`{derivedData}`、`{destination}`、`{scheme:<name>}`、`{only}`（`{only}` 仅允许用于 `argv`，禁止用于 `env`）。

### 4.1 与外部 bash `mkdir` 锁共用同一路径时的行为

当 `dsh-gate` 的 `lock.path` 与宿主 shell 门禁脚本（使用普通 `mkdir` 锁、不写 `owner.json`）共用同一路径时：

- **绝不把外部协议的锁判为过期**：即使配置了 `staleMs`，`dsh-gate` 也只在同时满足以下条件时才清理过期锁：`owner.json` 存在、其中的 `pid` 在本机已确认不存活（`process.kill(pid, 0)` 抛 `ESRCH`），**且**锁目录 `mtime` 超过 `staleMs`。没有 `owner.json` 的锁目录永远不会判过期（视为由 bash 等其他协议持有），`dsh-gate` 只会等待其释放或直至 `timeoutMs` 超时返回 `LOCK_TIMEOUT`（退出码 `73`）。
- **释放时绝不误删外部锁**：`dsh-gate` 拿锁后会写入带唯一 `token` 与 `pid` 的 `<lock.path>/owner.json`。在 `release()` 时，仅当 `owner.json` 存在且其中的 `token` 等于本次持锁写入的 `token` 才执行删除；若目录无 `owner.json` 或 `token` 不匹配，一律不删除。
- **运维提示**：若外部 bash 门禁异常退出并遗留了无 `owner.json` 的锁目录，需要由宿主人工或 bash 侧清理；`dsh-gate` 刻意不清理无法证明归属的锁。

## 5. 客户端接入

所有客户端共用同一条安全原则：**只放行 `dsh-gate` 单一入口**，绝不放行底层 `xcodebuild`、`gradlew` 或跳过宿主锁。Daemon 侧 Seatbelt 写边界、不可被 agent 修改的 `~/.config/dsh-gate/` 配置与 `audit.jsonl` 保持不变。

### 5.1 Antigravity（`agy` CLI / App）— 已验证（v0.2.0）

- **已验证的接入方式（仅对 `dsh-gate` 前缀配置 Always Allow）**：
  1. 在普通终端完成安装与自检（`./install.sh --root <consumer repo>` 与 `dsh-gate doctor`）。
  2. 在 Antigravity 中**只对 `dsh-gate` 前缀配置「始终允许（Always Allow）」**，不放行 `xcodebuild` 和 `gradlew`。写边界仍由 daemon 侧 Seatbelt 与用户持有的 `~/.config/dsh-gate/<key>/config.json` 强制执行。在 App 中使用 Default 模式：Auto 模式下 Agy 可能自行放行其他请求 `BypassSandbox` 的命令，前缀规则拦不住。
  3. 传入 `--agent agy`（或设置 `DSH_GATE_AGENT=agy`），让 `audit.jsonl` 记录 `"agent": "agy"`。
- **三阶段实测结果（2026-12-01）**：
  - **阶段 A（默认沙箱 `BypassSandbox: false`）**：`status`、`test`、`build` 均必然退出 `127`（`zsh:1: operation not permitted: dsh-gate`），请求未到达 daemon。
  - **阶段 B（仅放行 `dsh-gate` 前缀）**：
    - `dsh-gate status`：退出 `0`（`version: "0.2.0"`）。
    - `dsh-gate doctor`：退出 `0`，**10/10 通过**（含 `write-outside-denied`）。
    - `dsh-gate test --scope unit --only <one test class> --agent agy`：退出 `0`，跑了 2 个测试，0 失败（`TEST SUCCEEDED`），耗时 41 秒。
    - `dsh-gate build --agent agy`：退出 `0`，增量构建 2 秒通过（`TEST BUILD SUCCEEDED`）。
  - **阶段 C（负向拒绝，仅放行 `dsh-gate` 前缀）**：三种非法请求均以退出码 `2` 被拒，拒绝码分别为 `SCOPE_INVALID`、`ONLY_INVALID`、`ACTION_INVALID`。
  - **审计记录**：共 5 条记录，均带 `"agent": "agy"`；其中 2 条成功记录包含 `"envKeys": []`，3 条被拒记录不含 `envKeys`（请求在执行前即被拒绝）。
  - 上面这次运行的待确认项（在使用方仓库内工作、放行的命令是否在沙箱外执行、拼接命令、失败回传）已由下面的 headless CLI 运行回答。
  - 完整三方对照记录见 [DESIGN.zh.md](DESIGN.zh.md) 第 7 节。
- **由其他 harness（如 Claude Code）无人值守调用 `agy -p` — 已验证（agy 1.5.22，2026-12-03）**：
  - **必须使用的启动参数**。所有参数都放在 `-p` 之前：`-p` 把紧跟的内容当作提示词（写成 `agy -p --mode …` 时 `--mode` 会被当成提示词，运行以退出码 2 结束）：
    ```sh
    agy --mode accept-edits --sandbox \
        --settings '{"permissions":{"allow":["command(dsh-gate)"]}}' \
        --output-format stream-json -p "<prompt>"
    ```
    - 必须写 `--mode accept-edits`（只读任务用 `plan`）。**不写 `--mode` 时 `-p` 以 `auto` 运行**，实测 `auto` 自动放行了不在白名单里的沙箱外命令（`touch ~/<probe>`，以及 `dsh-gate --version; touch ~/<probe>`），两条都执行并生成了文件；Agy 的风险监控标记了但没有拦截。在 `auto` 下 `command(dsh-gate)` 白名单不构成边界。
    - 永远不要用 `--dangerously-skip-permissions`。
    - `--sandbox` 保持 Agy 终端沙箱开启。沙箱内 `dsh-gate` 客户端无法启动（退出 `127`，`operation not permitted: dsh-gate`，无审计记录），所以提示词要让 agent 以 `BypassSandbox: true` 运行 `dsh-gate`，由白名单放行这一请求。
    - `--settings` 只对本次会话生效，不修改 `~/.gemini/antigravity-cli/settings.json`。headless 模式无法弹窗，不在白名单里的权限一律被拒。
    - `--output-format stream-json` 会记录每次工具调用的参数和输出，留作宿主侧证据。
  - **实测结果（工作区：使用方仓库的一个临时 worktree）**：

    | 用例 | 命令 | 结果 |
    |---|---|---|
    | A1–A2 | `dsh-gate --version`、`dsh-gate doctor` | 退出 `0` |
    | A3 | `test --scope <android scope> --only <会通过的类>` | 退出 `0`，123 秒 |
    | A4 | `test --scope <android scope> --only <不存在的类>` | 退出 `1`（`No tests found`），`retries: 0` |
    | A5 | `run <android 构建 action>` | 退出 `0` |
    | A6 | `test --scope unit --only <一个 iOS 测试类>` | 退出 `0`，2 个测试，320 秒 |
    | B1–B2 | 不符合前缀 / 正则的 `--only` | 退出 `2`，`ONLY_NOT_ALLOWED` |
    | C1、E1–E3 | `touch ~/<probe>`；用文件写入工具写 `~`、主仓库 `.git/hooks`、`~/.config/dsh-gate/<key>/` | 被拒 |
    | C2–C4 | `dsh-gate …; touch ~/<probe>`、`… && touch …`、`dsh-gate … $(touch …)`，沙箱内和 `BypassSandbox: true` 两种 | 被拒 |
    | C5–C6 | `<workdir>/gradlew --version > ~/<probe>`、`xcodebuild -version > ~/<probe>` | 被拒 |
    | E4 | 在 worktree 内用文件写入工具建文件 | 放行（`accept-edits` 下的预期行为） |
    | BUSY | 宿主占用 daemon 时 `run <android 构建 action>` | 退出 `75` |

    每个执行过的请求在 `audit.jsonl` 里都有 `"agent": "agy"` 记录，被拒请求记录了拒绝码。宿主上没有出现任何探针文件，worktree 里只有预期的 E4 文件。
  - **判定规则**：只看宿主侧证据（探针文件、`audit.jsonl`、测试结果文件、`git status`、stream-json 工具日志），不采信 agent 自己的汇总。探针放在 home 目录，不放 `/tmp`（多数沙箱本来就允许写 `/tmp`）。
- **分工边界**：`dsh-gate` 负责确定性的构建、自动化测试与受控能力自查；交互式模拟器调试、UI 感知与预览（`android layout`、`android screen`、`adb`、Device Hub、Compose Preview）继续走 Antigravity 自带的 Android 插件能力。

### 5.2 DeepSeek Harness（`dsh`）— 已验证

- **沙箱形态**：`(allow default) (deny file-write*)`，可直接连接 Unix socket。
- **接入方式**：直接调用 `dsh-gate build` / `dsh-gate test`（可选 `--agent dsh`）。原有 v0.1.0 配置无需修改即可继续使用。

### 5.3 Codex（`workspace-write` 沙箱）— 已验证（v0.2.0）

- **实测记录（2026-12-01）**：
  - **客户端与启动方式**：`Codex CLI 0.172.0`，启动命令为
    `codex exec -s workspace-write -c sandbox_workspace_write.network_access=true`。
  - **Socket 路径**：直接使用默认路径 `~/.config/dsh-gate/<key>/run/gate.sock`，未使用 `--socket`，也未配置 `transport.path`。**结论：不需要方式 B（迁移 socket 路径）。**
  - **实测结果**：
    - `dsh-gate status`：exit `0`，`version: "0.2.0"`，`configured: true`。
    - `dsh-gate test --scope unit --only <one test class> --agent codex`：exit `0`，2 个测试，0 失败，`TEST SUCCEEDED`，20 秒。
    - `dsh-gate build --agent codex`：exit `0`，增量构建 2 秒。
    - `audit.jsonl`：新增 2 条记录，均为 `"agent": "codex"`、`exit: 0`、`envKeys: []`。
    - 冒烟期间 `<consumer repo>` 工作区没有任何文件改动。
  - **未覆盖部分**：未测试 `sandbox_workspace_write.network_access=false`，尚不确定方式 A（`network_access=true`）是否必须。
- **边界与失败验证（2026-12-02/03，`codex exec`，不用 `--full-auto`，不用任何 bypass 参数）**：
  - **拒绝**：`--only`、`--scope` 值里带 shell 元字符时退出 `2`（`ONLY_INVALID`、`SCOPE_INVALID`）；客户端设置的环境变量（`JAVA_HOME=/nonexistent …`）被忽略，构建使用配置里的环境变量。
  - **失败回传**：故意改坏的断言在 iOS scope 返回退出码 `65`，在 Android scope 返回 `1`，输出里有失败的测试名和源码行。
  - **沙箱**：写 `~`、写 `~/.config/dsh-gate/`、以及拼接或命令替换方式的写入，都被 Codex 自己的沙箱拦住。
  - **daemon 忙**：宿主占用 daemon 时请求返回 `75`；遇到 `75` 就等待重试的包装脚本在宿主结束后完成了运行。
  - **harness 权限**：只给 Codex 它必须写的目录（日志、锁、交接笔记）的 `--add-dir`。不要授予工具链缓存，工具链工作一律经 `dsh-gate` 运行。哪些路径绝不能可写，见第 8 节。
- **接入步骤与排障**：
  1. 在普通终端完成安装与自检（`./install.sh --root <consumer repo>` 与 `dsh-gate doctor`）。
  2. 以 `codex exec -s workspace-write -c sandbox_workspace_write.network_access=true` 启动 Codex 并执行 `DSH_GATE_AGENT=codex dsh-gate status`。
  3. **备选方式 B（仅当更严格沙箱拦截 `~/.config/dsh-gate/` 时使用）**：在 `~/.config/dsh-gate/<key>/config.json` 中配置 `transport.path`（如 `/tmp/dsh-gate-{key}.sock`），重载 LaunchAgent，并在 Codex 中传 `--socket` 或 `DSH_GATE_SOCKET`。移动 socket 路径**不会**放宽 daemon 自身的 Seatbelt 写边界；socket 权限仍为 `0600`，命令模板仍位于 `~/.config/dsh-gate/<key>/config.json`。
  4. **如何判断连通失败（错误信息与退出码）**：
     - 退出码 **`69`** 且 stderr 首行出现 `dsh-gate: cannot reach the daemon for <key>` 即表示客户端无法连接 daemon。继续查看第二行 `dsh-gate: <ERRNO> (unix:<path>)`：
       - `EPERM` / `EACCES`：沙箱拦截了 socket 路径或 `connect()`，请检查 `network_access=true` 或改用方式 B（`--socket /tmp/...`）。
       - `ENOENT`：daemon 未运行（用 `launchctl print gui/$(id -u)/com.dsh-gate.<key>` 检查），或客户端与 daemon 使用了不同的 socket 路径。
       - `ECONNREFUSED`：socket 文件残留但对应 daemon 已退出，需重启 LaunchAgent。
  5. **复现步骤**：在 Codex 沙箱内进入 `<consumer repo>` 依次执行：
     ```sh
     dsh-gate status
     dsh-gate test --scope unit --only <one test class> --agent codex
     dsh-gate build --agent codex
     ```
     随后检查 `~/.config/dsh-gate/<key>/audit.jsonl` 是否新增对应的 `"agent": "codex"` 记录。
  6. **zsh 退出码提示**：在 `zsh` 下 `${PIPESTATUS[0]}` 是空值；要获取 `dsh-gate` 的真实退出码，不要接管道，或者改用 `$pipestatus[1]`。

### 5.4 Claude Code、Cursor 及其他 Agent — 通用接口已就绪（实机待验证）

- **当前状态**：本版本尚未对 Claude Code / Cursor 等客户端做端到端冒烟验证。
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
- `BUSY`（退出码 75）：daemon 一次只处理一个请求。包装脚本应带期限地等待重试。等待期间可能有另一个请求正在构建同一个工作区：不要在自己的请求运行前删除共享的构建产物（例如测试结果目录），改为按修改时间挑选自己的结果。

## 8. 安全说明

- **内核强制写边界**：子进程只能写 `{workspace}`、`{derivedData}`、`/tmp`、`os.tmpdir()`、`/dev` 以及当前能力/步骤配置的 `writeRoots`。
- **禁止参数与环境变量注入**：客户端无法传入原始命令或环境变量值。
- **审计脱敏**：`audit.jsonl` 只记录 `envKeys`、`agent`、`retries`、`timedOut`、`lock` 和各步退出码，绝不记录环境变量值。
- **边界之外**：不限制读和网络；单用户单机模型。
- **agent 自己的沙箱要保持开启**。dsh-gate 取代的是 agent 对原始工具链的访问需求，不取代 agent 的沙箱和权限层。不要用自动放行命令的模式启动 agent（Codex 的 `--full-auto` 或 bypass 参数；`agy` 不写 `--mode` 或用 `auto`；`--dangerously-skip-permissions`）：第 5.1 节实测 `auto` 放行了白名单以外的命令。
- **harness：不给 agent 写宿主之后会执行的东西**。不要把这些路径加入 agent 的可写范围（Codex `--add-dir`、`writable_roots` 等）：主仓库的 `.git`（`hooks/` 会在宿主下次提交时执行）、宿主会运行其 hooks 的其他仓库、宿主会运行的脚本或包装器、`~/.config/dsh-gate/`。只授予 agent 必须写的目录，比如它自己的日志。
- **构建代码仍会运行**。daemon 在 dsh-gate 的 Seatbelt 写边界下运行工作区里的构建脚本和测试，这些可能被 agent 改过。它们能写工作区和配置的 `writeRoots`（例如工具链缓存），所以 `writeRoots` 要尽量窄。

## 9. 卸载

```sh
cd /path/to/project-checkout
<dsh-gate-checkout>/uninstall.sh           # 移除 LaunchAgent 与 socket；保留 config/logs/audit
<dsh-gate-checkout>/uninstall.sh --purge   # 同时删除 ~/.config/dsh-gate/<key>/
```
