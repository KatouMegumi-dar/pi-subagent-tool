/**
 * pi-subagent-tool 一键安装脚本（跨平台：Windows / Linux / macOS）
 *
 * 用法:
 *   node scripts/install.mjs            安装到全局扩展目录（~/.pi/agent/extensions/subagent/）
 *   node scripts/install.mjs --local    安装到当前项目（./.pi/extensions/subagent/）
 *   node scripts/install.mjs --path X   安装到指定目录（作为扩展子目录）
 *   node scripts/install.mjs --uninstall   从目标位置移除
 *
 * 多文件扩展（index.ts + agents.ts 相对导入），必须装在独立子目录，
 * pi 会自动发现子目录下的 index.ts。
 *
 * 兼容所有 pi 版本（@mariozechner/pi-coding-agent ≥0.67 与 @earendil-works/pi-coding-agent ≥0.80）。
 * 安装后重启 pi（或在 pi 内执行 /reload）即可使用 subagent 工具。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const FILES = ["index.ts", "agents.ts"];
const EXT_DIR_NAME = "subagent";

const args = process.argv.slice(2);
const uninstall = args.includes("--uninstall");
const local = args.includes("--local");
const pathFlag = args.find((a) => a.startsWith("--path="));
const explicitPath = pathFlag ? pathFlag.slice("--path=".length) : null;

// pi 扩展目录：可用 PI_CODING_AGENT_DIR 环境变量覆盖（与 pi 的 getAgentDir() 一致）
// 全局为 ~/.pi/agent/extensions/，项目级为 ./.pi/extensions/
const envAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir =
	explicitPath || (local ? path.join(process.cwd(), ".pi") : envAgentDir || path.join(os.homedir(), ".pi", "agent"));
const targetDir = path.join(agentDir, "extensions", EXT_DIR_NAME);

function fail(msg) {
	console.error(`❌ ${msg}`);
	process.exit(1);
}

for (const f of FILES) {
	if (!fs.existsSync(path.join(root, f))) fail(`找不到 ${path.join(root, f)}，请从仓库根目录运行本脚本。`);
}

if (uninstall) {
	if (!fs.existsSync(targetDir)) {
		console.log(`ℹ️  未安装（${targetDir} 不存在），无需卸载。`);
		process.exit(0);
	}
	fs.rmSync(targetDir, { recursive: true, force: true });
	console.log(`🗑️  已卸载 ${targetDir}`);
	console.log("提示：重启 pi 或执行 /reload 生效。");
	process.exit(0);
}

fs.mkdirSync(targetDir, { recursive: true });
for (const f of FILES) {
	fs.copyFileSync(path.join(root, f), path.join(targetDir, f));
}
console.log(`✅ 已安装 subagent 扩展（${FILES.join(" + ")}）→ ${targetDir}`);
console.log("");
console.log("  重启 pi，或在 pi 内执行 /reload 后即可使用 subagent 工具：");
console.log('    subagent({ agent: "name", task: "..." })                          // single');
console.log('    subagent({ tasks: [{ agent: "a", task: "..." }, ...] })           // parallel');
console.log('    subagent({ chain: [{ agent: "a", task: "... {previous} ..." }] }) // chain');
console.log('    subagent({ check: "subagentId", history: "full" })                // 回收结果');
console.log("");
console.log(`  卸载：node scripts/install.mjs --uninstall${local ? " --local" : ""}`);
