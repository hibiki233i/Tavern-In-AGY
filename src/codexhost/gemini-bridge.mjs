// Tavern Studio ⇄ Gemini App bridge: a stdio MCP server the Gemini App starts in Task mode.
// Built-ins only, so it runs on any system Node 18+. The reader writes it to its data directory.
//
// The writing material reaches Gemini as the Task's own user message; this server only takes the
// finished text back. Gemini freezes a tool's arguments when the server is linked, so never change
// submit_turn or report_error in place: add a tool and bump BRIDGE_VERSION instead.
//
// Files in the handoff directory, all named after the request id (a UUID):
//   <id>.gemini.json  written by the reader: the active request and its one-time receipt code
//   <id>.submitted    claimed here once, so a request has at most one outcome
//   <id>.out.md       the submitted text (renamed into place, never partially visible)
//   <id>.err.json     a reported failure
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = 1;
/** Behaviour changes that keep the v1 arguments, so Gemini needs no new link. */
export const BRIDGE_REVISION = 1;
export const SERVER_NAME = 'tavern-studio';
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTENT_LIMIT = 256 * 1024;
const REASON_LIMIT = 500;
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const LOG_LIMIT = 256 * 1024;
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

// Gemini screens what a third-party tool returns before the model sees it, and refuses a result that
// reads like instructions (permission_denied, a "sybill" policy). Live runs: bare receipts always
// passed; "please reply only with this receipt" and the writing material itself were refused, even
// though the submission had already been saved. So descriptions state facts, results are a status
// code with a fact, and every "do this next" lives in the user's own message (gemini.ts).
const idField = { type: 'string', description: '用户消息中给出的请求编号。', maxLength: 64 };
const codeField = { type: 'string', description: '用户消息末尾的本轮校验码。', maxLength: 64 };
const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const TOOLS = [
  {
    name: 'submit_turn',
    title: '提交酒馆正文',
    description: '把一次酒馆写作请求的完整正文保存到酒馆书房。每个请求只接受一次提交，成功时返回 RECEIVED 回执，' +
      '被拒时返回 REJECTED 和原因代码。',
    inputSchema: {
      type: 'object',
      properties: { request_id: idField, receipt_code: codeField,
        content: { type: 'string', description: '完整正文原文。', maxLength: CONTENT_LIMIT } },
      required: ['request_id', 'receipt_code', 'content'], additionalProperties: false,
    },
    annotations: writes,
  },
  {
    name: 'report_error',
    title: '报告无法完成',
    description: '记录一次酒馆写作请求无法完成的原因，酒馆书房会把原因显示给用户。与 submit_turn 共用一次提交机会。',
    inputSchema: {
      type: 'object',
      properties: { request_id: idField, receipt_code: codeField,
        reason: { type: 'string', description: '无法完成的原因，一两句话。', maxLength: REASON_LIMIT } },
      required: ['request_id', 'receipt_code', 'reason'], additionalProperties: false,
    },
    annotations: writes,
  },
];

/** A refusal the model sees as "REJECTED <code>：<fact>". The fact never tells the model what to do. */
class ToolError extends Error {
  constructor(code, fact) { super(`REJECTED ${code}：${fact}`); }
}

function sameCode(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// Read a small regular file without following a link planted in its place.
function readPlain(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new ToolError('bad_record', '请求记录无效。');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function handoffDir(dir) {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory()) throw new ToolError('no_handoff', '酒馆书房的交接目录不存在。');
  return dir;
}

function activeRequest(dir, id) {
  if (typeof id !== 'string' || !KEY.test(id)) throw new ToolError('bad_request_id', 'request_id 不是有效的请求编号。');
  let request;
  try { request = JSON.parse(readPlain(join(handoffDir(dir), id + '.gemini.json'), 4096)); }
  catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('not_found', '这个请求已取消或不存在。');
  }
  if (!request || request.v !== 1 || request.key !== id || typeof request.nonce !== 'string' ||
      !Number.isFinite(request.createdAt)) throw new ToolError('bad_record', '请求记录无效。');
  if (Date.now() - request.createdAt > REQUEST_TTL_MS) throw new ToolError('expired', '这个请求已过期。');
  return request;
}

/** One gentle repair: a whole answer wrapped in a single code fence. Anything else stays as written. */
export function unwrapFence(text) {
  const match = /^\s*```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(text);
  return match && !match[1].includes('```') ? match[1] : text;
}

function claim(dir, id) {
  try { closeSync(openSync(join(dir, id + '.submitted'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)); }
  catch (error) {
    if (error?.code === 'EEXIST') throw new ToolError('duplicate', '这个请求已经提交过。');
    throw error;
  }
}

// Write next to the target and rename, so the reader never sees half a file.
function place(dir, id, suffix, data) {
  const target = join(dir, id + suffix);
  const tmp = target + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  // Stopped while this was being written: take the text back so it cannot land on a newer turn.
  if (!lstatSync(join(dir, id + '.gemini.json'), { throwIfNoEntry: false })) {
    rmSync(target, { force: true });
    throw new ToolError('cancelled', '这个请求已被取消，正文未保存。');
  }
}

function text(value, isError = false) {
  return { content: [{ type: 'text', text: value }], isError };
}

export function callTool(dir, name, args, log = () => {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  try {
    if (name !== 'submit_turn' && name !== 'report_error') throw new ToolError('unknown_tool', '没有这个工具。');
    const request = activeRequest(dir, a.request_id);
    if (typeof a.receipt_code !== 'string' || !sameCode(a.receipt_code.trim(), request.nonce))
      throw new ToolError('receipt_mismatch', 'receipt_code 与本轮校验码不一致。');
    if (name === 'report_error') {
      const reason = typeof a.reason === 'string' ? a.reason.replace(/\s+/g, ' ').trim().slice(0, REASON_LIMIT) : '';
      if (!reason) throw new ToolError('empty_reason', 'reason 为空。');
      claim(dir, request.key);
      place(dir, request.key, '.err.json', JSON.stringify({ v: 1, reason, at: Date.now() }));
      log('error ' + request.key);
      return text('RECORDED-' + randomBytes(4).toString('hex'));
    }
    const content = typeof a.content === 'string' ? unwrapFence(a.content) : '';
    if (!content.trim()) throw new ToolError('empty_content', 'content 为空。');
    if (Buffer.byteLength(content) > CONTENT_LIMIT) throw new ToolError('too_large', 'content 超过 256 KiB。');
    claim(dir, request.key);
    place(dir, request.key, '.out.md', content);
    log(`submit ${request.key} bytes=${Buffer.byteLength(content)}`);
    return text('RECEIVED-' + randomBytes(4).toString('hex'));
  } catch (error) {
    if (error instanceof ToolError) {
      log('reject ' + error.message.split('：')[0].slice(9));
      return text(error.message, true);
    }
    log('fail ' + (error?.code || 'error'));
    return text('FAILED write_error：酒馆书房的交接目录无法写入。', true);
  }
}

/** One JSON-RPC message in, at most one reply out (null for notifications). */
export function handleMessage(dir, message, log = () => {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const { id, method, params } = message;
  if (id === undefined || id === null) return null;
  const reply = result => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': {
      log('init');
      const asked = params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS.at(-2),
        capabilities: { tools: { listChanged: false } },
        // No server instructions: they reach the model through the same screening as tool results.
        serverInfo: { name: SERVER_NAME, title: '酒馆书房', version: `${BRIDGE_VERSION}.${BRIDGE_REVISION}.0` },
      });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': return reply(callTool(dir, params?.name, params?.arguments, log));
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }
}

function logger(file) {
  return (event) => {
    try {
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) truncateSync(file, 0);
      appendFileSync(file, new Date().toISOString() + ' ' + process.pid + ' ' + event + '\n', { mode: 0o600 });
    } catch { /* Logging never blocks a submission. */ }
  };
}

function main() {
  const self = fileURLToPath(import.meta.url);
  const at = process.argv.indexOf('--handoff');
  const dir = resolve(at > 0 && process.argv[at + 1] ? process.argv[at + 1] : join(dirname(self), '..', 'handoff'));
  const log = logger(join(dirname(self), 'bridge.log'));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const answer = handleMessage(dir, message, log);
    if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
  });
  lines.on('close', () => process.exit(0));
}

const entry = process.argv[1];
if (entry) {
  let direct = false;
  try { direct = realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
  if (direct) main();
}
