# Knotu CLI 适配器

各适配器在 Linux 上按本机帮助和命令验证。CLI 子进程通过参数数组与标准输入启动，目标工作目录是工作流所在项目。规划回合使用独立临时目录，并保留 M2 的只读或工具限制选项。

| CLI | 版本 | 首回合与续接 | 会话 ID 与最终答复 | 提供方 |
| --- | --- | --- | --- | --- |
| Codex | 0.172.0 | `codex exec --json --skip-git-repo-check --color never -`；`codex exec resume <id> --json --skip-git-repo-check -` | `thread.started.thread_id`；JSONL 的 `item.completed.item` 中最后一个 `agent_message`，`turn.completed.usage` 给出用量。互动终端用 `codex resume <id>`。 | OpenAI Responses 兼容 |
| Claude Code | 2.1.326 | `claude -p --output-format stream-json --verbose --session-id <uuid> --input-format text`；续接换成 `--resume <id>` | `system/init.session_id`；`assistant.message.content` 提供消息块，`result.result` 或 `structured_output` 给出最终答复及用量。互动终端用 `claude --resume <id>`。 | Anthropic 兼容 |
| Antigravity | 1.5.27 | `agy --input-format stream-json --output-format stream-json`，stdin 为 `event:user` 的 NDJSON；续接加 `--conversation <id>` | `init.conversation_id`，`step_update` 提供文本增量，`result.result.response` 和 `result.result.usage` 提供最终答复及用量。实测 headless 续接保留相同会话 ID，互动命令取自本机帮助。 | 本机帮助未暴露自定义端点，因此 UI 仅提供本机认证 |

工作流回合以 Knotu 提交为准。Antigravity 的兼容路径从最终事件提取 JSON 对象，接受 Markdown JSON 围栏。Codex 在只读规划回合使用 `--ephemeral` 与 `--output-last-message`，普通回合从 JSONL 取结果并保留会话。Claude 规划回合用单个 JSON 结果并关闭会话持久化。接管回合保留最后的助手文本，回合及其事件归入原会话。

## 提供方与环境隔离

Codex 使用本次进程的 `-c model_provider`、`base_url`、`wire_api="responses"` 与 `env_key` 覆盖。密钥经子进程环境变量传入，并从 Codex 启动的 shell 环境排除。配置项可参照官方示例。[OpenAI Codex provider configuration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)

本机模拟端点确认 Codex 访问 `/v1/responses`，配置了密钥时只发送配置值，未配置时不发送认证头。Claude Code 访问 `/v1/messages`，通过本回合的 `apiKeyHelper` 读取 0600 临时文件。模拟端点确认收到的认证值都来自该 helper，且没有 OAuth beta。模拟任务中的 Bash 环境探针未发现密钥。可运行 `npm run smoke:cli` 复测认证、原生工具、项目级 `CLAUDE.md` 和 hooks，所有模型答复由本机 HTTP 模拟端点生成。

Claude 自定义提供方必须填写密钥。端点与模型使用 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_MODEL`，认证使用 helper。启动时移除环境中的 OAuth 值、其他 Anthropic 认证源及云端路由覆盖。Knotu 保持项目工作目录和 Claude 的会话目录一致，以便同一会话可 headless 或在终端续接。命令行 settings 同时覆盖端点与模型，并清空其它认证变量。正常可信回合保留用户及项目原生行为，受限与审核回合使用独立的设置和工具策略。参见[项目配置信任](reference/config-trust.md)。

子进程默认继承工具链、SSH、桌面及云配置环境。Runner 剔除父 Orca、Claude、Codex 的会话或通信变量与 Knotu 令牌。密钥存储使用 Linux 0600 文件和 Windows 用户目录 ACL。状态 API 只返回是否设置密钥。Claude 的密钥文件由临时目录管理，回合结束后清除。输出与日志替换已知密钥。helper 只把密钥移出环境，同一操作系统用户权限下的文件访问仍由 CLI 自身权限和沙箱控制。

## 会话与进程边界

`fresh` 每次派发新会话，`run` 按运行和节点复用，`persistent` 按工作流、节点、CLI、提供方和有效模型跨运行复用。更换提供方、端点或模型会开启新会话。复用的会话同时只有一个在途回合。续接失败时报告错误并保留原会话 ID。旧工作流的续接失败回退设置仍可读取，执行器会保留原会话。只有已结束或暂停且没有在途派发的会话可以接管。同一工作流运行期间禁止接管 persistent 会话。终端命令会切换至工作区，提供方会话在终端使用本机登录。

Linux 派发记录 PID、进程组、启动时间、内核启动标识与进程启动 tick。运行器确认身份并持久化后才启动 CLI。程序退出后会收尾进程组。服务重启在允许重试前尝试终止残留树。Windows 用创建时间识别派发进程，并在启动 CLI 前绑定 Job Object。根进程退出时系统终止其作业成员。旧记录继续核验创建时间并用 `taskkill /T /F` 回收，无法确认清理时保留重试门禁。


## M4 逐回合注入和权限

| CLI | 只读 | 工作区可写（默认） | 完全访问 |
| --- | --- | --- | --- |
| Codex | `-c sandbox_mode="read-only" -c approval_policy="never"` | `-c sandbox_mode="workspace-write" -c approval_policy="never"` | `--dangerously-bypass-approvals-and-sandbox` |
| Claude Code | `--permission-mode dontAsk --tools Read,Glob,Grep,LS`，禁用终端工具和终端沙箱 | `--permission-mode acceptEdits`，自动批准沙箱内 Bash，禁止请求非沙箱 Bash | `--dangerously-skip-permissions` |
| Antigravity | `--mode plan --sandbox` | `--mode accept-edits --sandbox`，命令可在沙箱内执行 | `--dangerously-skip-permissions`，关闭终端沙箱 |

CLI 适配器把同样的节点权限应用于原生续接和 Knotu 面板内接管。权限由 CLI 的模式、沙箱与配置共同执行。已有 hooks、插件和用户配置的第三方 MCP 保持各自的访问边界。Claude 默认的工作区可写档要求可用的系统沙箱，Linux 需安装 bubblewrap 和 socat（Debian/Ubuntu 可运行 apt install bubblewrap socat）。缺少依赖时启动返回 422。可显式选择「可改工作区（无终端沙箱）」，仅保留读写文件工具，禁用终端工具。Antigravity 的沙箱是否可用取决于平台和 CLI 支持。直接在终端续接时由终端自身的 CLI 配置决定权限。

Codex 通过 `-c mcp_servers.knotu.command`、`args` 及 `default_tools_approval_mode="approve"` 注入 stdio MCP。Claude Code 用回合私有目录下的 `--mcp-config` 和 `--allowedTools mcp__knotu__*`，保留原生 MCP 配置。Linux 真实工作流验证了 Codex 的委托与提交、Claude Code 的提交及两者在临时工作区创建文件。

Antigravity 没有使用全局或项目级的 MCP 配置注入。运行时用同一个回合能力文件，通过 `knotu tool <name> --json <args>` 调用。Linux 安全路径下的回合专用启动器只预批准当前工具清单中指定形式的单条命令。真实 Antigravity 回合验证了通过该启动器提交，也验证了工具被 CLI 拒绝时的最终 JSON 和提醒路径。Windows 的 PowerShell 命令以绝对路径启动 Node 和回合专用脚本，参数使用 base64url，命令授权由 CLI 的权限策略决定。真实 CLI 的授权交互和终端沙箱仍需实机验证。

回合能力目录与提供方密钥目录均由锁定工作区状态管理。能力文件和 Claude 的 helper 密钥文件使用 0600 权限。运行期间，同一操作系统用户的 Agent 可读取该密钥文件。

Linux 回合端点通过 TCP 对端 socket 的 inode 核对派发身份。请求进程须与派发根进程同会话，或其祖先链可追溯到身份仍一致的派发根。Claude 工作区沙箱额外限制读取回合与提供方密钥目录。Windows 和 macOS 目前依靠回合令牌，同一系统用户的其他进程可能读取令牌。

讨论回合使用参与者自身的权限、提供方和会话策略。Codex、Claude 使用与工作流相同的 stdio 接线，仅暴露当前阶段的讨论工具。Antigravity 可使用受限启动器或最后答复 JSON。


M6.1 在 Linux 真实验证了 Antigravity 获准的提交命令，最终结果来自工具提交。最终 JSON 仍用于沙箱阻止命令或命令路径不可用的情况。其他系统的工具路径与清理行为待实机验证。

### 向人提问

普通静态工作流回合显式启用 `allowAskUser` 后（只读或独立 worktree 内的工作区可写，排除团队与测试审核），可经 MCP 或当前回合的授权命令调用 `knotu_ask_user({question, options?})`。没法调用工具时，最终答复只返回 `{"knotu_ask_user":{"question":"问题","options":["可选答案"]}}`。三条路径共用权限、格式和次数校验。提问成功后请结束当前回合，回答作为数据进入续接提示。已提问的回合不能再调用工作流工具。

### Agent 咨询

经 `ask` 通道授权后调用 `knotu_ask({to,question,context?})` 并结束当前回合。工具不可用时可用最终 JSON 封套 `{"knotu_ask":{"to":"节点 ID","question":"问题"}}`。咨询方在独立只读会话使用 `knotu_answer({askId,answer})`，或用同一字段返回最终 JSON。服务端核对仍有效的子派发与咨询 ID，最多接受一次回答，回答回合无法使用普通输出、委托或消息工具。

### 只读任务池回合

池工人使用独立 fresh 只读会话。池项通过提示的数据区提供，交付用 `knotu_pool_result({itemId, fields})`。无法处理时可用 `{itemId, refused: true, reason}`。MCP、命令兜底与最终 JSON 使用同样的参数及服务端验证。一次尝试只接收一个当前池项的有效提交，字段以工人声明为准，拒绝原因最多 1000 字。输出数据最多 4 KiB。

M15 的 Linux 外层隔离以适配器的 `writableHome` 声明确定可写状态目录。登录文件保持只读。Codex 的私有 SQLite 和临时安装标识由 Knotu 挂载。自定义 Codex 与 Claude 配置根在该模式下需改回默认目录。
