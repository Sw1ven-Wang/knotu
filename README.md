# Knotu v0.1

Knotu is a local workflow orchestrator for Codex, Claude Code, and Antigravity CLI. It runs the native CLIs on your machine, coordinates their handoffs, and brings review and human approval into the same visual workflow.

![Knotu 画布上的 Codex 实现、Claude 静态审核、人工审批与返工路径](docs/images/canvas.webp)

Knotu 把多个本机 CLI Agent 的任务、交付和审核连成可运行的流程。你可以从一个只读节点开始，再加入并行分支、委托、讨论、审批或 Git 产物发布。CLI 的登录、模型执行和原生会话仍由各工具负责。

## 界面一览

**对话式编排**可在生成草稿前确认交付、发布范围、人工审批策略和角色权限。

![编排对话中的确认需求卡和工作流画布](docs/images/planner.webp)

**运行结果**展示已通过审核的候选 SHA、结果分支和文件改动统计。

![工作流执行完成后，结果面板展示发布分支和变更统计](docs/images/run-result.webp)

**原生会话**可回看每个节点的 CLI 输出、工具调用和回合状态。

![实现节点的原生 CLI 会话和提交工具](docs/images/run-session.webp)

**审核与发布**可在批准结果分支前查看冻结候选的只读 Git 差异。

![发布前审批所绑定的候选提交与只读 diff](docs/images/review.webp)

## 平台与前提

- **Linux** 是 v0.1 的实测平台。Windows 和 macOS 为实验性平台。Windows 的假 CLI 全量测试已纳入必过 CI，真实 CLI 登录、NTFS 权限及宿主策略仍需实机验证。详见 [Windows 验证清单](docs/windows-verification.md)。
- 安装 Node.js 24、Git，以及至少一个已在终端成功登录的 CLI。隔离 Git worktree 和结果分支需要项目已有首次提交。
- Linux 外层可写隔离依赖 Bubblewrap 和可用的非特权 user namespace。Claude 的终端沙箱还需要 socat。Ubuntu/Debian 可从系统软件包安装 `bubblewrap` 与 `socat`。
- Ubuntu 23.10 引入 AppArmor 对非特权 user namespace 的限制，24.04 LTS 默认启用。即使安装了 Bubblewrap，环境检测也可能提示外层隔离不可用。可先跑只读工作流；需要可写团队时，让管理员为受信任的 Bubblewrap 安装路径配置适用的 AppArmor 策略并重新检测。系统级放宽限制会扩大其他应用可接触的内核攻击面。[Ubuntu 的 user namespace 安全说明](https://documentation.ubuntu.com/security/security-features/privilege-restriction/apparmor/)

## 安全模型

- Knotu 和 Agent 以当前系统用户运行。仅编排你愿意让该用户及所选 CLI 处理的项目和数据。
- 管理服务仅监听 `127.0.0.1`。从启动终端打开一次性引导链接；链接是管理凭据，避免转发或记入共享日志。
- **只读**限制项目写入。**工作区可写**允许写到共享项目或独立检出，实际边界取决于 CLI 原生沙箱和 Linux 外层隔离。**工作区可写（无终端沙箱）**禁用终端工具，写入工作区仅通过文件工具进行。
- **完全访问**将当前用户能使用的文件和程序交给 CLI，Knotu 在此档位不提供额外隔离边界。
- 同用户可读的凭据可能在所选 CLI 的有效边界内。检查运行前列出的隔离状态，并使用专门的无敏感材料账号处理不可信输入。
- 隔离项目应放在 `/tmp` 之外。CLI 的临时目录写权限可能覆盖放在该处的 Git 元数据。
- 写入与发布应走独立工作区、同提交审核和必要的人工审批。合并前在界面检查 SHA 和 diff。

## 从源码运行第一个流程

1. 将 Knotu 源码放在可信安装目录。另选一个项目目录作为工作区，保持安装目录位于项目及其 worktree 之外。
2. 在终端确认一个已登录的 CLI 可用，例如 `codex`，然后在 Knotu 源码根目录运行：

   ```sh
   npm ci
   npm start -- --workspace "/path/to/project"
   ```

3. 打开终端打印的一次性链接。在环境检测确认 CLI 已启用，选择只读项目速览，或添加一个只读 Agent 并请它总结项目的 README。检查运行方案后启动，在结果面板查看交付。
4. CLI 使用各自的账号、提供方和用量规则。一个逻辑步骤可能有补交、问答续接或重试等多个 CLI 回合。免费环境检测与启动模型的深度检测是分开的操作。

## 从 Weave 升级

先退出旧服务，再用原项目目录启动 Knotu。Knotu 使用新的状态目录，旧运行、状态和分支保留在原处。旧发布结果可以直接在原 Git 仓库只读查看：

```sh
git for-each-ref --format='%(refname) %(objectname)' refs/heads/weave/result/
git show <找到的提交-SHA>
```

旧运行日志仍在原状态库中。如需查阅，可在旧服务停止后用 SQLite 的只读模式检查原库（例如 Linux 下 `~/.local/state/weave/` 中对应项目的数据库）。[升级与维护细节](docs/USER_GUIDE.md#存储与维护)

## 文档

- [用户指南](docs/USER_GUIDE.md)
- [架构](docs/ARCHITECTURE.md)与 [CLI 适配器](docs/adapters.md)
- [贡献指南](docs/CONTRIBUTING.md)与 [路线图](docs/PLAN.md)
- [变更日志](CHANGELOG.md)与 [安全政策](SECURITY.md)

## 许可证

Knotu 源码采用 [MIT 许可证](LICENSE)。第三方图标及其许可见 [品牌图标声明](apps/web/brands/NOTICE.txt) 和 [Lucide 声明](apps/web/Lucide.txt)。品牌名称与标志归各自权利人所有。
