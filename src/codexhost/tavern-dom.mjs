// A mount point in the assistant document. The browser's actual embedding
// document and the relay remain separate from the DOM seen by extensions.
export function installTavernDom(context, jquery, substitute) {
  if (!document.body || typeof document.createElement !== 'function') return;
  const mount = document.createElement('iframe');
  mount.hidden = true;
  mount.setAttribute('sandbox', '');
  mount.setAttribute('title', '酒馆助手挂载点');
  document.body.append(mount);
  if (!window.frameElement) Object.defineProperty(window, 'frameElement', { configurable: true, value: mount });
  // srcdoc has no hierarchical location for relative URL resolution.
  window.SPresetExtensionLogImports = {
    extensionNames: ['TavernHelper', 'EjsTemplate'],
    getExtensionManifest: id => ({ display_name: id }),
  };
  const presetMenu = document.querySelector('#openai_preset_import_file');
  const label = () => {
    const entry = document.getElementById('open_s_preset_menu');
    if (entry && !entry.textContent.trim()) entry.append('预设增强菜单');
  };
  if (presetMenu) new MutationObserver(label).observe(presetMenu.parentElement, { childList: true });
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, options) => {
    if (input === '/version' && (!options?.method || options.method === 'GET'))
      return Promise.resolve(Response.json({ pkgVersion: '1.13.5', agent: 'CodexHost' }));
    return nativeFetch(input, options);
  };
  const settings = context.chatCompletionSettings;
  settings.prompt_order = [{ character_id: 100000, order: [] }, { character_id: 100001,
    order: settings.prompts.filter(p => !p.unused).map(p => ({ identifier: p.identifier, enabled: !!p.enabled })) }];
  class Message {
    constructor(role, content, identifier) { Object.assign(this, { role, content, identifier }); }
  }
  class MessageCollection {
    constructor(identifier, collection = []) { Object.assign(this, { identifier, collection }); }
    add(item) { this.collection.push(item); }
    getChat() { return this.collection.flatMap(m => m instanceof MessageCollection ? m.getChat() : [m]); }
  }
  class Prompt {
    constructor(row) { Object.assign(this, row); }
  }
  const promptManager = {
    serviceSettings: settings,
    getActiveGroupCharacters: () => [],
    preparePrompt(row) { return new Prompt({ ...row, content: substitute(row.content || '') }); },
    getPromptById: id => settings.prompts.find(p => p.identifier === id),
    setChatCompletion(chat) { this.chatCompletion = chat; },
  };
  const manager = {
    getSelectedPresetName: () => settings.preset_settings_openai,
    getPresetList: () => context.getPresetNames(),
    getPresetByName: name => name === settings.preset_settings_openai ? structuredClone(settings) : null,
  };
  Object.assign(context, {
    Message, MessageCollection, promptManager, getPresetManager: () => manager,
    POPUP_TYPE: { DISPLAY: 1, CONFIRM: 2, INPUT: 3 },
    callGenericPopup(content, type, initial = '') {
      const box = document.createElement('section');
      box.setAttribute('role', 'dialog');
      box.style.cssText = 'border:1px solid;padding:10px;max-height:520px;overflow:auto';
      if (content instanceof Node) box.append(content);
      else box.innerHTML = String(content);
      const field = document.createElement('input');
      if (type === 3) { field.value = initial; box.append(field); }
      document.body.prepend(box);
      return new Promise(resolve => {
        const button = (label, answer) => {
          const el = document.createElement('button');
          el.textContent = label;
          el.onclick = () => { box.remove(); resolve(answer && type === 3 ? field.value : answer); };
          box.append(el);
          return el;
        };
        if (type !== 1) button('取消', false);
        button(type === 1 ? '关闭' : '确定', true).focus();
      });
    },
    uuidv4: () => crypto.randomUUID(), isMobile: () => window.innerWidth < 640,
    substituteParamsExtended: substitute,
  });
  // Resolve ST's relative imports in injected module scripts inside this frame.
  const modules = {
    './script.js': 'export const {getContext,eventSource,eventTypes:event_types,substituteParams,saveSettingsDebounced}=SillyTavern; export const streamingProcessor=null, displayVersion="CodexHost";',
    './scripts/extensions.js': 'export const {getContext,extensionSettings:extension_settings}=SillyTavern;',
    './scripts/openai.js': 'export const {promptManager,MessageCollection,Message,chatCompletionSettings:oai_settings}=SillyTavern; export const sendOpenAIRequest=(type,messages)=>SillyTavern.generateRaw({ordered_prompts:messages});',
    './scripts/preset-manager.js': 'export const {getPresetManager}=SillyTavern;',
    './scripts/utils.js': 'export const {uuidv4}=SillyTavern; export const equalsIgnoreCaseAndAccents=(a,b)=>String(a).localeCompare(String(b),undefined,{sensitivity:"base"})===0, getSanitizedFilename=s=>String(s).replace(/[^a-z0-9_. -]/gi,"_");',
  };
  const map = document.createElement('script');
  map.type = 'importmap';
  map.textContent = JSON.stringify({ imports: Object.fromEntries(Object.entries(modules)
    .map(([path, source]) => [path, 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source)])) });
  document.head.append(map);
  // The regex editor uses the small enable/disable + vertical sorting subset of jQuery UI.
  if (!jquery.fn.sortable) jquery.fn.sortable = function (options) {
    return this.each(function () {
      if (typeof options === 'string') { this.dataset.sortDisabled = String(options === 'disable'); return; }
      if (this.dataset.sortDisabled !== undefined) return;
      this.dataset.sortDisabled = 'false';
      let item;
      const row = node => [...this.children].find(child => child.contains(node));
      this.addEventListener('pointerdown', event => {
        const target = row(event.target);
        if (target) target.draggable = this.dataset.sortDisabled !== 'true';
      });
      this.addEventListener('dragstart', event => {
        item = row(event.target);
        if (item) options?.start?.call(this, event, { item: jquery(item) });
      });
      this.addEventListener('dragover', event => {
        if (!item) return;
        event.preventDefault();
        const target = row(event.target);
        if (target && target !== item) {
          const rect = target.getBoundingClientRect();
          this.insertBefore(item, event.clientY < rect.top + rect.height / 2 ? target : target.nextSibling);
        }
      });
      this.addEventListener('dragend', event => {
        if (item) options?.stop?.call(this, event, { item: jquery(item) });
        item = null;
      });
    });
  };
}
