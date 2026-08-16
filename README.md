# pi-subagent-tool

Pi Coding Agent 的 **Subagent 工具** 扩展 —— 把任务委派给专用子代理，每个子代理独立 `pi` 进程、独立上下文窗口。

## 功能

- **三种模式**：`single`（单代理）/ `parallel`（并行多代理）/ `chain`（链式，`{previous}` 占位符传前序结果）
- **非阻塞设计**：默认最多等 180s，超时返回 `{status:"running", subagentId}`，父代理可继续做编排，稍后 `check` 回收结果
- **纯后台模式**：`wait: 0` / `background: true` 立即返回，完成后 UI 通知
- **Agent 发现**：自动加载 `~/.pi/agent/agents` 用户代理、`.pi/agents` 项目代理（`agentScope` 控制），或 `agents` 参数内联定义临时代理
- **Work History**：可回溯子代理的真实工具调用时间线（`history:"full"`）
- **JSON 模式**：子代理结构化输出捕获

## 安装

1. 把 `index.ts` + `agents.ts` 复制到 pi 的扩展目录（如 `~/.pi/agent/extensions/subagent/`）
2. 确认依赖：`@mariozechner/pi-coding-agent`、`@mariozechner/pi-agent-core`、`@mariozechner/pi-ai`、`@mariozechner/pi-tui`、`typebox`
3. 重启 pi，`subagent` 工具即可用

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
npm install          # 安装依赖（用于类型检查/测试）
npx tsc --noEmit     # 类型检查
node test/smoke.test.cjs   # smoke 测试（模块加载 + 工具注册）
```

## License

MIT
