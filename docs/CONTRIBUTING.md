# 贡献指南

## 本地开发

使用 Node.js 24 和 Git。Windows 构建通过系统 .NET Framework 4.x 的 csc.exe 编译进程查询辅助程序。在源码根目录执行：

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
NODE_ENV=test npm test
```

测试入口先检查前端 JavaScript 和格式，再构建 Core 浏览器 bundle、服务端和静态资源清单。Vitest 最多使用两个 worker。服务静态清单只允许已登记的前端资源，添加可公开资源时需更新清单并重新构建。浏览器共享全局声明由 `scripts/web-lint-globals.json` 维护。

修改图调度后，保留 M0 差分夹具所覆盖的路由、加入、循环和交付语义。需要改变协议时，同步更新夹具并记录兼容行为。

## 假 CLI 与环境矩阵

服务端和复现脚本须使用 `NODE_ENV=test`，并将启用的 `KNOTU_TEST_CLI_CODEX`、`KNOTU_TEST_CLI_CLAUDE`、`KNOTU_TEST_CLI_ANTIGRAVITY` 指向仓库的绝对假 CLI 路径。未指定假 CLI 的工具在测试模式下不可执行。测试应使用临时 Git 仓库和独立的 `KNOTU_STATE_DIR`。

Linux 的隔离回归覆盖宿主默认策略与模拟无外层隔离两条路径，不修改本机内核参数：

```sh
npm run build
NODE_ENV=test npx vitest run --maxWorkers=1 packages/server/test/default-linux-isolation.test.ts
```

默认策略的断言取决于运行时能力；模拟用例隔离命令搜索路径，使 Bubblewrap 不可用，并确认只读工作可运行、可写团队得到明确的阻止原因。

## 真实 CLI 冒烟

获得真实 CLI 调用授权后，使用单独的临时 Git 仓库和状态根。先在终端验证登录，再运行最小只读交付。涉及写入时使用隔离 worktree，核对原仓库的状态和产物。涉及续接时记录脱敏后的回合状态，核对是否沿用同一个原生会话。模型额度按原生回合计入验收，别在生产项目或正式状态库中运行冒烟。

已构建后可运行 `node packages/server/test/fixtures/m6-smoke.mjs`，在临时仓库用假 CLI 验证产物路径。`npm run smoke:cli` 则启动本机真正的 Codex 和 Claude 二进制，把提供方请求指向本机模拟服务，用于头部和会话测试。请在允许启动原生 CLI 的环境中单独运行。

协议和用量回放夹具说明见 [协议样本](../packages/server/test/fixtures/protocol/README.md) 和 [用量样本](../packages/server/test/fixtures/usage/README.md)。Windows 实机验证见 [清单](windows-verification.md)。
