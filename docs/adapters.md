# Weave CLI 适配器

M3 在 Linux 上按本机帮助和命令验证。CLI 子进程通过参数数组与标准输入启动，目标工作目录是工作流所在项目。规划回合使用独立临时目录，并保留 M2 的只读或工具限制选项。

| CLI | 版本 | 首回合与续接 | 会话 ID 与最终答复 | 提供方 |
| --- | --- | --- | --- | --- |
| Codex | 0.172.0 | `codex exec --json --skip-git-repo-check --color never -`；`codex exec resume <id> --json --skip-git-repo-check -` | `thread.started.thread_id`；JSONL 的 `item.completed.item` 中最后一个 `agent_message`，`turn.completed.usage` 给出用量。互动终端用 `codex resume <id>`。 | OpenAI Responses 兼容 |
| Claude Code | 2.1.326 | `claude -p --output-format stream-json --verbose --session-id <uuid> --input-format text`；续接换成 `--resume <id>` | `system/init.session_id`；`assistant.message.content` 提供消息块，`result.result` 或 `structured_output` 给出最终答复及用量。互动终端用 `claude --resume <id>`。 | Anthropic 兼容 |
| Antigravity | 1.5.20 | `agy --input-format stream-json --output-format stream-json`，stdin 为 `event:user` 的 NDJSON；续接加 `--conversation <id>` | `init.conversation_id`，`step_update` 提供文本增量，`result.result.response` 和 `result.result.usage` 提供最终答复及用量。实测 headless 续接保留相同会话 ID，互动命令取自本机帮助。 | 本机帮助未暴露自定义端点，因此 UI 仅提供本机认证 |

工作流回合从最终事件提取 JSON 对象，接受 Markdown JSON 围栏。Codex 在只读规划回合使用 `--ephemeral` 与 `--output-last-message`，普通回合从 JSONL 取结果并保留会话。Claude 规划回合用单个 JSON 结果并关闭会话持久化。接管回合保留最后的助手文本，回合及其事件归入原会话。

## 提供方与环境隔离

Codex 使用本次进程的 `-c model_provider`、`base_url`、`wire_api="responses"` 与 `env_key` 覆盖。密钥经子进程环境变量传入，并从 Codex 启动的 shell 环境排除。配置项可参照官方示例。[OpenAI Codex provider configuration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)

通过本机模拟端点确认 Codex 请求 `/v1/responses`、Claude Code 请求 `/v1/messages`，两者都携带测试 Bearer。模拟端点返回 401，未向模型服务发送这些测试请求。

Claude Code 的自定义端点、认证及模型使用 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 和 `ANTHROPIC_MODEL`，模型也可由节点显式覆盖。配置文件属于 CLI 本机登录和会话系统，Weave 通过进程参数与环境传递覆盖项。

环境采用允许列表。继承 PATH、用户目录、系统与临时目录、语言、终端、证书和代理，以及显式支持的 CLI 认证与配置变量。移除父 Orca 会话、Claude 会话和 Codex 线程变量，避免子回合被父任务接收，也避免把无关环境值交给执行的 CLI。Claude 的 `CLAUDE_CODE_OAUTH_TOKEN` 是认证变量例外。提供方密钥保存在工作区状态目录下，Linux 使用 0600 文件，Windows 依赖用户目录 ACL。状态 API 只返回是否设置密钥，CLI 参数仅包含环境变量名，记录事件、输出或错误前会替换已知密钥。

## 会话与进程边界

`fresh` 每次派发新会话，`run` 按运行和节点复用，`persistent` 按工作流、节点和 CLI 跨运行复用。复用的会话同时只有一个在途回合。默认在续接失败时报告错误，节点可设置在明确找不到旧会话时开启新会话。只有已结束或暂停且没有在途派发的会话可以接管。

Linux 派发记录 PID、进程组、启动时间、内核启动标识与进程启动 tick。运行器确认身份并持久化后才启动 CLI。程序退出后会收尾进程组。服务重启在允许重试前尝试终止残留树。Windows 实现使用进程创建时间与 `taskkill /T /F`，此路径未在 Windows 上实测，无法验证身份时会暂停派发并禁用重试。
