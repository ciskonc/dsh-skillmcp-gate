#!/usr/bin/env node
/**
 * fake-model.mjs — 本地假模型服务（OpenAI chat completions 兼容最小子集）
 *
 * 用途：e2e 测试的确定性模型后端（方案 6.4）。宿主 pi-ai 用 OpenAI SDK
 * `POST {baseURL}/chat/completions`（stream:true），本服务按标准 SSE 返回。
 *
 * 能力：
 *  - 记录每次请求（工具清单 + 全部消息）到 <record-dir>/req-<n>.json，
 *    并在 <record-dir>/index.ndjson 追加一行摘要 —— 「模型实际看到了什么」直接断言。
 *  - 按最后一条 user 消息里的指令行事：
 *      CALL_TOOL <工具名> [JSON参数]   → 返回一次 tool_calls（finish_reason: tool_calls）
 *      SLOW <毫秒>                     → 延迟后回默认文本
 *      STATUS <code>                   → 直接返回该状态码错误
 *      （默认）                        → 流式回固定文本「收到（fake-model）。」
 *  - POST /reset 清空记录；GET /health 健康检查。
 *
 * 零依赖（node:http）。stdout 输出 `FAKE_MODEL_PORT=<port>` 供驱动脚本读取。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function argOf(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const PORT = Number(argOf('--port', '0'));
const recordDir = path.resolve(argOf('--record-dir', path.join(process.cwd(), 'fake-model-records')));
fs.mkdirSync(recordDir, { recursive: true });

let counter = 0;
const indexFile = path.join(recordDir, 'index.ndjson');
const DEFAULT_REPLY = '收到（fake-model）。';

function resetRecords() {
  try { fs.rmSync(indexFile, { force: true }); } catch {}
  for (const f of fs.readdirSync(recordDir)) {
    if (f.startsWith('req-') && f.endsWith('.json')) {
      try { fs.rmSync(path.join(recordDir, f), { force: true }); } catch {}
    }
  }
}

function recordRequest(body) {
  counter += 1;
  const n = counter;
  // SC6 变体：漏记指定序号的请求（FAKE_SC6_DROP=<n>），验证请求计数断言的检出力
  if (process.env.FAKE_SC6_DROP === String(n)) return;
  const tools = Array.isArray(body.tools)
    ? body.tools
        .map((t) => t?.function?.name ?? t?.custom?.name ?? null)
        .filter(Boolean)
    : [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lastUserText = typeof lastUser?.content === 'string'
    ? lastUser.content
    : Array.isArray(lastUser?.content)
      ? lastUser.content.map((p) => p?.text ?? '').join('')
      : '';
  const detail = path.join(recordDir, `req-${n}.json`);
  fs.writeFileSync(detail, JSON.stringify({ n, ts: Date.now(), body }, null, 2));
  fs.appendFileSync(indexFile, JSON.stringify({
    n, ts: Date.now(), model: body.model ?? null, tools,
    toolCount: tools.length, messageCount: messages.length,
    lastUserText, systemTexts: messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : '')),
  }) + '\n');
  return { n, tools, lastUserText };
}

function sseChunk(id, model, choicePatch, usage) {
  const chunk = {
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
  };
  if (choicePatch && Array.isArray(choicePatch.choices)) {
    // usage-only chunk：choices 整体替换为空数组（标准 OpenAI 行为）
    chunk.choices = choicePatch.choices;
  } else {
    chunk.choices = [{ index: 0, delta: {}, finish_reason: null, ...choicePatch }];
  }
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function sendTextStream(res, id, text, includeUsage) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(sseChunk(id, 'fake-model', { delta: { role: 'assistant', content: '' } }));
  const step = 6; // 每 6 个字符一个 delta，中文不劈开也无所谓（宿主按字符串拼接）
  for (let i = 0; i < text.length; i += step) {
    res.write(sseChunk(id, 'fake-model', { delta: { content: text.slice(i, i + step) } }));
  }
  res.write(sseChunk(id, 'fake-model', { delta: {}, finish_reason: 'stop' }));
  if (includeUsage) {
    res.write(sseChunk(id, 'fake-model', { choices: [] }, {
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    }));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendToolCallStream(res, id, toolName, toolArgs, includeUsage) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(sseChunk(id, 'fake-model', { delta: { role: 'assistant', content: '' } }));
  res.write(sseChunk(id, 'fake-model', {
    delta: { tool_calls: [{ index: 0, id: 'call_fake_1', type: 'function', function: { name: toolName, arguments: '' } }] },
  }));
  res.write(sseChunk(id, 'fake-model', {
    delta: { tool_calls: [{ index: 0, function: { arguments: toolArgs } }] },
  }));
  res.write(sseChunk(id, 'fake-model', { delta: {}, finish_reason: 'tool_calls' }));
  if (includeUsage) {
    res.write(sseChunk(id, 'fake-model', { choices: [] }, {
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    }));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseInstruction(text) {
  const t = (text || '').trim();
  let m = t.match(/^CALL_TOOL\s+(\S+)\s*([\s\S]*)$/);
  if (m) return { kind: 'tool', name: m[1], args: (m[2] || '{}').trim() || '{}' };
  m = t.match(/^SLOW\s+(\d+)$/);
  if (m) return { kind: 'slow', ms: Number(m[1]) };
  m = t.match(/^STATUS\s+(\d{3})$/);
  if (m) return { kind: 'status', code: Number(m[1]) };
  return { kind: 'text' };
}

/**
 * 指令提取：扫全部 user 消息（从后往前），不能只看 lastUserText——
 * 宿主把 time-context（"Time sampled while preparing turn N…"）作为
 * 最后一条 user 消息注入（实测 2026-11-30），真实用户指令在其前。
 */
function extractInstruction(messages) {
  const userTexts = (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === 'user')
    .map((m) => (typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => p?.text ?? '').join('') : ''));
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const instr = parseInstruction(userTexts[i]);
    if (instr.kind !== 'text') return instr;
  }
  return { kind: 'text' };
}

// 指令原文 → 已响应过。历史里的 CALL_TOOL 消息每轮请求都在，
// 不去重会无限触发同一工具调用（实测 2026-11-30：宿主「Repeated tool call
// detected」警告 + 每轮 +2 消息，600+ 请求循环）。同指令第二次遇到回默认文本。
const answeredInstructions = new Set();

function instructionKey(instr) {
  return JSON.stringify(instr);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, requests: counter }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/reset') {
      resetRecords();
      counter = 0;
      answeredInstructions.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/records') {
      const rows = fs.existsSync(indexFile)
        ? fs.readFileSync(indexFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }
    // 单请求全 body（验工具结果内容用）
    const detailMatch = req.method === 'GET' && url.pathname.match(/^\/records\/(\d+)$/);
    if (detailMatch) {
      const f = path.join(recordDir, `req-${detailMatch[1]}.json`);
      if (!fs.existsSync(f)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `no record req-${detailMatch[1]}` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(fs.readFileSync(f, 'utf8'));
      return;
    }
    if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
        return;
      }
      recordRequest(body);
      const includeUsage = body?.stream_options?.include_usage === true;
      const id = `chatcmpl-fake-${counter}`;
      const instr = extractInstruction(body?.messages);
      if (instr.kind === 'status') {
        res.writeHead(instr.code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `fake-model forced status ${instr.code}`, type: 'fake_error' } }));
        return;
      }
      if (instr.kind === 'slow') {
        await new Promise((r) => setTimeout(r, Math.min(instr.ms, 120000)));
      }
      if (instr.kind === 'tool') {
        const key = instructionKey(instr);
        if (answeredInstructions.has(key)) {
          sendTextStream(res, id, DEFAULT_REPLY, includeUsage);
        } else {
          answeredInstructions.add(key);
          sendToolCallStream(res, id, instr.name, instr.args, includeUsage);
        }
      } else {
        sendTextStream(res, id, DEFAULT_REPLY, includeUsage);
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${url.pathname}` } }));
  } catch (err) {
    try {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
    } catch { /* headers already sent */ }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  console.log(`FAKE_MODEL_PORT=${addr.port}`);
  console.log(`FAKE_MODEL_READY record_dir=${recordDir}`);
});
