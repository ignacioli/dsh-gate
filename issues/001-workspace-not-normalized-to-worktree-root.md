# 001 工作区没有归一到 git worktree 根目录

- 发现：2026-12-02，Codex 边界冒烟后的宿主补测（使用方：一个 iOS + Android 单仓，如 FineCoach）。
- 严重度：低（失败关闭，不会越权），体验问题。
- 状态：待处理。

## 现象

客户端把 `process.cwd()` 原样作为请求 `cwd`，daemon 用 `canonical(request.cwd)` 作为 `{workspace}`。
agent 在子目录（例如 `<consumer repo>/android`）里调用时：

```text
$ cd <worktree>/android && dsh-gate run android-build
dsh-gate: WORKDIR_MISSING: configured workdir does not exist: <worktree>/android/android
```

同理，Seatbelt 可写范围也会缩到该子目录，iOS 的 `{project}` 相对路径也会解析错。

## 建议

在 daemon 侧把 `workspace` 解析为包含 `cwd` 的 git 顶层目录（`git rev-parse --show-toplevel`，在 daemon 侧执行，不信任客户端传值），
再做 `allowedCwdRoots` 校验；审计里同时记录原始 `cwd` 和解析后的 `workspace`。补一条 selftest：子目录调用与根目录调用结果一致。
