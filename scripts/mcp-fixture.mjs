#!/usr/bin/env node
// e2e 用最小 stdio MCP server（零依赖）：initialize / tools/list / tools/call。
// 暴露 2 个工具：echo（回显）、get_answer（固定文本）。
// 协议：换行分隔 JSON-RPC 2.0（MCP stdio 传输）。
import readline from 'node:readline';

// 说明节遮蔽实测（0.6.9 #9②）备料：宿主 dsh-mcp-client 经 client.getInstructions()
// 读 initialize result **顶层**的 instructions，注册 `mcp:<server>` 系统提示节
// （格式 `### MCP server: <name>`）。可用 MCP_FIXTURE_INSTRUCTIONS 环境变量定制文案，
// 便于多 server 场景断言哪一节在/不在。
const INSTRUCTIONS = process.env.MCP_FIXTURE_INSTRUCTIONS
  || 'Fixture MCP server for e2e. Provides echo (text echo) and get_answer (fixed answer) tools.';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo back the given text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: ['text'],
    },
  },
  {
    name: 'get_answer',
    description: 'Return the fixed answer string for e2e assertions',
    inputSchema: { type: 'object', properties: {} },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-fixture', version: '0.0.1' },
        instructions: INSTRUCTIONS,
      });
      break;
    case 'notifications/initialized':
      break; // 通知不回复
    case 'tools/list':
      reply(id, { tools: TOOLS });
      break;
    case 'tools/call': {
      const name = params?.name;
      if (name === 'echo') {
        const text = String(params?.arguments?.text ?? '');
        reply(id, { content: [{ type: 'text', text: `echo: ${text}` }] });
      } else if (name === 'get_answer') {
        reply(id, { content: [{ type: 'text', text: 'ANSWER-42' }] });
      } else {
        replyError(id, -32602, `unknown tool: ${name}`);
      }
      break;
    }
    case 'ping':
      reply(id, {});
      break;
    default:
      if (id !== undefined && id !== null) replyError(id, -32601, `method not found: ${method}`);
  }
});
rl.on('close', () => process.exit(0));
process.stderr.write('e2e-fixture mcp server ready\n');
