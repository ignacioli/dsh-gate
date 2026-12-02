# 004 文档：agent harness 不能给 agent 写“之后会在宿主上执行的东西”

- 发现：2026-12-02，Codex 边界冒烟（使用方 harness 的 `codex exec --add-dir` 配置）。
- 严重度：高（绕过 dsh-gate 与 agent 沙箱的组合边界），但根因在使用方 harness，不在 dsh-gate 代码。
- 状态：使用方已收紧；dsh-gate 文档待补。

## 现象

使用方给 Codex 的 `workspace-write` 沙箱额外 `--add-dir` 了：
- 主仓库的 `.git`（含 `hooks/pre-commit`）：agent 可植入钩子，宿主下次 commit 时在沙箱外执行。
- 门禁脚本目录：agent 可篡改宿主门禁包装脚本。
- 共享锁目录：agent 可伪造或删除锁。

dsh-gate 的 config 与审计目录在 `~/.config/dsh-gate/<key>/`，实测 agent 不可写（Operation not permitted），这部分设计是对的。

## 建议

MANUAL §8 Security notes 增加一节“客户端 harness 配置要求”：
- dsh-gate 只约束经它执行的操作；agent 其他命令依赖 agent 自身沙箱，必须保持开启（例如 Antigravity 不用 Auto/Turbo 跑无人值守任务）。
- 不要给 agent 写：git hooks/config、宿主会执行的脚本、dsh-gate 共享锁的父目录（锁目录本身如确需写，单独列出并接受“可伪造锁”= 拒绝服务风险）。
- 每次调整 agent 写权限后，用“探针写 home / 写 hooks / 写门禁脚本”的宿主侧判定冒烟复核。
