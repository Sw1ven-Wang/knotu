# 执行 Runner 协议 v1

Engine 负责运行轮转、令牌预留、全局 CLI 槽、共享写锁与异步控制节点栅栏。服务器 `engine/` 下的模块分别处理生命周期、结果、恢复、诊断、回合及退避、工作区解析、工具路由、委托与邮箱、讨论、产物与发布、规划排队、运行视图及清理。不同回合类型共用槽位和取消状态。团队活跃时长租约在 CLI 事件流结束时释放，Git 快照可随后采集。

编排端通过 `execution-runner.ts` 定义的执行边界与 Runner 通信。Runner 负责原生 CLI、本机隔离、进程树、产物文件物化和回合工具。编排端独占 SQLite，决定配置授权、路由、Git 产物所有权及发布，并对观测数据脱敏。默认两端在同一进程，帧同样按 JSON 编解码验证。

## 地址、引用与帧

每个帧按 `{version: 1, runnerId, turnId, attempt}` 归属。常规、规划和诊断各有自己的执行标识。一轮重试使用新的 attempt。工作区由 `WorkspaceLeaseRef` 按 Runner、ID、代数与访问权限解析，启动独占其租约。凭据和产物带有各自的引用：

- `ArtifactRef` 绑定 Run、产物 ID 和摘要。编排端核对授权后，Runner 验证摘要并物化为回合内的只读文件。
- `CredentialRef` 绑定用途、Runner、回合、attempt 与有效期。Runner 在当前回合兑换提供方密钥，控制器按回合撤销。调用者不把提供方密钥、私有目录或任意本机文件路径作为启动授权。

| 帧 | 内容与关联 |
| --- | --- |
| `turn`、`diagnostic` | 回合启动请求。普通回合带 CLI、模式、租约、提示段、产物引用、可选会话与模型、权限隔离、工具和超时。诊断单独标识 CLI。 |
| `event`、`prompt`、`planningAnswer`、`diagnosticUpdate` | 从 Runner 返回，各回合内用 `seq` 排序，包含归一化 CLI 事件、实际提示边界、规划原文和诊断阶段。 |
| `processReady` → `startAck` | Runner 报告进程身份。编排端成功持久登记后用 `readySeq` 确认，Runner 才打开启动门。 |
| `cleanup` → `cleanupAck` | Runner 单独报告清理结果。编排端保存后按 `cleanupSeq` 确认，重复交付不重复结算。 |
| `cancel`、`terminated` | 取消对应当前回合。终态报告 CLI 分类、HTTP 错误、取消或其他结束原因。终态和清理确认分别记录。 |
| `toolRequest`、`toolReply` | 请求与应答按帧地址和 `callId` 关联，校验当前回合、工具作用域与参数。 |

协议验证版本、字段形状、帧地址及序号，单个执行协议帧上限 8 MiB，另有限制数据深度和元素数。工具调用以 `runner_tool_calls` 持久账本记账，重复的合法请求可返回已登记结果，副作用状态不确定时进入恢复门禁。取消通过回合控制传递，结束事件迭代会触发清理。单个工具客户端的等待上限为 40 秒。

## 同机私有 stdio

`knotu start --workspace "/path/to/project" --runner-process` 启用双进程，保留一个 CLI 回合槽。父端启动独立本机 Runner，握手确认协议、能力和本机归属，实例 epoch 隔离前一次 Runner 状态。工具只绑定本机并按子端的在途回合授权。

stdio 将 UTF-8 JSON 加上 4 字节大端长度，单个传输记录最多 9 MiB。CLI 输出使用四帧信用窗口，控制帧独立处理，保证取消、进程确认和清理可及时交付。任一端断开都会中断回合，无法证实清理的记录和目录保留。恢复先用本机信息核验登记的进程身份。Linux 使用进程组，并在沙箱场景追踪实际 CLI 树。Windows 使用绝对 PATH 目录及受支持的已知安装位置寻找 CLI。可识别的 npm `.cmd` 垫片转换为直接启动 Node 和 CLI 入口。Windows 复用 PowerShell 管道读取原生进程创建时间。启动门打开前，将根进程加入关闭即终止成员的 Job Object，由根进程持有唯一的不可继承句柄。取消时核对创建时间并结束根进程。恢复旧记录时仍用 `taskkill /T /F`，身份不明时保留确认门禁。

子端环境只继承发现命令、平台、语言、临时目录、授权的 HOME 和部分 CLI 路径环境。常见代理（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`、`ALL_PROXY`）和额外 CA（`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`）在默认允许集合。其他变量可重复指定 `--runner-env NAME`。运行时注入和测试等保留变量不能透传。测试模式要求显式假 CLI 路径。Runner stderr 在私有状态目录以 `<数据库名>.work.runner.stderr.log` 保存脱敏的末尾，最多 64 KiB。当前传输仅用于本机。

适配器的可执行文件发现、原生调用、权限、续接、schema 探测、模型提供方、命令兜底和事件解码见[适配器](../adapters.md)。
