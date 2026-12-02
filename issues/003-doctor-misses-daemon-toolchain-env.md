# 003 doctor 没发现 daemon 环境缺 Android SDK；Android 配置示例缺两项

- 发现：2026-12-02，Codex 边界冒烟（新建 worktree 里 Android 构建失败）。
- 严重度：中（配置看起来全绿，实际 Android 能力不可用）。
- 状态：使用方配置已修；工具侧待处理。

## 现象

1. daemon 由 launchd 启动，拿不到用户 shell 的 `ANDROID_HOME`；新 worktree 没有被 gitignore 的 `android/local.properties`。
   结果：`SDK location not found`。宿主 shell 下跑同样的 Gradle 却正常，所以问题只在经 dsh-gate 时出现。
   `doctor` 10/10 PASS，没有发现。
2. Robolectric 测试在 Seatbelt 下失败：`Couldn't create lock file ~/.robolectric-download-lock`（类级 `classMethod FAILED`）。

## 使用方的修复（配置）

- Android 能力的 `env` 增加 `"ANDROID_HOME": "{home}/Library/Android/sdk"`。
- `android-unit` 的 `writeRoots` 只放行单个文件 `~/.robolectric-download-lock`。
- 测试任务加 `--rerun`，避免 Gradle 判定 UP-TO-DATE 时“通过”但没真跑。

## 建议（工具侧）

1. `doctor` 增加可选检查：Gradle 能力的 `env` 是否含 `ANDROID_HOME`/`ANDROID_SDK_ROOT`，或 `{workdir}/local.properties` 是否存在；目录是否存在。
2. MANUAL §4 的 Android 示例补上上面三项，并说明 launchd daemon 不继承 shell 环境。
