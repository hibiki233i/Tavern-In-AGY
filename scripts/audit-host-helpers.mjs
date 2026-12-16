// Static inventory only. Never evaluate imported code or report names, paths or values.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { stripLiteral } from 'strip-literal';

const [types, ...files] = process.argv.slice(2);
if (!types || !files.length) throw Error('用法: node scripts/audit-host-helpers.mjs <JS-Slash-Runner/@types> <JSON...>');
const names = new Set();
for (const dir of ['function', 'iframe']) {
  for (const file of readdirSync(join(types, dir)).filter(f => f.endsWith('.d.ts'))) {
    const source = readFileSync(join(types, dir, file), 'utf8');
    for (const [, name] of source.matchAll(/^\s*declare function (\w+)/gm)) names.add(name);
  }
}
const ecosystem = new Set(['SillyTavern', 'TavernHelper', 'Mvu', 'getContext', 'parent', 'localStorage', 'fetch',
  'toastr', 'tavern_events', 'iframe_events', 'registerFunctionTool', 'getTokenCountAsync', 'saveSettingsDebounced', 'builtin']);
let scripts = 0, disabled = 0, bytes = 0;
const references = {}, environment = {}, possible = {};
const implemented = new Set(JSON.parse(readFileSync(new URL('../docs/codexhost-helper-api.json', import.meta.url), 'utf8')));
function visit(node, enabled = true, inScripts = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    if (inScripts && typeof node[0] === 'string' && node[0] !== 'scripts') return;
    for (const child of node) visit(child, enabled, inScripts);
    return;
  }
  if (inScripts && typeof node.content === 'string') {
    if (!enabled || node.enabled === false) { disabled++; return; }
    scripts++;
    bytes += Buffer.byteLength(node.content);
    const ids = new Set(stripLiteral(node.content).match(/[\w$]+/g));
    // Quoted lookups and code stored in strings are lower-confidence findings.
    const raw = new Set(node.content.match(/[\w$]+/g));
    for (const id of names) if (!ids.has(id) && raw.has(id)) possible[id] = (possible[id] ?? 0) + 1;
    for (const id of ids) {
      const result = names.has(id) ? references : ecosystem.has(id) ? environment : null;
      if (result) result[id] = (result[id] || 0) + 1;
    }
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    const helper = /^(tavern_helper|TavernHelper)$/.test(key);
    visit(value, enabled && (!inScripts || node.enabled !== false),
      /^(helperScripts|tavernHelperScripts)$/.test(key) || (helper && Array.isArray(value)) ||
      (inScripts && ['scripts', 'children', 'value'].includes(key)) || (helper && !!value?.scripts));
  }
}
for (const file of files) visit(JSON.parse(readFileSync(file, 'utf8')));
const matched = [...names].filter(id => implemented.has(id));
const missing = Object.keys(references).filter(id => !implemented.has(id));
console.log(JSON.stringify({ declaredFunctions: names.size, matchingNames: matched.length,
  scripts, disabled, bytes, references, missing, possible, environment }, null, 2));
