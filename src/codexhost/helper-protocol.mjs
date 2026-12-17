export const str = (value) => (typeof value === 'string' ? value.trim() : '');
export const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const objOf = (value) => (isPlainObject(value) ? value : {});

// Capture before confirmation or serialization. Only the reader sees the chunk's
// versions. A receipt advances just the corresponding snapshot of the caller.
export function resourceWrite(slot, method, p) {
  const versions = slot.versions;
  const preset = method === 'preset';
  const book = method === 'worldbook';
  const chat = method === 'library' && p.op === 'chatBook' && p.create === true;
  let key;
  if (book && p.op !== 'bind') key = 'book:' + p.name;
  if (preset && p.op !== 'load') key = 'preset:' + (p.name === 'in_use' || p.name == null ? slot.presetName : p.name);
  if (method === 'library' && p.op === 'regex') key = 'regex:' + p.type;
  if (method === 'store') {
    const scope = str(p.scope);
    if (['global', 'character', 'preset'].includes(scope)) key = scope;
    if (['script', 'extension'].includes(scope)) key = scope + ':' + str(p.scopeId);
  }
  if (!key && !chat) return {};
  const creating = (book || preset) && p.op === 'create';
  const version = versions?.get(key);
  const blind = book && p.op === 'append' && !version;
  if (blind) return {};
  if (!versions && !creating && !chat) throw Error('缺少资源版本，请更新后端并重新加载助手。');
  if (!version && !creating && !chat && method !== 'store') throw Error('请允许读取当前资源并重新加载助手。');
  const active = key === 'preset:' + slot.presetName;
  const parts = () => active ? [versions.get('preset'), versions.get('regex:preset')]
    : [versions.get('vars:' + key), versions.get('rules:' + key)];
  const baseline = preset && p.op === 'delete' ? [version, ...parts()].join('.') : version;
  return {
    baseline: creating ? undefined : baseline,
    accept(result) {
      if (!versions || (!result?.stored && !chat)) return;
      if (chat) {
        if (result?.created && result.version) versions.set('book:' + result.name, result.version);
        return;
      }
      if ((book || preset) && p.op === 'delete') { versions.delete(key); return; }
      if (preset && p.op === 'create' && result.versions) {
        const target = 'preset:' + result.name;
        versions.set(target, result.versions.body);
        versions.set('vars:' + target, result.versions.variables);
        versions.set('rules:' + target, result.versions.regex);
      } else if (preset && p.op === 'rename') {
        const target = 'preset:' + result.name;
        const [vars, rules] = parts();
        versions.delete(key);
        if (active) slot.presetName = result.name;
        else {
          versions.set('vars:' + target, vars);
          versions.set('rules:' + target, rules);
        }
        versions.set(target, result.version);
      } else if (result.version) versions.set(creating ? 'book:' + result.name : key, result.version);
    },
  };
}

// Never forward a frame's claims about the story, review or snapshot.
export const frameFields = (p) => { const { id, revision, reviewed, baseline, versions, version, ...rest } = objOf(p); return rest; };
