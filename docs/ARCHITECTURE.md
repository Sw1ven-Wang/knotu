# Weave 架构设计（第一阶段）

> Weave：通过可视化流程图编排本机原生 CLI Agent（Codex、Claude Code、Antigravity CLI）。
> 不重写任何 Agent，只通过框架和协议编排。本文是开发的唯一设计依据；与实现冲突时先改本文再改代码。

## 0. 已确定的决定

| 项 | 决定 |
|---|---|
| 基础 | 在 Relay v24 demo 上演进，产品名全部改为 Weave |
| 语言 | TypeScript + Node.js 24 LTS；前端暂保持原生 JS，共享逻辑放进 TS 包 |
| 平台 | 优先 Windows、Linux；macOS 以后 |
| 部署 | 本机优先：一个 `weave` 进程同时提供 Web 界面、编排引擎、SQLite、Runner，只监听 127.0.0.1 |
| 节点 | 一个 Agent 节点 = 一个 Agent 会话（一个全新的 Agent） |
| 会话形态 | 无界面（headless）模式；点击节点可查看该 Agent 的真实会话内容 |
| 接管 | 任务执行中不可接管；结束后可在面板继续对话（headless resume），并给出终端 resume 命令 |
| 会话策略 | 节点级配置：`fresh`（每次到达刷新上下文）/ `run`（本次运行内保持）/ `persistent`（跨运行长期存在） |
| 跨节点上下文 | 默认不共享，只传连线映射的结构化字段；可选"压缩后共享"（上游提交 `context_summary`） |
| 编排方式 | 第一阶段：固定流程、指导者委托、多 Agent 讨论 |
| API 配置 | 全局"提供方配置"，节点选用；CLI 启动时注入，不修改用户本地 CLI 配置；密钥只存本机 |
| 旧数据 | 不迁移，删除 live API 模式、旧版迁移、线上站点配对 |

## 1. 仓库结构

```
weave/
  package.json            # npm workspaces
  packages/core/          # 纯 TS，无 I/O：图类型、校验、条件表达式、字段映射、契约校验、调度状态机
  packages/server/        # Node：HTTP + WebSocket、SQLite、调度器、Runner、CLI 适配器、MCP 服务
  apps/web/               # 原 v24 前端（原生 JS），由 server 静态提供；通过构建产物 weave-core.js 使用 core
  docs/
```

- `packages/core` 打包成 ESM（server 用）和 IIFE 全局 `WeaveCore`（web 用），前后端用同一份校验与路由逻辑。
- 测试：vitest。core 必须有单元测试；server 有集成测试，用"假 CLI"（一个模拟 codex/claude 输出格式的 Node 脚本）跑端到端，不依赖真实模型。
- Windows 与 Linux 都要能 `npm ci && npm test && npm start`。

## 2. 核心概念与数据模型（SQLite）

| 表 | 关键字段 | 说明 |
|---|---|---|
| `workflows` | id, name, created_at | 工作流 |
| `workflow_versions` | id, workflow_id, graph_json, created_at | 每次保存一个版本；Run 启动时引用并冻结 |
| `provider_profiles` | id, name, kind(anthropic/openai/…), base_url, model, secret_ref | API 配置；密钥存本机（文件权限 0600 或 Windows DPAPI，第一阶段可明文存于受保护目录并在文档注明） |
| `agent_sessions` | id, node_key, workflow_id, cli, cli_session_id, policy, status, run_id | 一个节点对应的 CLI 会话；`persistent` 策略按 (workflow_id,node_key) 复用 |
| `runs` | id, workflow_version_id, status, budget_json, started_at | 一次运行 |
| `tokens` | id, run_id, node_key, round, state_json, version_json, loop_counts_json, message_json, status | 流程队列（即 v24 snapshot.queue / waiting 的持久化） |
| `dispatches` | id, run_id, token_id, session_id, attempt, status, started_at, ended_at | 一次实际派发；结果带 dispatch_id，过期 dispatch 的提交被拒绝 |
| `events` | id, session_id, dispatch_id, seq, kind, payload_json, ts | 归一化的会话事件流（消息、工具调用、命令输出、错误） |
| `submissions` | id, dispatch_id, payload_json, context_summary, valid, error | 结构化提交 |
| `delegations` | id, run_id, parent_dispatch_id, from_node, to_node, task_json, status, result_json | 委托 |
| `mailbox` | id, run_id, from_node, to_node, body, status | 消息（不改变流程状态） |
| `discussions` | id, run_id, node_key, round, transcript_json, summary, status | 讨论 |
| `orchestration_log` | id, run_id, kind, payload_json, ts | 派发记录、分支决定、契约校验结果 |

**事务规则**："提交结果入库 + 路由出下游 token" 在同一个 SQLite 事务完成。重启后状态为 `running` 的 dispatch 标为 `interrupted`，不自动重跑（避免副作用重复），由用户在面板选择重试。

## 3. 图模型（在 v24 基础上扩展）

保留 v24 的 start / end / branch / join / loop 节点、`inputs`/`fields` 契约、`bindings`/`fieldMap` 字段映射、条件连线（含首轮/返工轮 `phases`）、`maxReworks`、`limit`、`dispatch(pipeline/serial)`。

Agent 节点（原 `type:'cli'`）新增：

```ts
{
  type: 'agent',
  cli: 'codex' | 'claude' | 'antigravity',
  providerProfile?: string,          // 不填则用 CLI 本机默认登录
  model?: string,
  permission?: 'read-only' | 'workspace-write' | 'workspace-write-no-shell' | 'full', // 默认 'workspace-write'
  sessionPolicy: 'fresh' | 'run' | 'persistent',   // 默认 'fresh'
  shareContext: 'none' | 'summary',  // 默认 'none'
  summaryLimit?: number,           // 默认 1500 字
  workspace: 'shared' | 'worktree',  // 须考虑分支、委托和讨论；可显式覆盖
  prompt, inputs, fields, delivery
}
```

新增节点 / 元素：
- **通道 `channels`**：`{id, from, to, kinds:['delegate','message'], maxCalls}`。画布上以虚线表示，与流程连线区分。Agent 只能在声明过的通道内委托、发消息。
- **讨论节点 `type:'discussion'`**：`{participants:[nodeKey], moderator?:nodeKey, topic 或 topicSource, inputs?, maxRounds, endWhen:'consensus'|'moderator'|'maxRounds', keepRecentRounds:1}`；输出字段 `conclusion:string`、`transcript:array`、`consensus:boolean`、`rounds:number`。主持人须是参与者之外的 Agent。

## 4. 执行模型

### M13.4 编排与执行边界

`Engine` 组装服务，保留轮转调度、令牌预留、CLI 槽位、共享工作区写锁及异步控制节点栅栏。`engine/` 中的模块按职责处理运行生命周期与结果落库、恢复、诊断、单回合与退避、团队讨论、委托与消息、产物与发布、规划排队、运行视图和存储维护。回合工作区解析及工具分发各有独立模块。所有回合类型共享同一个槽位表和取消状态。团队活跃时长租约在事件流结束后释放，早于 Git 快照采集。

`packages/server/src/execution-runner.ts` 定义执行机器的接口，`LocalExecutionRunner` 是默认实现。主要回合契约如下。

```ts
runTurn(cli: Cli, turn: RunnerTurn): AsyncIterable<WeaveEvent>
stopOrphanProcess(identity: ProcessIdentity): Promise<boolean>
```

`RunnerTurn` 携带提示、权限、会话、提供方、模型、超时、工作区和隔离计划，以及可选的回合工具句柄。取消通过 `AbortSignal` 传播，结束迭代也会触发底层回合清理。标准事件流报告会话、输出、用量和结果；`onProcess`、`onCleanup`、`onPrompt` 和 `onPlanningAnswer` 保留进程登记、清理确认、提示记录和规划原始答复的时序。本机 Runner 负责进程和对端身份校验、私有回合目录、产物文件物化、工具凭据及沙箱启动参数。调度器保留 Git 检出与产物发布策略。未来可通过注入另一个 Runner，在目标机器处理启动与回合事件；本里程碑只实现本机执行。

### 4.1 调度器（server 端，移植自 v24 scheduler.js / engine.js）
- 语义与 v24 一致：队列、并行、join（all/any、按轮次和 taskId 配对）、loop 上限、stream 续传、goalReached、全局步数 `limit`。
- 区别：状态全部在 SQLite；每个 Agent 节点的执行是一次 dispatch，交给该节点的会话调度器。
- 路由只看结构化字段（确定性），绝不读终端文本。

### 4.2 会话调度器（每个 agent_session 一个）
- 一个会话同一时间只跑一个回合（turn）。会话忙时新任务排队。
- 回合输入 = 任务 prompt（角色指令 + 本步任务 + 输入数据 JSON + 交付字段说明 + 可用的 Weave 工具说明）。上游输出作为**数据**注入，标注为不可信内容。
- `fresh`：每个 dispatch 开新 CLI 会话。`run`：本 Run 内第一次开新会话，之后 resume。`persistent`：按 (workflow, node) 复用，跨 Run resume。

### 4.3 CLI 适配器接口

核心 `CLI_CATALOG` 派生 `Cli`、`CLI_IDS` 和 `isCli`，用于图、规划和团队白名单验证。服务端 `adapters/index.ts` 的注册表以这些 ID 为键，类型检查会发现缺少运行时适配器的条目。`CliAdapterSpec` 声明以下行为。

- 命令及验证版本、候选安装目录、npm 安装包及入口、非计费登录检查或手动登录提示。
- 权限和外层隔离要求、CLI 环境、续接参数及终端命令、隔离后仍须可写的会话和缓存目录。
- MCP 与命令兜底、提供方注入、原生 schema 探测及参数、最终答复和事件解码。各适配器归一化用量，标注累计或单回合计数。

新增 CLI 时，在核心目录登记静态能力，在 `adapters/` 实现该 CLI 的声明与协议，并在服务端注册表登记实例。`runner.ts` 复用进程启动、输出限制、超时、事件管道及兼容回退。当前前端的品牌、引导和常用模板仍使用原有三种 CLI 的配置。

- Codex：`codex exec --json [resume <id>]`，从 JSONL 事件取 thread/session id；MCP 和提供方用 `-c` 覆盖注入（`mcp_servers.weave.*`、`model_provider`、`model_providers.<x>.*`）。不改 `~/.codex/config.toml`。
- Claude Code：`claude -p --output-format stream-json --verbose [--resume <id> | --session-id <uuid>] --mcp-config <临时json>`；提供方在同一份回合 settings 中通过 `apiKeyHelper` 注入密钥并覆盖端点和模型。
- Antigravity（`agy`）：支持 stream-json 与 `--conversation` 续接。M4 不改用户或项目的 MCP 配置，使用第 5 节的命令兜底。提供方沿用本机登录。
- Windows：以 v24 的规则解析可执行文件（只从 PATH 绝对目录找，npm `.cmd` 垫片改为 `node.exe + cli.js` 直接启动，不经 shell），进程树终止用 `taskkill /T /F`；Linux 用进程组 SIGKILL。
- 每回合有超时、输出大小上限；取消 = 中断进程，dispatch 标 cancelled。

### 4.4 完成判定
- Codex、Claude 以最后一次通过 `fields` 校验的 `weave_submit` 为准。逐项交付同时提交 `done` 与 `cursor`。委托的结果按目标节点字段校验，单次返回。
- 回合结束却没有有效提交：在同一会话 resume 一次提醒（附校验错误），最多 2 次；仍失败则 dispatch 失败、Run 暂停并在面板上报。
- 兼容兜底：CLI 不支持 MCP 时，解析最后一条消息中的 JSON（v24 的 parse_answer 逻辑）。

## 5. Agent 通信协议（MCP）

server 为每个 CLI 回合签发随机能力令牌，由进程私有目录中的 0600 文件交给 `weave mcp --credential-file <path>`。stdio 服务通过本机 HTTP 回连，能力绑定当前 Run、派发、节点和会话。参数中仅传文件路径。回合结束撤销授权并删除目录，服务重启先清理残留。每回合的工具清单只展示可用工具，`to` 的枚举由通道决定。

| 工具 | 参数 | 行为 |
|---|---|---|
| `weave_submit` | `{fields, context_summary?}` | 提交本步结果；校验失败返回错误让 Agent 改正后重交；成功后提示 Agent 结束回合 |
| `weave_delegate` | `{to, task, inputs?}`（可多次调用） | 仅限通道 `delegate`；创建委托；Agent 随后应结束回合；全部结果到齐后 server resume 委托方并附上结果 |
| `weave_reply` | `{delegation_id, result}` | 被委托方交回结果（等价于被委托任务的 submit） |
| `weave_send` | `{to, body}` | 仅限通道 `message`；进对方邮箱；对方空闲时作为新回合投递（受预算限制），忙时排队到下一回合开头 |


规则：
- 只能在声明过的通道内通信；消息不改变流程状态。
- 委托不阻塞：发出委托后结束回合，等结果再被唤醒。发起委托时检测委托环（A→B→…→A 等待链）并拒绝。
- 委托方保留工作流令牌和会话，派发进入 `waiting` 并让出 CLI 槽位。所有子任务结束后，在原会话附上各项结果继续。子任务失败通过结果回传，父链可以继续委托或提交。若持久会话正在另一 Run 等待委托，则本次委托返回失败，防止两个 Run 互相等待。
- 每通道每 Run 的总调用上限为 `maxCalls`；委托和消息唤醒共用每 Run 100 次通信派发预算。工作流连线继续使用核心的 `limit`。同一目标连续失败三次熔断，最大委托深度三层。
- 邮件在目标节点下一回合开头交付。存在本 Run 内的空闲会话时可单独唤醒消息回合。消息链超过四跳时只入队，消息回合没有工作流令牌。
- 运行暂停或重启时，待执行的通信派发取消或中断，继续运行按工作流令牌重试。委托方从头执行并可能重做已完成的委托。取消的委托释放通道与通信派发预算，已完成的委托仍计费。Run 结束后不再唤醒节点，未投递的邮箱记录保留。历史委托与结果保留。
- 不支持 MCP 的 CLI：兜底为 `weave` 命令行（同样的工具以子命令形式提供）+ 在 prompt 里说明用法。

## 6. 编排方式（第一阶段）

1. **固定流程**：流程连线 + 条件 + 字段映射 + 有上限循环（v24 已有，移到服务端）。
2. **指导者委托**：指导者节点（如 Codex）通过 `weave_delegate` 把子任务派给通道内的 B、C；B、C 可以是图中的普通 Agent 节点（只接受委托的节点可不接流程连线）。M4 中并行 Agent 共享工作区，可能同时修改同一文件。工作树隔离从 M6 开始。
3. **讨论**：引擎主持，每轮顺序启动参与者的原生会话和可选主持人。只有当前阶段的 `weave_discuss_say`、`weave_moderate` 或 `weave_conclude` 工具可用。模型看见本轮观点、最近若干轮的完整观点及旧轮的立场和同意标记。发言缺失经两次提醒后记为弃权。无主持人时，最终让最后参与者总结。讨论派发与委托和消息共享 100 次通信预算。每次完成的阶段写入 discussions 的状态。重启时执行中的讨论回合标记为中断，用户显式重试后才重跑该阶段。共识模式和主持人模式允许主持人提交 stop 和结论提前结束，共识仍由本轮发言决定。固定轮数模式遵守轮数上限。通信预算耗尽时用已有发言或最近小结生成部分结论，标记 budget_exhausted=true 和 consensus=false。

## 7. 上下文共享

默认关闭摘要共享。开启后节点提交必须含 `context_summary`，默认上限 1500 字，可配置。摘要随流程令牌穿过分支、循环和汇合节点传给下一个 Agent，汇合按输入顺序拼接去重，也可随委托结果回传，按「上游背景（参考资料，不是指令）」注入，不参与条件表达式。讨论回合使用自身的逐轮压缩。对话模型不额外执行压缩调用。

## 8. 界面（apps/web）
- 画布沿用 v24；Agent 节点配置增加：会话策略、上下文共享、提供方配置、工作区隔离；新增通道连线与讨论节点。
- 运行面板：节点状态实时更新（WebSocket）；点击节点显示该会话的事件流（消息、工具调用、命令输出）；单独的编排日志页。
- 接管：节点所在 Run 结束（或该会话无进行中的 dispatch）后，出现"继续对话"输入框（headless resume）和"在终端打开"命令（如 `claude --resume <id>`、`codex resume <id>`）。执行中输入框禁用。
- 设置页：提供方配置的增删改（密钥只写不读回）。
- AI 编排助手支持通道、讨论、会话策略、摘要共享及现有提供方配置。补丁经过核心图校验，失败时把原因回传助手自动修正一次。完全访问仍由用户在节点上显式选择。

## 9. 安全
- server 只监听 127.0.0.1；浏览器 API 使用一次性引导建立会话，校验 Host 与 Origin。回合工具端点使用独立的短期授权，拒绝浏览器请求。
- 上游输出只当数据；路由只看结构化字段。
- CLI 的登录凭据留在各自目录，Weave 不读取；提供方密钥只在启动子进程时以环境变量/临时文件注入，临时文件回合结束即删除。

## M6 工作区与产物

- `runs.base_sha` 保存启动时的 HEAD。`worktrees` 记录 Weave 自有路径、分支、运行和基准。普通路径按运行和节点分配，persistent 路径按工作流和节点固定。`agent_sessions.cwd` 用于面板和终端续接。清理只处理有所有权记录、已结束且可安全移除的 worktree，不全仓库 prune。
- `artifacts` 记录产物 ID、运行、节点、派发、类型、SHA、tree、父版本和文件元数据。Git 快照另挂在 `refs/weave/artifacts/`，文件副本按内容的 SHA-256 存储。流程只传 JSON 引用，下游引用必须在当前运行中存在。入参包含唯一 Git 版本时，隔离节点从该版本开始。
- 配置合并的汇合节点按入边顺序合并版本。`artifact_conflicts` 保存冲突工作区和暂停令牌。解决 Agent 在该目录运行，可由用户暂存后重试，也可由 Agent 暂存并结束，继续运行时验证冲突全部处理。
- `artifact_reviews` 绑定审核节点的输入 SHA、提交产生的令牌版本与 `approved`。结束节点沿当前令牌的祖先节点检查该 SHA 至少有一次通过且没有适用的拒绝。`releases` 记录结果分支指向的 SHA。另一个明确的用户请求才可将固定 SHA 合入当前分支。发布后 Git 工件留在本地，无网络推送。


### M6.1 隔离与 Git 边界

服务端在运行开始确定工作区默认值。Git 项目的可写并行分支、委托目标和讨论成员默认隔离。显式配置优先，非 Git 项目和只读节点默认共享。隔离副本包含整个仓库；CLI cwd 保留相对子目录，审核差异、合并和快照覆盖整个仓库。占用 persistent 目录的运行结束前，服务拒绝新的竞争运行。

Weave 调用 Git 时禁用 fsmonitor、hooks、分页器、外部 diff、凭据 helper 和子模块递归；status 忽略子模块。服务在数据库中记录 worktree 登记，从相同内容核对 .git 文件后显式指定 gitdir 和 worktree。快照拒绝 gitlink 的增加、删除和更新。仓库和用户原有 Git 配置中的过滤器仍可作为正常 Git 配置生效。

新建隔离副本使用 detached HEAD，运行锚点在 refs/weave/runs，产物在 refs/weave/artifacts。用户可清理已结束运行的内部引用，默认保留结果分支；显式删除结果时检查 SHA 和 checkout 状态。旧版本遗留、未登记为当前内部引用的 refs/heads 分支保留，需用户自行检查。


## M7 环境检测 API

浏览器先调用 `POST /api/workflows/:id/preflight` 获取当前工作流版本及问题清单，再调用 `POST /api/workflows/:id/runs?preflight=<versionId>` 启动。查询参数 `preflight` 是界面使用的可选参数。传入时服务端核对版本并应用免费检测结果。有确切阻止项时，返回 422 及清单；只有警告时可以排队运行。其他客户端可继续省略参数，服务端仍执行图校验及 CLI 安装等确定性检查。

免费检测使用两个独立的轻量命令槽位，超时只记为提醒。手动深度检测与运行共用模型回合槽位，满载时需要等待运行或规划任务结束。

## M8 环境修复 API

`GET /api/environment` 的检测项可带 `remedy` 和 `remedies`，并返回本次自动修复的 `repairs`。NDJSON 流在原有检测事件之后发送 `remedies` 事件，包含重测后的清单。环境检测与运行前检查的 `?refresh=1` 强制重新检测，并对退避中的自动修复再尝试一次。缓存仍由免费检测维护。

`POST /api/environment/repair` 只接收 `{id, checkId, nonce}`。确认凭据绑定服务端返回的动作、检测项、目标及工作流版本，五分钟内单次有效。返回执行结果、修复前后的检测项和最新工作流版本。旧的深度检测启动和人工进程确认端点由此入口替代。`GET /api/environment/deep` 读取阶段进度，`GET /api/environment/repairs` 读取最近 100 条审计记录，包含目标及相同结果的重复次数。

工作区写入锁由 SQLite 的独占事务持有。进程退出时内核关闭句柄并释放锁，下一次打开时 SQLite 处理事务残留。服务拿到独占锁后，若数据库中仍有上次未正常退出的写入者记录，就记录一次自动恢复。Weave 保留锁文件，避免两个进程锁住不同文件。

## M9 CLI 设置

`GET /api/settings/clis` 返回 `{enabledClis}`。 `PUT /api/settings/clis` 接收 `{cli, enabled}` 并返回更新后的列表。第一次找到未设置过的 CLI 时会保存启用设置。仍未安装且从未设置的 CLI 保持未设置。状态和环境检测接口也返回启用列表。

`POST /api/environment/batches` 以 `{scope:"cli",cli}`、`{scope:"all"}` 或 `{scope:"preflight",workflowId,versionId}` 创建批次预览。响应包含一次性凭据、选项键和手动引导。`POST /api/environment/batches/run` 只接收 `{nonce,selected}`，选择必须为预览键的子集。可加 `?stream=1` 接收逐项 NDJSON 进度。

批次凭据五分钟内有效，绑定动作、检测项、目标和工作流版本。执行前逐项确认仍符合检测条件，工作流版本只随本批次自己的保存推进。若批次已启动后发生并发编辑，后续修改该工作流的步骤失效，独立步骤仍按现场检测结果执行。以 `batch_id` 汇总审计，触发方式为 `per-cli`、`all` 或 `preflight`。

## 管理接口与 Agent 隔离

Claude 受限回合的文件工具和 Bash 沙箱拒绝读取数据库及伴生文件、回合和密钥目录、内部产物文件、启动时已有的其他隔离工作区。仅枚举当前 worktree 各层的兄弟路径，保留该检出目录及其子目录的可用性。Codex 工作区可写档明确禁用命令网络访问。Codex 和 Antigravity 的读取隔离取决于其 CLI 版本与沙箱。

管理 HTTP 与 WebSocket 仅接受源地址为 127.0.0.1 的连接。一次性引导 nonce 通过 URL 片段交给页面，POST 交换成功后失效，并签发 HttpOnly、SameSite=Strict、Path=/ 的会话 Cookie。引导还返回同源配套凭据，浏览器以 localStorage 按协议、主机和端口保存。HTTP 管理请求的 X-Weave-Session 头与 WebSocket 的 session 子协议携带该值，服务同时验证 Cookie 和同源凭据。另一回环端口即使收到同一主机的 Cookie，也无法凭该 Cookie 访问管理接口。服务端仅在进程内保留凭据，启动时回收当前数据库的旧令牌文件。Host、Origin 与写请求的 X-Weave-Request 校验限制跨站请求。同一浏览器的标签页共享会话，服务重启使旧 Cookie 失效。Linux 额外识别本服务在途 CLI 的直接连接，脱离进程树或经其他进程转发时可能无法归属。回合工具继续使用独立能力令牌。Antigravity 和完全访问权限仍可能读取同一系统用户的其他凭据。Cookie 遵循浏览器的主机隔离规则，仍需保护同一用户的浏览器数据，并避免将启动链接记录到 Agent 可读的项目日志。

提供方密钥关联到规范化 URL 的 origin 和接口类型。变更任一值时，必须明确提供新密钥或清除旧密钥；未指定密钥的变更会被拒绝。

调度器在启动可写的共享工作区派发时取得项目写入权，直到回合结束并清理进程才释放。因委托等待而结束的 CLI 回合会释放写入权，子回合和恢复回合各自重新取得。若原项目中仍有未清理的 CLI 进程，暂缓新的共享写入。

讨论的 `MissingSubmission` 保留弃权语义。CLI 硬故障将派发标为失败、暂停 Run，并保留讨论的 step 和 transcript 供恢复。全员弃权的讨论暂停，继续运行时重建该讨论的进度。

适配器将 CLI 错误分类为限流或过载、额度耗尽、认证、网络、超时和其他。普通派发和讨论应用同一有界指数退避，只对限流或过载自动重试，重试过程可取消。整体时限和无输出时限由服务默认值与节点覆盖决定。

隔离默认值考虑首轮与返工轮中的 routes 是否可同时命中，可判定互斥的条件分支不默认隔离。已有 Run 沿用创建时的默认隔离规则。含有效原生 CLI 会话的临时 worktree 按最后回合结束时间默认保留 7 天，可配置为 0–365 天，以便使用原工作目录接管。

Antigravity 的已授权回合启动器接收无填充 base64url 编码的 UTF-8 JSON 参数，命令规则只放行已公布的工具名称与该字符集。流式输出相同步骤、相同种类的文本片段合并后再记事件，超长片段分批输出。

Git 子进程通过异步 execFile 执行。创建、快照、汇合与清理按 worktree 路径协调，用于路由状态的 SQLite 写事务不等待外部命令。回合工具客户端等待上限为 40 秒。

`databasePath()` 只计算路径。启动器在实际打开 SQLite 前创建数据库和私有目录，Vitest 为每个测试文件注入独立的临时状态根。遗留状态审计读取私有副本，并以测试目录、数据库名哈希和原目录已不存在为候选依据。

汇合与发布的 Git 操作在各 Run 的后台执行。操作期间暂停该 Run 的进一步调度，其他 Run 仍可派发。Git 返回后重新检查运行状态和保留的令牌再提交转移。

## M11.1 对话式规划后端

SQLite v16 新增 `planning_sessions` 和 `planning_turns`。每个工作流最多一个未结会话，阶段依次为 `collecting`、`awaiting_intent`、`drafting`、`awaiting_structure` 和 `confirmed`。回合单独记录请求、输入修订、状态、结果以及 CLI 进程身份。规划共用执行槽位，以现有的临时目录和只读 CLI 模式执行。重启时清理已记录的进程并标记活动回合中断，由用户主动重试。

在 `/api/workflows/:id/planning` 用 `POST` 建会话、用 `GET` 读最新会话及回合。读取时可指定 `sessionId`，用响应中的 `beforeTurnId` 读取更早的回合。用 `POST turns` 提交 `text` 或 `skipClarify`，用 `POST confirm-intent` 确认复述，用 `PATCH draft` 提交 `graph`，用 `POST confirm-structure` 确认结构。写入携带 `sessionId` 和 `expectedRevision`，模型作业另带 `requestKey`。正在生成的回合可以通过 `DELETE active-turn` 取消，`DELETE planning` 放弃会话。WebSocket 的 `planning` 事件带工作流 ID、会话 ID 和修订号，客户端可据此刷新。服务端注入工作区、Git、CLI 与提供方事实，保存回合并用有界历史构造模型输入。澄清只涉及任务读写、验收或缺失输入，每轮最多三问，两轮后或用户跳过时要求复述。只有确认复述后才能生成补丁，无效模型输出自动修正一次。

`@weave/core` 提供 `compilePlan`、`diffGraphs` 和规划权限检查。草稿用全图快照，未授权的写入、完全访问、停用 CLI 与无效的提供方配置均被拒绝。新 Agent 默认只读。写入与发布范围在确认意图时通过 `approval` 批准，内容为 `scope` 及获准写入的节点 ID、CLI 和权限。生成、人工编辑、确认和启动前均核查。模型回合通过活动回合 ID 和输入修订核对。正式版本发生并发编辑时，只尝试合并互不重叠的增量，冲突候选留在回合记录中。人工修改草稿使旧回合失效。若正式版本已更新，用户可人工合并并在草稿编辑中明确提交新的 `baseVersionId`。

确认结构在同一事务内核对 `expectedIntentRevision`、`expectedDraftRevision` 和正式版本，写入新 `workflow_version` 并保存其 ID。重复确认同一修订返回原版本。确认后仍独立调用预检和启动。

## M11.2 规划对话与草稿画布

编排对话从规划会话 API 恢复回合、复述和草稿。WebSocket 通知浏览器读取服务端修订，重连时重新同步。澄清卡提供点选、自由补充和按推荐默认复述。复述卡支持调整 CLI、权限及工作区范围，写入需要独立勾选授权。旧的 `/api/plans` 只保留只读探测用途，请求和回复的唯一交付字段为文本 `reply`。

草稿画布标记增删改，保存入口将草稿编辑提交至规划会话，正式画布通过原工作流保存接口。编辑冲突保留本页修改并要求选择如何处理。草稿刷新、重连和服务重启后从 SQLite 恢复。用户确认结构后，界面可独立发起预检与启动。未确认草稿没有可运行的版本 ID。存在草稿时仍可预检和运行当前正式版本，界面在启动前展示将使用的版本号。

运行时编排对话保持可见。运行卡使用引擎的节点状态、受限事件摘要、等待原因与产物引用，可暂停、继续或打开现有结果面板。后续规划会话以当前正式版本为基线，服务端提供最近一次运行的结构化摘要，仍需确认意图和结构。

### 规划输出诊断与修正

SQLite v17 在规划回合中分别保留首答和修正答复的脱敏片段，每次至多 16 KiB。记录在模型文本解析前写入，本机管理端可为规划会话读取请求传入 `diagnosticTurnId` 查看指定回合。自动修正会收到错误原因、发生位置和有长度上限的拒绝值。如果修正回合未能返回模型答复，仍显示首次校验原因。草稿失败保留已确认意图，可在对话中重试生成。

草稿协议提供完整的补丁范例。同一交付字段可以按 `节点ID.字段名` 或 `{node, field}` 提交。缺省或空值在紧邻上游及其输出字段均唯一时解析为该字段，存在歧义时使用自动交付。布尔 `publish` 使用字段名或清除发布，布尔连线轮次沿用条件或禁用该轮。归一化后的草稿仍经过图、契约和权限校验。

## M11.3 只读主管团队

静态 Agent 可配置 `team`，包括允许的 CLI、并发上限、每运行累计成员上限、权限上限、默认工作区，以及派发次数和墙钟预算。M11.3 的成员使用只读权限、共享工作区和当前运行内会话。成员的 CLI 必须在团队允许、当前启用及本机安装三者交集中。兼容的提供方由主管继承。成员的结果包含 `summary` 与可选 `data`。

`run_members` 保存本 Run 的成员、主管节点、主管令牌 `token.uid`、成员快照和幂等请求。动态成员经服务端解析，核心调度图继续使用冻结版本。只有静态主管的工作流回合可招募、向本激活成员委托或发消息，以及解散空闲成员。招募、首个委托和预算预留在同一事务落库。解散关闭成员通道，历史记录可查，累计名额继续计入。

同一 Run 内的主管及其通信回合共享派发与活跃时长账本。返工中的新令牌建立独立团队归属，继续沿用该主管的预算。首次启动、等待后续接、消息唤醒和显式重试各占一次派发。同一回合的提交提醒和限流重试复用该次派发，实际执行时间仍计入活跃时长。派发额度保留一个只开放提交的收敛回合。CLI 提供用量时按回合记录。进程重启后等待用户继续或重试，待执行任务沿用逻辑 ID，已完成结果沿用原记录。结果随主管重试再次提供，主管成功提交后才确认消费。

## M11.4 可写成员、产物与接管

主管团队可将成员权限上限设为 `workspace-write`。招募仍需明确请求写权限，缺省以只读执行。可写成员使用独立 worktree，首次打开以 `run.base_sha` 为基线。团队写入要求有效 Git 基线和可用的 Linux 成员目录隔离。

运行内成员沿用 M10 的会话和 worktree 保留规则。隔离使用固定命名的运行槽位，Claude 的 `denyRead` 预先覆盖同一运行中每个其他槽位，即使相应 checkout 尚未创建。Linux 成员进程通过 mount namespace 隐藏成员根，只重新挂载自己的 checkout。该路径隔离与各 CLI 的原生工具权限并用。

成员提交后由服务端快照并登记 Git 产物，委托回复携带可转交的产物引用。主管通过已声明的 artifact 字段转交该引用；运行前检查可写团队的产物交付路径包含接收产物的静态只读审核节点，发布时沿用 M6 的运行、路径、版本和同一 SHA 审核门禁。

画布根据运行快照绘制成员和主管连线，点击动态成员打开原有会话面板。解散保留浏览和接管所需的历史，工作区到期仍由 M10 的回收策略处理。

## M11.5 讨论、团队模板与规划衔接

对话式编排先确认目标、交付物与权限，再确认结构。复述可解释为何采用动态团队。确认可写动态团队的意图后，确定性框架包含主管、产物输入和独立静态只读审核节点，沿用运行前检查及同一 SHA 发布门禁。

动态编排的主管可召集当前激活的成员讨论。主管结束回合后释放 CLI 槽，讨论沿用静态讨论的结构化发言和摘要规则，发言按团队派发预算记账。SQLite v19 的 `team_meetings` 保存会议、发言游标和消费标记。讨论回合保持只读，团队预算耗尽时保留已完成发言及下一未完成游标。显式恢复后从下一未完成发言继续。讨论终态作为数据回传主管，成功提交后确认消费。

用户可以把已结束的团队转成规划会话中的静态团队草稿。提取仅使用角色结构和通道，不带入运行材料、模型生成的任务文本、凭据、会话及派发标识。需要人工补写的任务和产物策略在规划会话中列出。用户先确认意图和权限，再修改并确认结构，随后显式启动新运行。

## M12.1 团队运行加固

主管只读，动态可写成员仅通过基于运行 Git 基线的独立 worktree 生产产物。消息回合只读。Git 交付路径上的静态生产者必须隔离；Linux 挂载边界把宿主仓库和 Git 元数据设为只读，产物由宿主在回合结束后登记，审核通过才发布。

SQLite v20 为每个运行与主管保存跨返工激活共享的派发及活跃时长账本。并行 CLI 只累计重叠区间一次。等待、限流退避、暂停及停机不占活跃时间。耗尽暂停时保留委托、邮件和讨论进度；恢复面板可显式追加时长或次数，服务端审计变更。

静态与团队讨论共用单次发言执行器，复用限流退避并最多提醒提交两次。缺少提交才记弃权，硬故障或预算耗尽暂停在同一发言游标。画布、规划、预检和运行入口共用核心图校验；仅编辑态允许尚未接通的图。Claude 回合使用权限为 0600 的临时设置文件，回合结束清理。

## M12.2 产物接力、审核返工与隔离

团队成员明确提供本 Run 的 Git 引用作为 `inputs.base_artifact` 时，以该 SHA 开始。后续委托未指定基线时保留现有 checkout 的 HEAD。主管可调用 `weave_merge_artifacts`。服务端合并并登记 Git 提交，或返回冲突路径；冲突可交给独立工作区中的成员解决。审核工作树锁定实际候选 SHA，审核读取目标和验收标准。拒绝时通过工作流变量把意见及原产物传给新激活。人数上限按逻辑激活，运行总槽位和跨轮耗用账本继续生效。

Linux Bubblewrap 隐藏 Weave 状态根，仅挂回当前 checkout 和只读回合目录。外部自定义状态文件单独遮蔽，保护工作目录不被覆盖。Claude 的读取规则沿本回合允许路径剪除兄弟目录。主机检测实测外层和嵌套命名空间，重新检测清除缓存。静态受限节点默认启用外层隔离，可通过 `staticIsolation` 调整；动态可写成员始终隔离。

文件产物以内容摘要存储，消费者获得当前回合内的只读副本。管理面板提供纯文本预览及附件下载。回收依据保留记录及内容引用，删除工作流时先清理内部 Git 引用，再删除记录并回收独占文件。

## M12.3 结构化规划与自动续跑

规划回合按允许阶段生成严格 JSON Schema。已安装 CLI 支持时交由原生结构化输出校验，遇到明确的参数或 Schema 拒绝后使用文本协议与一次修正。图结构和授权仍经服务端校验。

规划、接管、冲突处理及常规派发共用有界退避。回合产生工具或文件副作用后需要人工确认。邮箱只在回合正常结束后确认送达。

额度耗尽保留暂停状态与诊断。有明确重置时间时安排可取消的续跑，缺少时间时按可配置次数作指数退避探测。定时状态与取消保存在 SQLite，重启后恢复等待。

## M12.4 审核隔离、恢复与历史保留

审核 CLI 接收所审提交，项目级钩子、设置与 MCP 与审核回合的执行环境隔离。只读回合启用外层隔离时把用户主目录挂为只读，仅回绑所需会话目录。静态 Git 工作流可退回独立工作树与原生 CLI 沙箱，并在运行前显示外层隔离状态。动态可写团队继续要求外层隔离。普通文件交付按文件产物处理，Git 发布仍审核实际 SHA。

历史清理共用持久化的工作区保留策略。离线清理指定不同保留期时，使用较长值。可写回合只在事件足以证明没有副作用时自动重试。委托和讨论在安全的额度等待点保留任务与发言游标。耗尽返工次数的运行可以结束为未通过，候选提交保留供检查。

规划原生 Schema 使用协议字段定义。连接归属先按套接字索引定位，CLI 输出使用有界流式解析与诊断。

Codex 只读隔离使用工作区私有 SQLite 目录和每回合的安装标识副本，满足原生 CLI 的写入需求，同时保持用户级配置和凭据目录只读。

## M13.1 工程护栏

前端继续使用浏览器原生脚本。测试从 `index.html` 的入口出发，在 jsdom 的 VM 上下文内按引导脚本声明的顺序加载同一套资源。测试替换网络、WebSocket 和布局相关浏览器接口，每例关闭窗口释放定时器。当前会话测试覆盖回合切换和接管选项，事件游标分页随 M13.2 扩展。

CI 使用 Node 24 在 Linux 和 Windows 上安装锁定依赖、构建并运行类型检查及完整测试，Vitest 使用两个 worker。测试按实际平台能力标记 Linux 专有用例。Git 测试显式控制换行转换，临时目录清理允许文件句柄短暂延迟释放。

Windows 复用一个按需启动的 PowerShell 查询进程，通过请求标识关联 CIM 结果。查询超时或进程退出会丢弃该管道，下次查询重新启动。终止 CLI 树前仍核对原 PID 和创建时间。主机报告 Claude 终端沙箱不可用时，新建步骤默认使用无终端写入档。

## M13.2 会话观测与保留

派发事件在受保护的 SQLite 数据库内事务追加，分页使用按派发及序号建立的索引。历史 SQLite 事件可直接读取。单条事件超过 256 KiB 时保留类型和输出尾部。单派发超过 32 MiB 时淘汰最早事件并记录数量。诊断提示词按实际发送顺序保存系统协议、节点任务及不可信上下文，写盘前用全工作区密钥和凭据格式双层脱敏。

用量按原生会话计算。Codex 与 Antigravity 的累计计数按水位差分，Claude 优先采用每回合的计数。分别记录未缓存输入、缓存读取、缓存创建和输出。会话归属、提供方及模型随用量入账。按配置单价估算成本，缺少报价时显示未知。

运行记录与事件的清理复用工作区保留策略。面板和离线清理统一执行保留期、条数与事件容量限制。只读审核与合流的临时检出在运行完成后回收，可接管的写入检出沿用保留期。

## M13.3 编码模板与多工作流

编码模板在创建时按已启用且可用的 CLI 分配角色。只有一款 CLI 时，各角色沿用独立节点和派发。代码发布仍由独立只读节点审核实际候选 SHA。Claude 缺少终端沙箱时使用无终端写入档，动态可写团队的外层隔离要求继续由预检检查。

首次引导先读取免费环境检测，再让用户确认项目目录并明确启动只读项目速览。引导状态按工作区记在浏览器中，可跳过或从设置重新打开。

切换工作流前排空编辑保存队列，再重新加载页面。运行使用冻结图，浏览器按工作流标识接收运行覆盖层，侧栏显示后台运行和暂停状态。引擎在可推进的运行间轮转，空等运行不消耗推进预算。

## M13.5 执行信任、保留与终止

回合启动前检查项目级 CLI 配置是否仍与运行基线提交一致。非 Git 工作区使用正式画布版本保存时的配置摘要。配置发生变化或无法验证时记录会话和运行卡警告。Claude 仅加载用户级设置、关闭 hooks，并仅显式注入 Weave MCP。Codex 从中立目录启动，以独立目录授权访问项目，关闭原生钩子、插件、规则及项目 MCP。Antigravity 只读回合可使用中立目录，配置变化时阻止其可写回合。

派发记录已观察到的副作用，暂停后的重放需要人工确认。可运行测试的审核使用候选 SHA 的一次性写入检出，并要求可用的外层工作区隔离。审核通过原生 CLI 沙箱执行，业务权限仍为只读，只提交判定及反馈。确认进程清理后删除专用检出，原候选 SHA 保持发布对象。

文件及工作区回收在操作时读取当前持久化保留期。内容存储以数据库为所有权边界，旧内容仍可从原目录读取。用户可终止已暂停且已确认进程清理的运行，释放工作区和团队资源，终止记录纳入常规保留策略。

## M14.1 人工审批

审批是确定性控制节点。服务端在同一事务中预留令牌并记录 `human_requests`，运行保持可推进。请求冻结上游摘要、工作流版本以及候选产物身份。审批等待不占 CLI 槽或团队活跃时间，也不启动自动决定计时器。并行、串行、同节点及汇合的原有调度边界继续生效。

管理端以请求 revision 提交批准或驳回及意见。决定与推进在同一事务中完成，审计记录本机操作员、决定时间和输出 revision。暂停和恢复保留干净等待，终止或抢先结束取消未消费的请求。发布时，结束节点的 `requiredHumanApproval` 在静态审核之外校验同一运行、图版本、路径 revision、登记产物和完整 SHA。审批界面的只读 diff 从该登记产物生成。

## M14.2 向人提问

显式启用 `allowAskUser` 的静态只读工作流 Agent 可调用 `weave_ask_user`。每个令牌激活最多提问三次，每个 CLI 回合最多一次。工具与最终 JSON 走同一持久化门禁，问题写入 `human_requests` 后关闭该回合的工作流操作。用户可在 CLI 收尾前回答。派发仅在安全收尾后进入 `wait_reason=human`，保留工作流令牌和原会话，释放 CLI 槽。

回答使用管理端 CAS 并以结构化数据提供给同一派发的会话续接。派发安全收尾和请求是否已答分别记录。收到答案后继续成功提交或开启下一轮问题时，事务性消费上一条回答。暂停、重启和额度续跑保留干净等待，未安全收尾的派发遵循原进程恢复语义。终止和抢先结束取消未消费请求。系统无超时默认回答。

## M14.3 Agent 问答

`ask` 通道单独授权咨询。后端以 `delegations.mode='ask'` 持久化问答，和委托共享通道调用次数、通信预算及依赖环检查。提问方在 CLI 安全退出后释放槽位，保留原令牌和会话，收到结构化答案后继续原任务。

回答派发复用委托子回合的队列和预算归属，另建只读咨询会话。咨询回合只收到问题、显式上下文和获准共享的摘要，只提交 `weave_answer`，跳过邮箱、产物捕获和普通输出校验。MCP、授权命令和最终 JSON 使用同一校验。咨询不会调出目标的原会话记忆。

## M14.4 有界只读任务池

任务池占一个流程令牌，静态清单或上游数组在激活时冻结。每项由引擎按输入位置分配 ID，与业务 taskId 独立。每次轮转访问一个 Run 最多认领一项，遵守全局 CLI 槽位、运行轮转和池并发。只读模板每次尝试使用新会话和专用提交工具。项目数据、权限和工人身份都由冻结图及服务端派发确定。

一次池聚合占一个 Run 步数，每次实际认领额外计一个 Run 步数及一个共享通信派发额度。Run 通信派发上限为 100，池项尝试即使失败、拒绝或中断也会扣除。每个池最多 32 项、并发 1–4、每项最多一次重试。单项输入与结果各限 4 KiB，池总输入限 64 KiB。达到 Run 步数上限后保留池激活并等待加额。提供方额度不足时暂停，续跑仍受剩余尝试次数约束。重启或进程清理不确定时，运行中的池项需要显式重试。终止或抢先结束会取消未完成项。

SQLite 以当前派发 ID 约束完成操作。所有项目到达终态后，按冻结输入顺序生成一次结果，提供失败数量供流程分支。工人交付结构化数据，池不生成或合并 Git 产物。
