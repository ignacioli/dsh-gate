# 005 Seatbelt（sandbox-exec）已被 Apple 标为弃用，沙箱层需保持可替换

- 发现：2026-12-02，评审 dsh-gate 定位时提出；本机 `man sandbox-exec` 标题即为 `execute within a sandbox (DEPRECATED)`。
- 严重度：中（长期风险）。目前仍可用，selftest 与 doctor `write-outside-denied` 实测通过。
- 状态：待处理（跟踪项）。

## 现状

- `lib/sandbox.mjs` 已是可插拔驱动，默认驱动是 macOS Seatbelt（`/usr/bin/sandbox-exec`）；DESIGN.md 记为 “pluggable sandbox execution driver”。
- 但写边界的正确性目前完全依赖这一个驱动；没有第二个驱动，也没有驱动失效时的明确行为说明。

## 风险

1. 未来 macOS 版本可能移除 `sandbox-exec` 或改变 SBPL 行为，导致：daemon 无法执行（失败关闭，可接受），或更糟，profile 被静默放宽（失败开放）。
2. 只支持 macOS；Linux 使用方（CI、Android 构建机）无法使用。

## 建议

1. 启动与 `doctor` 都必须实测 `write-outside-denied`；驱动不可用或探针写成功时拒绝执行（失败关闭）。确认当前代码对每次运行前是否都满足这一点，缺则补。
2. DESIGN.md 写明驱动接口契约（输入：argv、workdir、writeRoots、env；保证：写边界、进程组超时清理），以及“驱动失效 = 拒绝执行”。
3. 调研替代驱动并记录结论，不急于实现：macOS 上的 App Sandbox/Endpoint Security 是否可用于命令行子进程；Linux 上的 bubblewrap / Landlock。
4. 每次 macOS 大版本升级后，把 `./selftest.sh` 和 `dsh-gate doctor` 列为必跑项。
