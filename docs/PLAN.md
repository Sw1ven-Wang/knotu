# Weave 第一阶段开发计划

开发分支：`Sw1ven-Wang/dev_work`。实现：Codex；审查：Claude Code；协调：总指挥（不写产品代码）。
每个里程碑完成后：审查 → 返工 → 本地提交。只提交到本地，不推送。

资源约束：本机 7.8G 内存、3 核。同一时间最多 2 个 Agent 会话（含审查者）；"并行"阶段最多 2 个实现会话同时跑，审查排在其后。

| 里程碑 | 内容 | 方式 |
|---|---|---|
| M0 基线 | 导入 v24 原样提交；改名 Weave；删除 live API 模式、旧数据迁移、线上站点配对；建立 npm workspaces 骨架与 Node 24 环境；加入 docs | 串行 |
| M1 core | 把 v24 的纯逻辑（条件表达式、字段映射、契约校验、图校验、路由、join/loop/stream 状态机）抽成 `packages/core`（TS，无 I/O）+ 单元测试；web 通过 IIFE 包使用 | 串行 |
| M2 server | Node server：SQLite 模型、REST + WebSocket、本机令牌、静态提供 web；调度器移到服务端（事务化）；用"假 CLI"跑通端到端；web 改为调用 server，去掉 localStorage 断点与 relay_cli.py | 串行 |
| M3 适配器 | codex / claude / antigravity 适配器：会话 id、resume、stream 事件归一化、提供方配置注入、Windows 启动；会话策略 fresh/run/persistent；面板会话查看与结束后接管 | 可按 CLI 并行（子 worktree） |
| M4 通信 | MCP 服务与 `weave_submit/delegate/reply/send`；通道、委托等待与 resume、委托环检测、预算熔断；无提交时的提醒；指导者委托编排 | 串行（依赖 M3） |
| M5 讨论与共享 | 讨论节点、`weave_discuss_say`、压缩后共享 `context_summary`；AI 编排助手认识新节点 | 可与 M6 并行 |
| M6 产物与隔离 | worktree 隔离、产物哈希快照、合并流程；端到端真实 CLI 冒烟测试（Windows + Linux） | 可与 M5 并行 |

## 第一阶段状态

- M0–M2 已完成基线、核心状态机、本机执行服务与恢复。
- M3–M5 已完成 CLI 适配、会话、委托通信、讨论和共享摘要。
- M6 实现 Git worktree、产物快照、冲突处理和审核后发布。实机验证范围与 Windows 待办见 [验证清单](windows-verification.md)。


M6.1 完成第一阶段返工，包括 Git 调用约束、Antigravity 命令验证、子目录 cwd、持久 worktree 互斥、历史引用回收及默认隔离。Windows 的实现仍需按实机清单验证。后续项目包括问答工具 ask、远程 Runner、共享任务池、A2A、Windows 实机验收与 macOS 支持。

## 远程 Runner 后续设计

定义由执行端分配及回收的工作区租约、产物句柄与校验后的上传下载、带 Runner 身份的派发登记和可恢复事件游标。远端回合的取消应有确认，工具回调须绑定到派发与执行端身份。管理会话和无关提供方的密钥继续留在编排端，执行端仅接收该回合所需的凭据引用。

### 后续事项 · 可写任务池

可写工人需要按 item 和 attempt 分配的受控检出、可验基线与产物、明确的中断重放，以及隔离检出回收。合并冲突和重新审核需以真实 Git 夹具验证。
