// pi-subagent-tool smoke 测试：模块加载 + 工具注册 + schema 结构
// （不实际 spawn 子进程，避免在测试环境拉起真实 pi 进程）
// 自动定位本机 pi 安装并构建 jiti alias（见 helpers.cjs）
const path = require('path');
const { jiti } = require('./helpers.cjs');
const mod = jiti(path.join(__dirname, '..', 'index.ts'));
const factory = mod.default;

let passed = 0, failed = 0;
function assert(cond, name, extra) {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}${extra ? " :: " + extra : ""}`); }
}

const tools = {};
const pi = {
  registerTool: (def) => { tools[def.name] = def; },
  on: () => {},
};

factory(pi);

assert(typeof factory === 'function', '模块导出 default 工厂函数');
assert(!!tools.subagent, 'subagent 工具已注册');
assert(!!tools.subagent.description && tools.subagent.description.length > 50, '工具描述完整');
assert(!!tools.subagent.parameters, 'parameters schema 存在');
assert(typeof tools.subagent.execute === 'function', 'execute 为可调用函数');

// schema 关键字段（typebox 对象）
const p = tools.subagent.parameters;
assert(!!p && typeof p === 'object', 'schema 为对象');
const props = p.properties || {};
assert(!!props.task || !!props.tasks || !!props.chain, '支持 task/tasks/chain 任一主参数');
assert('agent' in props || 'tasks' in props || 'chain' in props || 'check' in props, '支持 agent/tasks/chain/check 模式');
assert('wait' in props, '支持 wait 参数');
assert('check' in props, '支持 check 参数');
assert('history' in props, '支持 history 参数');
assert('agentScope' in props, '支持 agentScope 参数');
assert('agents' in props, '支持 agents 内联代理参数');
assert('cwd' in props, '支持 cwd 参数');

// agents.ts 独立模块可加载且导出 discoverAgents
const agentsMod = jiti(path.join(__dirname, '..', 'agents.ts'));
assert(typeof agentsMod.discoverAgents === 'function', 'agents.ts 导出 discoverAgents');

// 常量约束（源码层面）
const src = mod.default.toString();
console.log('');

// 兼容性断言：schema 与依赖结构
const agentScopeSchema = props.agentScope;
assert(agentScopeSchema && agentScopeSchema.enum && agentScopeSchema.enum.join(',') === 'user,project,both', 'agentScope 为 enum 形式（与 pi-ai StringEnum 一致）');
assert(agentScopeSchema.enum.includes('both'), 'agentScope enum 含 both');
const src2 = require('fs').readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
assert(!/pi-agent-core/.test(src2), '不依赖 pi-agent-core');
assert(!/@mariozechner\/pi-ai/.test(src2), '不依赖 pi-ai（StringEnum 已本地化）');
assert(/@sinclair\/typebox/.test(src2), '使用 @sinclair/typebox 导入');

console.log('');
console.log(`结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
