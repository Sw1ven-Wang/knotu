# Weave

Weave 用可视化工作流编排本机的 Codex、Claude Code 和 Antigravity CLI。

安装 Node.js 24、Git 和工作流所需的 CLI，并先在终端登录各 CLI。在仓库根目录运行：

```sh
npm ci
npm start -- --workspace "/path/to/project"
```

打开终端显示的本机链接。默认端口为 4777，默认并发为 2，可通过 `--port` 和 `--max-cli` 调整。

- [用户指南](docs/USER_GUIDE.md)
- [架构与数据模型](docs/ARCHITECTURE.md)
- [里程碑](docs/PLAN.md)
- [CLI 适配与权限](docs/adapters.md)
- [Windows 实机验证清单](docs/windows-verification.md)

开发检查使用 `npm run typecheck` 和 `npm test`。可用 `npm run smoke:cli` 在本地模拟端点验证 Codex 和 Claude；真实模型冒烟步骤见用户指南。
