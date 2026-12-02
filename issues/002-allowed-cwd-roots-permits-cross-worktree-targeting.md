# 002 allowedCwdRoots 允许 agent 指向别的 worktree 或主 checkout

- 发现：2026-12-02，代码审读（`lib/common.mjs` `allowedWorkspaces` / `cwdAllowed`）。
- 严重度：中（不能执行任意命令，但能让 daemon 在别人的工作区里构建、写构建产物、占用锁）。
- 状态：待处理。

## 现象

默认 `allowedCwdRoots: ["."]` 允许主 checkout 下的任何路径。agent 的沙箱通常允许读整个仓库，
因此在 worktree A 里的 agent 可以 `cd` 到 worktree B 或主 checkout 再调用 `dsh-gate`：
daemon 会以 B 为 `{workspace}` 运行固定模板，Seatbelt 写边界也随之变成 B。
daemon 无法知道调用方本来属于哪个 worktree。

## 影响

- 在其他会话正在用的 worktree 或主 checkout 里生成构建产物（通常被 gitignore，但会改变其状态）。
- 占用共享锁，挤占其他任务。

## 建议

1. 文档（MANUAL §4、§8）写明这个限制，并给出收窄示例：只允许 worktree 目录，不允许主 checkout，例如
   `"allowedCwdRoots": [".claude/worktrees", ".worktrees"]`。
2. 可选增强：`allowedCwdRoots` 支持排除项，或 `requireLinkedWorktree: true`（拒绝主 checkout 本身）。
3. 审计里已记录 `cwd`；可在 `dsh-gate audit` 输出中高亮与上一次同 agent 不同的 workspace。
