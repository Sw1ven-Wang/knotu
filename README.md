# Weave

Weave 用可视化工作流编排本机的 Codex、Claude Code 和 Antigravity CLI。

- `apps/web`：工作流编辑器与 Python 本机连接器。
- `packages/core`：工作流核心逻辑的 TypeScript 包。
- `packages/server`：本机服务的 TypeScript 包。
- `docs`：架构、里程碑计划与使用说明。

## 运行当前 demo

M2 前，demo 由静态网页与 Python 连接器组成。准备 Python 3.9 或更新版本，并安装、登录流程所需的 CLI。先在仓库根目录运行 `npm install` 和 `npm run build`，生成网页所需的核心模块。然后在 `apps/web` 中打开两个终端，分别运行以下命令。系统使用 `python3` 时，替换命令中的 `python`。

```sh
python -m http.server 8765 --bind 127.0.0.1
```

```sh
python weave_cli.py --workspace "/path/to/your/project" --site http://127.0.0.1:8765
```

打开连接器打印的本机配对地址，点击「连接并打开 Weave」。

## 开发与测试

需要 Node.js 24 或更新版本。在仓库根目录运行：

```sh
npm install
npm run typecheck
npm test
npm run build
```
