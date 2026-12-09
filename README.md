# Weave

Weave 用可视化工作流编排本机的 Codex、Claude Code 和 Antigravity CLI。

- `apps/web`：工作流编辑器。
- `packages/core`：工作流核心逻辑的 TypeScript 包。
- `packages/server`：本机 HTTP、WebSocket、SQLite 与 CLI 执行服务。
- `docs`：架构、里程碑计划与使用说明。

## 启动

需要 Node.js 24 或更新版本。安装并登录工作流使用的 Codex、Claude Code 或 Antigravity CLI 后，在仓库根目录运行：

```sh
npm install
npm start -- --workspace "/path/to/project"
```

也可先运行 `npm run build`，再用 `npx weave start --workspace "/path/to/project"`。打开终端显示的本机链接。默认端口是 `4777`，默认同时运行两个 CLI，可通过 `--port` 和 `--max-cli` 调整。

工作流、运行历史与可恢复状态按工作区保存在 SQLite 中。逐项交付后，如果两条入边的任务编号不同，汇合应选择「按各路到达顺序」。Weave 仅监听 `127.0.0.1`。服务重启后，请在运行面板确认是否重试被中断的步骤。

## 开发与测试

需要 Node.js 24 或更新版本。在仓库根目录运行：

```sh
npm install
npm run typecheck
npm test
npm run build
```

可选的真实 CLI 冒烟测试使用本机的 `claude` 和 `codex`，请求由临时的本地模拟端点处理。运行 `npm run smoke:cli` 可验证认证头、Claude 会话恢复、工具、项目指令和 hooks。
