# pi-subagent-tool

Pi Coding Agent 的 **Subagent 工具** 扩展 —— 把任务委派给专用子代理，每个子代理独立 `pi` 进程、独立上下文窗口。

## 功能

- **三种模式**：`single`（单代理）/ `parallel`（并行多代理）/ `chain`（链式，`{previous}` 占位符传前序结果）
- **非阻塞设计**：默认最多等 180s，超时返回 `{status:"running", subagentId}`，父代理可继续做编排，稍后 `check` 回收结果
- **纯后台模式**：`wait: 0` / `background: true` 立即返回，完成后 UI 通知
- **Agent 发现**：自动加载 `~/.pi/agent/agents` 用户代理、`.pi/agents` 项目代理（`agentScope` 控制），或 `agents` 参数内联定义临时代理
- **Work History**：可回溯子代理的真实工具调用时间线（`history:"full"`）
- **JSON 模式**：子代理结构化输出捕获

## 兼容性

| pi 版本 | 包名 | 支持 |
|---|---|---|
| ≥ 0.80.0 | `@earendil-works/pi-coding-agent` | ✅ |
| 0.67.0 ~ 0.73.1 | `@mariozechner/pi-coding-agent` | ✅ |

扩展通过 `@mariozechner/*`（旧包名）导入：旧版 pi 原生解析，新版 pi 的扩展加载器内置了旧包名映射，因此**一份代码全版本通用**。StringEnum 已本地实现（不再依赖 pi-ai），消息类型本地定义（不依赖 pi-agent-core）。测试与类型检查会自动定位本机 pi 安装（支持 npm 全局、mise、volta、nvm 等常见布局，Windows / Linux / macOS）。

## 安装

### 方式一：一键脚本（推荐）

```bash
git clone https://github.com/KatouMegumi-dar/pi-subagent-tool
cd pi-subagent-tool
npm run setup          # 安装到全局 ~/.pi/agent/extensions/subagent/
# 或 npm run setup:local   # 安装到当前项目 ./.pi/extensions/subagent/
```

安装后**重启 pi**（或会话内执行 `/reload`）即可使用 `subagent` 工具。

卸载：`npm run setup -- --uninstall`

### 方式二：手动复制

多文件扩展（相对导入 `./agents.js`），必须放在独立子目录：

- 全局：`~/.pi/agent/extensions/subagent/`（放入 `index.ts` + `agents.ts`，可用环境变量 `PI_CODING_AGENT_DIR` 覆盖）
- 项目级：`<项目>/.pi/extensions/subagent/`

pi 会自动发现子目录下的 `index.ts`。然后重启 pi（或 `/reload`）。

## 用法（工具参数）

```
subagent({ agent: "name", task: "..." })                          // single
subagent({ tasks: [{ agent: "a", task: "..." }, ...] })           // parallel（≤8 任务，并发 ≤4）
subagent({ chain: [{ agent: "a", task: "... {previous} ..." }] }) // chain
subagent({ agent: "x", task: "...", wait: 0 })                    // 纯后台，完成后 UI 通知
subagent({ check: "subagentId", history: "full" })                // 回收结果 + 完整工作历史
```

可选参数：`agentScope`（user/project/both）、`agents`（内联临时代理：name + systemPrompt + tools/model/thinking）、`model`、`thinking`、`cwd`。

## 开发

```bash
npm install          # 安装 typescript / jiti / typebox（仅开发用）
npm test             # smoke 测试（模块加载 + 工具注册 + schema + 兼容性断言）
npm run typecheck    # 类型检查（自动定位本机 pi 的类型声明）
```

测试无需预装任何全局依赖以外的 pi：`test/helpers.cjs` 会自动定位本机 pi 安装（`npm root -g`、mise、volta、nvm 等），并构建与 pi 扩展加载器一致的 jiti alias（新旧包名 + typebox 双名 + pi-ai 子路径），在任何机器、任何 pi 版本上都能跑。

## License

MIT
