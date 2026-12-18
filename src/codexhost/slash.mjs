// A small STscript interpreter for triggerSlash(): the commands helper scripts use most, run against
// the helper runtime's own APIs. Nothing here reaches the reader except through `host`, which carries
// the same permissions and reviews as the matching TavernHelper functions.

const UNSUPPORTED = new Map([
  ['trigger', '主线续写只能由你在书房里发起，/trigger 不可用。'],
  ['continue', '主线续写只能由你在书房里发起，/continue 不可用。'],
  ['swipe', '新候选只能由你在书房里生成，/swipe 不可用。'],
  ['if', '暂不支持条件和循环命令（/if、/while、/times）。'],
  ['while', '暂不支持条件和循环命令（/if、/while、/times）。'],
  ['times', '暂不支持条件和循环命令（/if、/while、/times）。'],
  ['run', '暂不支持 /run 和快速回复。'],
]);

/** Splits a pipeline at top-level `|`: not inside quotes, `{{…}}` macros or `{:…:}` closures. */
export function splitPipeline(text) {
  const parts = [];
  let current = '', quote = false, macro = 0, closure = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], two = text.slice(i, i + 2);
    if (c === '\\' && i + 1 < text.length) { current += c + text[++i]; continue; }
    if (two === '{{') { macro++; current += two; i++; continue; }
    if (two === '}}' && macro) { macro--; current += two; i++; continue; }
    if (two === '{:') { closure++; current += two; i++; continue; }
    if (two === ':}' && closure) { closure--; current += two; i++; continue; }
    if (c === '"' && !macro && !closure) quote = !quote;
    if (c === '|' && !quote && !macro && !closure) { parts.push(current); current = ''; continue; }
    current += c;
  }
  parts.push(current);
  return parts.map(p => p.trim()).filter(Boolean);
}

/** `/name key=value key="quoted value" unnamed text` → { name, named, unnamed }. */
export function parseCommand(text) {
  const head = /^\/([\w:-]+)\s*/.exec(text);
  if (!head) throw Error('斜杠命令要以 / 开头：' + text.slice(0, 40));
  const named = {};
  let rest = text.slice(head[0].length);
  for (;;) {
    const m = /^([a-zA-Z_]\w*)=(?:"((?:[^"\\]|\\.)*)"|(\S*))\s*/.exec(rest);
    if (!m) break;
    named[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
    rest = rest.slice(m[0].length);
  }
  let unnamed = rest.trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(unnamed);
  if (quoted) unnamed = quoted[1].replace(/\\(.)/g, '$1');
  return { name: head[1].toLowerCase(), named, unnamed: unnamed.replace(/\\\|/g, '|') };
}

const PIPE = '\u0000pipe\u0000';
const show = v => v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
const parse = v => {
  const t = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^[[{]/.test(t)) try { return JSON.parse(t); } catch {}
  return v;
};
const numeric = v => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()));

/**
 * Runs one command line. `host` provides:
 * substitute(text), vars(scope) → { get(): object, set(object): Promise|void }, toast(text), setInput(text),
 * messages(range) → [{ role, name, message }], createMessage({ role, name?, message }), deleteMessages(range),
 * inject({ id, position, depth, role, content }), uninject(id?), generate(prompt, raw) → Promise<string>.
 * Returns the last pipe as a string, or undefined after /abort.
 */
export async function runSlash(command, host) {
  let pipe = '';
  for (const raw of splitPipeline(String(command ?? ''))) {
    if (raw.includes('{:')) throw Error('暂不支持斜杠命令里的代码块 {: … :}。');
    // {{pipe}} is filled in after the macros, so a previous result is never read as a macro itself.
    const { name, named, unnamed: given } = parseCommand(raw.replace(/\{\{pipe\}\}/gi, PIPE));
    const fill = text => host.substitute(text).split(PIPE).join(pipe);
    for (const key of Object.keys(named)) named[key] = fill(named[key]);
    const unnamed = given ? fill(given) : pipe;
    if (name === 'abort') return undefined;
    pipe = show(await step(name, named, unnamed, host));
  }
  return pipe;
}

async function step(name, named, unnamed, host) {
  if (UNSUPPORTED.has(name)) throw Error(UNSUPPORTED.get(name));
  const global = /globalvar$/.test(name);
  const scope = global ? 'global' : 'chat';
  const vars = () => host.vars(scope);
  const keyOf = () => {
    const key = named.key ?? named.name ?? (/^(get|flush|inc|dec)/.test(name) ? unnamed : '');
    if (!String(key).trim()) throw Error(`/${name} 需要变量名。`);
    return String(key).trim();
  };
  const read = (key, index) => {
    const value = vars().get()[key];
    if (index === undefined || index === '') return value;
    const inner = typeof value === 'string' ? parse(value) : value;
    return inner && typeof inner === 'object' ? inner[index] : undefined;
  };
  const write = async (key, value, index) => {
    const table = { ...vars().get() };
    if (index === undefined || index === '') table[key] = value;
    else {
      const current = typeof table[key] === 'string' ? parse(table[key]) : table[key];
      const inner = Array.isArray(current) ? [...current] : current && typeof current === 'object' ? { ...current } : {};
      inner[Array.isArray(inner) && /^\d+$/.test(index) ? Number(index) : index] = value;
      table[key] = inner;
    }
    await vars().set(table);
    return value;
  };
  const operands = () => unnamed.split(/\s+/).filter(Boolean).map(t => {
    if (numeric(t)) return Number(t);
    const v = vars().get()[t];
    if (!numeric(v)) throw Error(`/${name} 的参数不是数字：${t.slice(0, 40)}`);
    return Number(v);
  });

  switch (name) {
    case 'pass': return unnamed;
    case 'echo': host.toast(unnamed); return unnamed;
    case 'setinput': await host.setInput(unnamed); return '';
    case 'getvar': case 'getglobalvar': return read(keyOf(), named.index) ?? '';
    case 'setvar': case 'setglobalvar': return write(keyOf(), parse(unnamed), named.index);
    case 'addvar': case 'addglobalvar': {
      const key = keyOf(), old = read(key, named.index), add = parse(unnamed);
      const list = typeof old === 'string' ? parse(old) : old;
      const next = Array.isArray(list) ? [...list, add]
        : (old === undefined || old === '' || numeric(old)) && numeric(add) ? Number(old || 0) + Number(add)
          : show(old) + unnamed;
      return write(key, next, named.index);
    }
    case 'incvar': case 'incglobalvar': case 'decvar': case 'decglobalvar': {
      const key = keyOf(), old = read(key);
      if (old !== undefined && old !== '' && !numeric(old)) throw Error(`变量 ${key} 不是数字。`);
      return write(key, Number(old || 0) + (name.startsWith('inc') ? 1 : -1));
    }
    case 'flushvar': case 'flushglobalvar': {
      const key = keyOf(), table = { ...vars().get() };
      delete table[key];
      await vars().set(table);
      return '';
    }
    case 'listvar': return { local: host.vars('chat').get(), global: host.vars('global').get() };
    case 'add': return operands().reduce((a, b) => a + b, 0);
    case 'mul': return operands().reduce((a, b) => a * b, 1);
    case 'sub': case 'div': case 'mod': {
      const [a, b] = operands();
      if (b === undefined) throw Error(`/${name} 需要两个数。`);
      if (name !== 'sub' && b === 0) throw Error('不能除以 0。');
      return name === 'sub' ? a - b : name === 'div' ? a / b : a % b;
    }
    case 'len': {
      const v = parse(unnamed);
      return Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : [...String(unnamed)].length;
    }
    case 'trim': return unnamed.trim();
    case 'messages': {
      const names = named.names !== 'off';
      const rows = host.messages(unnamed || '0-{{lastMessageId}}');
      return rows.map(m => names ? `${m.name}: ${m.message}` : m.message).join('\n\n');
    }
    case 'send': await host.createMessage({ role: 'user', message: unnamed }); return '';
    case 'sendas': {
      if (!named.name) throw Error('/sendas 需要 name=。');
      await host.createMessage({ role: 'assistant', name: named.name, message: unnamed });
      return '';
    }
    case 'cut': await host.deleteMessages(unnamed); return '';
    case 'inject': {
      if (!named.id) throw Error('/inject 需要 id=。');
      if ((named.position ?? 'after') !== 'chat')
        throw Error('/inject 只支持 position=chat（按深度插入聊天记录）。');
      host.inject({ id: named.id, position: 'in_chat', depth: Number(named.depth ?? 4) || 0,
        role: ['user', 'assistant', 'system'].includes(named.role) ? named.role : 'system', content: unnamed });
      return '';
    }
    case 'flushinject': case 'flushinjects': host.uninject(unnamed || undefined); return '';
    case 'gen': case 'genraw': return host.generate(unnamed, name === 'genraw');
    default: throw Error(`不支持的斜杠命令：/${name}`);
  }
}
