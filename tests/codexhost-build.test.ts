import { execFileSync } from 'node:child_process';
import {
  appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { buildHostExtension, validateHostPackage } from '../scripts/build-host.mjs';

const limit = 2 * 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tavern-host-build-'));
  roots.push(root);
  const sourceDir = join(root, 'src', 'codexhost');
  const outDir = join(root, 'out');
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'manifest.json'), JSON.stringify({
    manifestVersion: 2, id: 'tavern-studio',
    page: { entry: 'page.mjs', style: 'reader.css' },
    web: { entry: 'web.mjs', style: 'reader.css' },
    backend: { entry: 'backend.mjs' },
    ...overrides,
  }));
  writeFileSync(join(sourceDir, 'page.mjs'), 'export function mount() {}');
  writeFileSync(join(sourceDir, 'web.mjs'), "export { mount } from './page.mjs';");
  writeFileSync(join(sourceDir, 'reader.css'), 'body { color: black; }');
  const backend = fileURLToPath(new URL('../src/codexhost/backend.ts', import.meta.url));
  symlinkSync(backend, join(sourceDir, 'backend.ts'));
  return { root, sourceDir, outDir };
}

// Exercise native ESM outside Vite and the repository's node_modules resolution path.
function runBackend(outDir: string, script: string) {
  const output = execFileSync(process.execPath, ['--input-type=module'], {
    cwd: outDir, encoding: 'utf8', timeout: 5000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    input: `
      const { activate, Studio, SETUP } = await import('./backend.mjs');
      ${script}
    `,
  });
  return JSON.parse(output);
}

it('builds six files and runs plain stories even when the sandbox module is absent', async () => {
  const { sourceDir, outDir } = fixture();
  mkdirSync(outDir);
  writeFileSync(join(outDir, 'stale.html'), '');
  writeFileSync(join(sourceDir, 'unused.mjs'), '');
  await buildHostExtension({ sourceDir, outDir });

  const assets = ['manifest.json', 'page.mjs', 'reader.css', 'web.mjs'];
  expect(readdirSync(outDir).sort()).toEqual(['backend.mjs', 'ejs-sandbox.mjs', ...assets]);
  for (const name of assets) {
    expect(readFileSync(join(outDir, name))).toEqual(readFileSync(join(sourceDir, name)));
  }
  for (const file of validateHostPackage(outDir)) {
    expect(file.name).not.toMatch(/\.(wasm|html)$/i);
    if (file.name.endsWith('.mjs')) expect(file.bytes).toBeLessThanOrEqual(limit);
  }
  rmSync(join(outDir, 'ejs-sandbox.mjs'));

  const { stories, prompt } = runBackend(outDir, `
    const methods = {};
    await activate({ dataDir: '../data', handle(name, fn) { methods[name] = fn; } });
    const story = await methods.create({ json: JSON.stringify({ data: {
      name: '远岚', first_mes: '{{char}}点起灯。',
      character_book: { entries: [{ keys: ['灯塔'], content: '守塔人每晚巡逻。' }] },
    } }) });
    const { stories } = await methods.library();
    const { prompt } = await methods.previewDetail({ ...await methods.get(story), input: '走向灯塔' });
    console.log(JSON.stringify({ stories, prompt }));
  `);
  expect(stories).toMatchObject([{ name: '远岚', count: 0 }]);
  expect(prompt).toContain('远岚点起灯。');
  expect(prompt).toContain('守塔人每晚巡逻。');
});

it('runs packaged QuickJS from memory with no node_modules, interrupts loops and recovers', async () => {
  const { root, sourceDir, outDir } = fixture();
  await buildHostExtension({ sourceDir, outDir });
  expect(readdirSync(root)).not.toContain('node_modules');
  const result = runBackend(outDir, `
    const methods = {};
    await activate({ dataDir: '../data', handle(name, fn) { methods[name] = fn; } });
    const story = await methods.create({ json: JSON.stringify({
      name: '远岚', first_mes: '<initvar>{"score":42}</initvar>分数=<%= getvar("stat_data.score") %>',
      description: '<%= _.upperCase("northWind") %> <%= getvar("stat_data.score") %>',
    }) });
    const sandbox = await import('./ejs-sandbox.mjs');
    const loop = '<% while (true) {} %>';
    const bad = await methods['story.configure']({ ...story, authorsNote: loop, authorsNoteEnabled: true });
    const interrupted = await methods.previewDetail({ ...bad, input: '继续' });
    const good = await methods['story.configure']({ ...bad, authorsNote: '<%= char %>回来了' });
    const next = await methods.previewDetail({ ...good, input: '继续' });
    console.log(JSON.stringify({ ready: sandbox.isHostEjsSandboxReady(), opening: story.opening,
      stopped: interrupted.prompt.includes(loop), next }));
  `);
  expect(result).toMatchObject({ ready: true, opening: '分数=42', stopped: true, next: { ejsEvaluated: true } });
  expect(result.next.prompt).toContain('NORTH WIND 42');
  expect(result.next.prompt).toContain('远岚回来了');
});

it('runs the CLI against a temporary project and reports the custom output sizes', () => {
  const { root, outDir } = fixture();
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts', 'build-host.mjs');
  copyFileSync(new URL('../scripts/build-host.mjs', import.meta.url), script);
  const modules = fileURLToPath(new URL('../node_modules', import.meta.url));
  symlinkSync(modules, join(root, 'node_modules'), 'dir');

  const report = execFileSync(process.execPath, [script, '--out', 'out'], { cwd: root, encoding: 'utf8' });
  const files = validateHostPackage(outDir);
  const bytes = statSync(join(outDir, 'backend.mjs')).size;
  expect(report).toContain(`backend.mjs  ${bytes} bytes`);
  expect(report).toContain(`ejs-sandbox.mjs  ${statSync(join(outDir, 'ejs-sandbox.mjs')).size} bytes`);
  expect(report).toContain(`6 files, ${files.reduce((sum, file) => sum + file.bytes, 0)} bytes total`);
});

it('validates MVU patches in the bundled Studio without running the Host CLI', async () => {
  const { outDir } = await buildHostExtension(fixture());
  const floors = runBackend(outDir, `
    import assert from 'node:assert/strict';
    const thread = { threadId: 'mock', harnessId: 'codex' };
    let result = '';
    const studio = new Studio('../data', async ([, action]) => {
      if (action === 'send') return { ...thread, turnId: 'next', status: 'running' };
      assert.equal(action, 'read');
      return {
        ...thread, totalTurns: 1, status: 'completed',
        turns: [{ messages: [{ role: 'user', text: SETUP }] }],
        turn: { turnId: result ? 'next' : 'init', status: 'completed' },
        result: { availability: 'available', text: result },
      };
    });
    const { id } = studio.create({ json: JSON.stringify({ name: '远岚', first_mes: '起风了。' }) });
    const selection = { id, revision: 0, harness: 'codex', thread: 'mock', input: '登塔' };
    await studio.bind(selection);
    await studio.start(selection);
    result = '登顶。<update>[{"op":"add","path":"/_locked","value":1}]</update>';
    await assert.rejects(studio.sync({ id }), /状态更新/);
    result = '登顶。<update>[{"op":"add","path":"/height","value":1}]</update>';
    console.log(JSON.stringify((await studio.sync({ id })).floors));
  `);
  expect(floors).toMatchObject([{ text: '登顶。', state: { height: 1 } }]);
});

it('keeps the previous package if a declared source file is missing', async () => {
  const options = fixture();
  await buildHostExtension(options);
  rmSync(join(options.sourceDir, 'page.mjs'));
  await expect(buildHostExtension(options)).rejects.toThrow(/missing.*page\.mjs/i);
  expect(() => validateHostPackage(options.outDir)).not.toThrow();
});

it.each([
  [{ manifestVersion: 1 }, /manifestVersion/],
  [{ id: ' ' }, /id/],
  [{ page: { entry: '../escape.mjs' } }, /page\.entry.*escape\.mjs/],
  [{ web: { entry: 'web.mjs', style: '/outside.css' } }, /web\.style/],
  [{ backend: { entry: 'C:\\outside.mjs' } }, /backend\.entry/],
] as const)('rejects invalid manifest fields %j', async (overrides, error) => {
  await expect(buildHostExtension(fixture(overrides))).rejects.toThrow(error);
});

it('copies nested desktop files and detects a missing packaged style', async () => {
  const options = fixture({ desktop: { entry: 'ui/main.js', style: 'ui/main.css' } });
  const ui = join(options.sourceDir, 'ui');
  mkdirSync(ui);
  writeFileSync(join(ui, 'main.js'), 'export {}');
  writeFileSync(join(ui, 'main.css'), 'body {}');
  const { outDir } = await buildHostExtension(options);
  expect(readdirSync(join(outDir, 'ui')).sort()).toEqual(['main.css', 'main.js']);
  rmSync(join(outDir, 'ui/main.css'));
  expect(() => validateHostPackage(outDir)).toThrow(/missing.*main\.css/i);
});

it('rejects a symlinked parent of a declared asset', async () => {
  const options = fixture({ page: { entry: 'linked/page.mjs' } });
  mkdirSync(options.outDir);
  writeFileSync(join(options.outDir, 'page.mjs'), '');
  symlinkSync(options.outDir, join(options.sourceDir, 'linked'), 'dir');
  await expect(buildHostExtension(options)).rejects.toThrow(/symlink.*page\.mjs/i);
});

it.each(['index.html', 'module.wasm'])('rejects undeclared nested %s files', async name => {
  const { outDir } = await buildHostExtension(fixture());
  mkdirSync(join(outDir, 'extra'));
  writeFileSync(join(outDir, 'extra', name), '');
  expect(() => validateHostPackage(outDir)).toThrow(name);
});

it.each(['js', 'mjs', 'cjs'])('accepts exactly 2 MiB of .%s and rejects one extra byte', async ext => {
  const { outDir } = await buildHostExtension(fixture());
  const file = join(outDir, `extra.${ext}`);
  writeFileSync(file, Buffer.alloc(limit));
  expect(() => validateHostPackage(outDir)).not.toThrow();
  appendFileSync(file, 'x');
  expect(() => validateHostPackage(outDir)).toThrow(/extra\..*2 MiB/);
});

async function runReaderProbe(script: string) {
  const { outDir } = fixture();
  await buildHostExtension({ outDir });
  // Exercise the packaged reader closure with its real RPCs, skipping only the visual DOM.
  const page = readFileSync(join(outDir, 'page.mjs'), 'utf8');
  writeFileSync(join(outDir, 'probe.mjs'), page.replace('  render();\n  void load();\n  return dispose;',
    '  return { state, applyView, async refresh(){const r=await call("get",{id:state.story.id});applyView(r.view,r.seq)}, readBackground, helperGens, renderBody, prime(){bodyKey=bodySignature()}, syncAssistant, startAssistant, sandboxFrame, floorVariables, helperDo, bridgeFrames, helperTitle, helperReview, reviewRequest, plateStage, plateSizesNow, setHelperMode, setHelperFloat, floatBox, helperGrip, helperCorner, helperHome, helperPanel, header, root, get helperMode(){return helperMode}, set resident(v){resident=v}, get proposal(){return proposal}, get resident(){return resident} };')
    .replace('  function render() {', '  function render() { syncAssistant(); return;'));
  expect(runBackend(outDir, `
    import assert from 'node:assert/strict';
    import { resolve } from 'node:path';
    const { mount } = await import('./probe.mjs');
    const dataDir = process.env.CODEXHOST_DATA_DIR = resolve('../data');
    const rpc = {};
    await activate({ dataDir, handle(k, fn) { rpc[k] = fn; } });
    const control = {disabled:false};
    const el = () => ({ querySelectorAll(){return [control]}, style: { setProperty(){}, removeProperty(){} }, value: '', dataset: {},
      classList: { contains(){return false}, toggle(){} }, replaceChildren(...kids){this.kids=kids}, append(...kids){(this.kids ??= []).push(...kids)},
      setAttribute(k,v){this[k]=v}, getAttribute(k){return this[k] ?? null}, removeAttribute(k){delete this[k]},
      getBoundingClientRect(){return {width:500,height:200}}, addEventListener(k,f){this[k]=f} });
    const doc = { createElement: el, documentElement: el(), addEventListener(){},
      defaultView: { MutationObserver: class {observe(){}}, addEventListener(){}, clearTimeout, setTimeout } };
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const callFrame = (panel, method, p, slot = panel.resident) =>
      panel.helperDo(method, p, slot.token, panel.bridgeFrames.get(slot.token));
    ${script}
    console.log('true');
  `)).toBe(true);
}

it('isolates floor variables before assistant sync and keeps the chat book caller alive', async () => {
  await runReaderProbe(`
    let gate;
    const o = mount({ ...el(), ownerDocument: doc }, { backend: { async invoke(k,v) {
      const result = await rpc[k](v);
      if (k === 'helper.chunk' && gate) await gate;
      return result;
    } } });
    const create = async name => rpc['story.configure']({
      ...await rpc.create({ json: JSON.stringify({ name, first_mes:'hi' }) }),
      richDisplayEnabled:true, richBridgeEnabled:true, helperAccess:{ directWrite:true }
    });
    const b = await create('B');
    await rpc['helper.save']({ name:'test', content:'//test', enabled:true });
    const a = await create('A');
    await rpc['helper.store']({ id:a.id, revision:a.revision, scope:'character', scopeId:a.cardId, value:{ note:'ONLY_A_629' } });
    const frame = story => {
      o.state.story = story;
      return o.sandboxFrame('plate','<div>widget</div>',true,'test','b',{story,place:'open'}).srcdoc;
    };
    Object.assign(o.state,{ story:a, view:'reader', loading:false });
    o.syncAssistant();
    await tick();
    assert(frame(a).includes('ONLY_A_629'));
    for (const other of [b, {...a,id:'another'}, {...a,cardId:'another'}, {...a,helperKey:'another'},
      {...a,helperAccess:{}}, {...a,richBridgeEnabled:false}]) assert(!frame(other).includes('ONLY_A_629'));
    o.state.story = a;
    const token = o.resident.token, slot = o.bridgeFrames.get(token);
    const call = (method, p) => o.helperDo(method, p, token, slot);
    const book = await call('library', { op:'chatBook', create:true });
    assert.equal(book.created,true);
    assert.equal(o.resident.token,token);
    assert.equal((await call('library', { op:'chatBook', create:true })).created,false);
    const receipt = await call('worldbook', { op:'append', name:book.name, entries:[{content:'first'}] });
    assert.equal(receipt.uids.length,1);
    await call('store', { scope:'message', messageId:0, value:{ note:'CURRENT_347' } });
    assert(frame(o.state.story).includes('CURRENT_347'));
    await call('messages', { change:{ op:'create', messages:['u1','a1','u2','a2'].map((message,i) =>
      ({ message, role:i % 2 ? 'assistant' : 'user' })) } });
    await call('store', { scope:'message', messageId:4, value:{ note:'MOVE_911' } });
    o.state.story = await rpc['story.configure']({ id:a.id, revision:o.state.story.revision, helperAccess:{directWrite:false} });
    o.syncAssistant();
    await tick();
    const reviewer = o.resident.token;
    const move = o.helperDo('messages', { change:{ op:'rotate', begin:1, middle:3, end:5 } },
      reviewer, o.bridgeFrames.get(reviewer));
    assert.match(o.helperTitle.textContent,/第 3 至 4 条消息移到第 1 条之前/);
    o.proposal.finish();
    await move;
    assert.equal(o.resident.token,reviewer);
    assert.equal(o.resident.variables.message[2].note,'MOVE_911');
    assert.equal(o.resident.variables.message[4],undefined);
    assert.equal(o.state.story.floors[0].input,'u2');
    let release;
    gate = new Promise(resolve => { release = resolve; });
    o.startAssistant(true);
    await tick();
    assert(!frame(b).includes('CURRENT_347'));
    o.syncAssistant();
    release();
    await tick();
    assert(!frame(b).includes('ONLY_A_629'));
    assert.equal(o.resident,null);
  `);
});

it('keeps persona receipts out of story state and checks the live resident on EJS and reload', async () => {
  await runReaderProbe(`
    await rpc['helper.save']({ name:'test', content:'//test', enabled:true });
    const a = await rpc['story.configure']({
      ...await rpc.create({json:JSON.stringify({name:'A',first_mes:'hi'})}),
      richDisplayEnabled:true, richBridgeEnabled:true, helperAccess:{directWrite:true}
    });
    let receipt, legacy = false, malformed;
    const o = mount({...el(),ownerDocument:doc},{backend:{async invoke(k,p){
      if (malformed && k === 'helper.library') return malformed;
      const answer = await rpc[k](p);
      if (k === 'helper.library') {
        receipt = answer;
        if (legacy) return {stored:true,id:answer.id};
      }
      return answer;
    }}});
    Object.assign(o.state,{story:a,view:'reader',loading:false});
    o.syncAssistant();
    await tick();
    const ejs = (slot = o.resident) => o.helperDo('ejs',{template:'<%= 2 + 3 %>'},slot.token,slot);
    await assert.rejects(ejs(),/允许读取/);
    o.startAssistant(true);
    await tick();
    const old = o.resident;
    assert.equal(o.bridgeFrames.get(old.token),old);
    assert.equal((await ejs()).text,'5');
    o.sandboxFrame('plate','<div>widget</div>',true,'test','b',{story:a,place:'open'});
    const floor = [...o.bridgeFrames.values()].find(x=>!x.resident);
    await assert.rejects(ejs(floor),/允许读取/);
    await assert.rejects(callFrame(o,'reload',{},floor),/常驻/);
    await callFrame(o,'reload',{});
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.notEqual(old.token,o.resident.token);
    await assert.rejects(ejs(old),/失效/);
    await assert.rejects(o.helperDo('reload',{},old.token,old),/失效/);
    assert.equal((await ejs()).text,'5');
    const granted = o.resident;
    o.startAssistant(false);
    await tick();
    await assert.rejects(ejs(granted),/失效/);
    await assert.rejects(ejs(),/允许读取/);
    const persona = async fields => {
      await callFrame(o,'library',{op:'persona',...fields});
      await tick();
      assert.equal(o.state.story.id,a.id);
      assert.equal(o.state.story.cardId,a.cardId);
      assert.equal(o.state.story.opening,a.opening);
      assert.deepEqual(o.state.story.floors,a.floors);
      assert.deepEqual(o.state.story,await rpc.sync({id:a.id}));
    };
    await persona({name:'Guest'});
    const personaId = receipt.id;
    assert(personaId && personaId !== a.id);
    o.state.story = await rpc['story.configure']({id:a.id,revision:o.state.story.revision,personaId});
    o.syncAssistant();
    await tick();
    await persona({personaId,name:'Renamed'});
    assert.equal(o.state.story.player,'Renamed');
    legacy = true;
    await persona({personaId,description:'updated'});
    legacy = false;
    await persona({personaId,remove:true});
    assert.equal(o.state.story.personaId,null);
    await persona({name:'Next'});
    const before = o.state.story;
    for (const view of [{id:a.id},{...a,id:'wrong'}]) {
      malformed = {stored:true,view};
      await assert.rejects(callFrame(o,'library',{op:'persona',name:'bad'}),/视图无效/);
      assert.equal(o.state.story,before);
    }
  `);
});

it('routes packaged generation results to the initiating mount and frame only', async () => {
  await runReaderProbe(`
    await rpc['helper.save']({name:'test',content:'//test',enabled:true});
    const a = await rpc.create({json:JSON.stringify({name:'A',first_mes:'hi'})});
    const studio = new Studio(dataDir,async()=>{throw Error('unexpected runner')},dataDir,
      async()=>({content:[],structuredContent:{status:200,body:{choices:[{message:{content:'synthetic result'}}]}}}));
    studio.saveExternalApi({settings:{enabled:true,url:'https://example.com/v1/chat/completions',model:'mock'},apiKey:'fake'});
    studio.configure({...studio.get(a),richDisplayEnabled:true,richBridgeEnabled:true,
      backgroundExecutor:'external_api',helperAccess:{generate:true}});
    const view = () => studio.view(studio.get(a));
    const received = [], claims = [];
    let delayDispatch, delayClaim;
    const listen = (panel,label) => panel.resident.frame.contentWindow = {postMessage(m){
      if (m.type==='ts:gen-result') received.push([label,m.payload]);
    }};
    const open = async label => {
      const panel = mount({...el(),ownerDocument:doc},{backend:{async invoke(k,p){
        switch(k){
          case 'get': return view();
          case 'helper.chunk': return studio.helperChunk(p);
          case 'helper.generate': {
            const result = studio.view(await studio.helperGenerate(p));
            assert(!JSON.stringify(result).includes(p.claim));
            if (delayDispatch) await delayDispatch;
            return result;
          }
          case 'bg.sync': return studio.syncBackground(p);
          case 'bg.stop': return studio.view(await studio.stopBackground(p));
          case 'helper.generateResult':
            claims.push(label);
            if (delayClaim) await delayClaim;
            return studio.helperGenerateResult(p);
          default: throw Error(k);
        }
      }}});
      Object.assign(panel.state,{story:view(),view:'reader',loading:false});
      panel.syncAssistant();
      await tick();
      listen(panel,label);
      return panel;
    };
    const first = await open('requester'), second = await open('observer');
    const generate = () => callFrame(first,'generate',{request:'req',messages:[{role:'user',content:'hi'}]});
    const {key} = await generate();
    second.applyView(view(),0);
    assert.equal(await callFrame(second,'stopGenerate',{}),false);
    await tick();
    await second.readBackground();
    assert.deepEqual(claims,[]);
    for (const claim of [undefined,'0'.repeat(32)]) assert.throws(()=>studio.helperGenerateResult({id:a.id,key,claim}));
    await first.readBackground();
    await tick();
    assert.deepEqual(claims,['requester']);
    assert.deepEqual(received,[['requester',{request:'req',text:'synthetic result',error:undefined}]]);
    await generate();
    assert(await callFrame(first,'stopGenerate',{request:'req'}));
    await tick();
    assert.match(received[1][1].error,/停止/);
    assert.equal(first.helperGens.size,0);
    let release;
    delayDispatch = new Promise(resolve=>{release=resolve});
    const pending = generate();
    await tick();
    second.applyView(view(),1);
    await second.readBackground();
    await first.refresh();
    release();
    await pending;
    assert(!first.state.story.backgroundJob);
    await tick();
    assert.equal(received[2][1].text,'synthetic result');
    await generate();
    first.startAssistant(false);
    await tick();
    listen(first,'replacement');
    await first.readBackground();
    await tick();
    assert.equal(first.helperGens.size,0);
    assert.equal(received.length,3);
    assert.deepEqual(claims,['requester','requester']);
    delayClaim = new Promise(resolve=>{release=resolve});
    await generate();
    await tick();
    await first.readBackground();
    first.startAssistant(false);
    await tick();
    listen(first,'replacement2');
    release();
    await tick();
    assert.equal(received.length,3);
    assert.equal(first.helperGens.size,0);
    const plate = first.sandboxFrame('plate','<div>widget</div>',true,'test','b',{story:first.state.story,place:'open'});
    const floor = [...first.bridgeFrames.values()].find(slot=>!slot.resident);
    plate.contentWindow = {postMessage(m){if(m.type==='ts:gen-result') received.push(['floor',m.payload])}};
    first.prime();
    await callFrame(first,'generate',{request:'req',messages:[{role:'user',content:'hi'}]},floor);
    assert.equal(first.renderBody(),false);
    assert(control.disabled);
    assert.equal(await callFrame(first,'stopGenerate',{}),false);
    await tick();
    await first.readBackground();
    await tick();
    assert.equal(first.renderBody(),false);
    assert(!control.disabled);
    assert.deepEqual(received[3],['floor',{request:'req',text:'synthetic result',error:undefined}]);
  `);
});

it('commits only the displayed variable replacement through the packaged reader and reloads it', async () => {
  await runReaderProbe(`
    const writes = [];
    const o = mount({ ...el(), ownerDocument:doc }, {backend:{ async invoke(k,p) {
      if (k === 'helper.store') writes.push(p);
      return rpc[k](p);
    }}});
    await rpc['helper.save']({name:'test',content:'//test',enabled:true});
    const {preset} = await rpc['preset.import']({json:JSON.stringify({name:'P',main_prompt:'hello'})});
    const story = await rpc['story.configure']({
      ...await rpc.create({json:JSON.stringify({name:'A',first_mes:'hi'})}),
      presetId:preset.id,richDisplayEnabled:true,richBridgeEnabled:true
    });
    Object.assign(o.state,{ story,view:'reader',loading:false });
    o.syncAssistant();
    await tick();
    const read = () => {
      const db = new Studio(dataDir), current = db.get(story);
      return JSON.parse(Buffer.from(db.helperChunk({...current,key:db.view(current).helperKey,
        expanded:true,offset:0}).data,'base64').toString());
    };
    const p = {scope:'message',messageId:0,value:{note:'first'},revision:story.revision,reviewed:true};
    const denied = callFrame(o,'store',p);
    assert.match(o.helperTitle.textContent,/消息 #0.*删除/);
    assert.match(o.helperReview.kids[1].textContent,/first/);
    assert.equal(writes.length,0);
    o.helperReview.kids[2].click();
    await assert.rejects(denied,/拒绝/);
    assert.deepEqual(read().variables.message,{});
    const accepted = callFrame(o,'store',p);
    o.helperReview.kids[3].click();
    const {revision} = await accepted;
    assert.equal(revision,story.revision+1);
    assert.deepEqual(read().variables.message[0],p.value);
    await assert.rejects(callFrame(o,'store',p),/更新/);
    await assert.rejects(callFrame(o,'store',{...p,revision,value:{stat_data:{danger:true}}}),/提交状态/);
    const presetWrite = callFrame(o,'store',{scope:'preset',value:{arr:[2]},revision});
    assert.match(o.helperTitle.textContent,/预设「P」/);
    o.helperReview.kids[3].click();
    await presetWrite;
    assert.deepEqual(read().preset.variables,{arr:[2]});
    o.reviewRequest({token:o.resident.token,payload:{kind:'chat',request:7,revision,value:{count:2,bag:[3]}}},
      o.resident.frame,o.state.story);
    await o.helperReview.kids[3].click();
    assert.deepEqual(read().variables.jsonKeys,['bag','count']);
    assert.deepEqual(o.floorVariables(o.state.story).jsonKeys,['bag','count']);
    const {persona} = await rpc['persona.save']({name:'Target',description:''});
    const deletion = callFrame(o,'library',{op:'persona',remove:true,personaId:persona.id,name:'Fake'});
    assert(o.helperTitle.textContent.includes(persona.id));
    assert(!o.helperTitle.textContent.includes('Fake'));
    assert(!o.helperReview.kids[1].textContent.includes('Fake'));
    o.helperReview.kids[2].click();
    await assert.rejects(deletion,/拒绝/);
    const stale = callFrame(o,'store',{...p,revision:o.state.story.revision});
    o.state.story = {...o.state.story,revision:o.state.story.revision+1};
    o.syncAssistant();
    await assert.rejects(stale,/更新/);
    const switched = callFrame(o,'store',{...p,revision:o.state.story.revision});
    const lateClick = o.helperReview.kids[3].click;
    o.state.story = null;
    o.syncAssistant();
    lateClick();
    await assert.rejects(switched,/关闭|更新/);
    assert.equal(writes.length,3);
  `);
});

it('keeps the reader baseline through review and rejects forged versions after a concurrent append', async () => {
  await runReaderProbe(`
    await rpc['helper.save']({name:'test',content:'//test',enabled:true});
    const {lorebook} = await rpc['lorebook.import']({name:'shared',json:'{}'});
    const create = async (name,directWrite) => rpc['story.configure']({
      ...await rpc.create({json:JSON.stringify({name,first_mes:'hi'})}), lorebookIds:[lorebook.id],
      richDisplayEnabled:true,richBridgeEnabled:true,helperAccess:{directWrite}
    });
    const a = await create('A',false), b = await create('B',true);
    const o = mount({...el(),ownerDocument:doc},{backend:{invoke:(k,p)=>rpc[k](p)}});
    Object.assign(o.state,{story:a,view:'reader',loading:false});
    o.startAssistant(true);
    await tick();
    const replace = baseline => callFrame(o,'worldbook',{op:'replace',name:'shared',entries:[],baseline,reviewed:true});
    const pending = replace('forged');
    assert(o.proposal);
    const other = await rpc['helper.worldbook']({id:b.id,revision:b.revision,op:'append',name:'shared',entries:[{content:'new'}]});
    assert.deepEqual(Object.keys(other).sort(),['stored','uids']);
    o.proposal.finish();
    await assert.rejects(pending,/重读/);
    const read = () => JSON.parse(Buffer.from(new Studio(dataDir).helperChunk({...a,key:a.helperKey,offset:0,expanded:true}).data,'base64'));
    const fresh = read();
    const forged = replace(fresh.versions['book:shared']);
    o.proposal.finish();
    await assert.rejects(forged,/重读/);
    assert.equal(read().books[0].entries[0].content,'new');
    o.startAssistant(true);
    await tick();
    for (const content of ['one','two']) {
      const edit = callFrame(o,'worldbook',{op:'replace',name:'shared',entries:[{uid:'1',content}]});
      o.proposal.finish();
      await edit;
      assert.equal(read().books[0].entries[0].content,content);
    }
  `);
});

it('queues both review paths and never carries direct variable receipts over a rotation or reload', async () => {
  await runReaderProbe(`
    await rpc['helper.save']({name:'test',content:'//test',enabled:true});
    const story = await rpc['story.configure']({
      ...await rpc.create({json:JSON.stringify({name:'A',first_mes:'hi'})}),
      richDisplayEnabled:true,richBridgeEnabled:true,helperAccess:{directWrite:true}
    });
    const o = mount({...el(),ownerDocument:doc},{backend:{invoke:(k,p)=>rpc[k](p)}});
    Object.assign(o.state,{story,view:'reader',loading:false});
    o.syncAssistant();
    await tick();
    await callFrame(o,'messages',{change:{op:'create',messages:['u','a','u','a'].map((message,i) =>
      ({message,role:i%2?'assistant':'user'}))}});
    const old = o.resident, revision = o.state.story.revision;
    const save = n => o.helperDo('store',{scope:'message',messageId:4,value:{n}},old.token,old,revision);
    await Promise.all([save(1),save(2)]);
    assert.equal(o.resident.variables.message[4].n,2);
    const move = callFrame(o,'messages',{change:{op:'rotate',begin:1,middle:3,end:5}});
    await tick();
    await move;
    await assert.rejects(save(3),/更新/);
    assert.deepEqual(o.resident.variables.message,{2:{n:2}});
    o.state.story = await rpc['story.configure']({id:story.id,revision:o.state.story.revision,helperAccess:{directWrite:false}});
    o.syncAssistant();
    await tick();
    await assert.rejects(save(4),/失效/);
    const store = () => callFrame(o,'store',{scope:'message',messageId:4,value:{n:5},revision:o.state.story.revision});
    const first = store();
    o.reviewRequest({token:o.resident.token,payload:{kind:'chat',request:7,revision:o.state.story.revision,value:{n:1}}},
      o.resident.frame,o.state.story);
    const third = store();
    assert.match(o.helperTitle.textContent,/消息 #4/);
    o.proposal.finish('拒绝');
    await assert.rejects(first,/拒绝/);
    assert.match(o.helperTitle.textContent,/聊天变量/);
    o.proposal.finish('修改已过期。');
    await tick();
    assert.match(o.helperTitle.textContent,/消息 #4/);
    const stale = store();
    o.proposal.finish();
    await third;
    await assert.rejects(stale,/更新/);
    assert.equal(o.proposal,null);
    const closing = [store(),store()].map(p=>assert.rejects(p,/关闭/));
    o.startAssistant(false);
    await Promise.all(closing);
    await tick();
    const retry = store();
    o.proposal.finish();
    await retry;
  `);
});

it('keeps hand-set plate and assistant sizes, tells the shell, and resets to automatic', async () => {
  await runReaderProbe(`
    const store = new Map();
    doc.defaultView.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
    const key = (k, shift = false) => ({ key: k, shiftKey: shift, preventDefault(){}, stopPropagation(){} });
    const o = mount({...el(),ownerDocument:doc},{backend:{invoke:(k,p)=>rpc[k](p)}});
    const posted = [];
    const frame = { ...el(), style: {}, contentWindow: { postMessage(m){ posted.push(m); } } };
    const stage = o.plateStage(frame, 'tok', 'plate-key', 'card:widget:状态栏', null, '状态栏');
    const [, grip, corner] = stage.kids;
    assert.equal(frame['data-fit'], undefined);
    grip.keydown(key('ArrowDown'));
    assert.equal(frame['data-fit'], 'fixed');
    assert.equal(frame.style.height, '216px');
    assert.deepEqual(posted, [{ type: 'ts-sandbox-fit', token: 'tok', fixed: true }]);
    assert.deepEqual(JSON.parse(store.get('tavern-studio:plates')), [['card:widget:状态栏', { height: 216, width: null }]]);
    corner.keydown(key('ArrowLeft', true));
    assert.deepEqual(o.plateSizesNow().get('card:widget:状态栏'), { height: 200, width: 436 });
    assert.equal(posted.length, 1);
    // A second reader built from the same browser storage starts the plate fixed at that size.
    const again = mount({...el(),ownerDocument:doc},{backend:{invoke:(k,p)=>rpc[k](p)}});
    const size = again.plateSizesNow().get('card:widget:状态栏');
    const frame2 = { ...el(), style: {}, contentWindow: { postMessage(m){ posted.push(m); } } };
    again.plateStage(frame2, 'tok2', 'plate-key', 'card:widget:状态栏', size, '状态栏');
    assert.equal(frame2['data-fit'], 'fixed');
    assert.equal(frame2.style.height, '200px');
    assert.equal(posted.length, 1);
    grip.keydown(key('Escape'));
    assert.equal(frame['data-fit'], undefined);
    assert.equal(frame.style.height, '120px');
    assert.deepEqual(posted.at(-1), { type: 'ts-sandbox-fit', token: 'tok', fixed: false });
    assert.deepEqual(JSON.parse(store.get('tavern-studio:plates')), []);
    o.helperGrip.keydown(key('ArrowDown', true));
    assert.deepEqual(JSON.parse(store.get('tavern-studio:helper')), { height: 264 });
    o.helperGrip.keydown(key('Escape'));
    assert.equal(store.has('tavern-studio:helper'), false);
    // Floating or covering the reader needs a loaded assistant.
    o.setHelperMode('float');
    assert.equal(o.helperMode, 'dock');
    o.setHelperMode('full');
    assert.equal(o.helperMode, 'dock');
    // The floating window opens at the right edge under the header, and stays inside the reader.
    assert.deepEqual(o.floatBox(), { x: 628, y: 8, w: 560, h: 560 });
    o.setHelperFloat({ x: -50, y: 900, w: 100, h: 5000 });
    assert.deepEqual(JSON.parse(store.get('tavern-studio:helper-float')), { x: 0, y: 764, w: 240, h: 800 });
    o.helperCorner.keydown(key('ArrowRight', true));
    assert.deepEqual(JSON.parse(store.get('tavern-studio:helper-float')), { x: 0, y: 764, w: 304, h: 800 });
    const third = mount({...el(),ownerDocument:doc},{backend:{invoke:(k,p)=>rpc[k](p)}});
    assert.deepEqual(third.floatBox(), { x: 0, y: 764, w: 304, h: 800 });
    o.helperCorner.dblclick();
    assert.equal(store.has('tavern-studio:helper-float'), false);
    // Out of the panel the window stays under the header, where 收回助手 waits, and Escape brings it home.
    o.header.offsetHeight = 60;
    assert.deepEqual(o.floatBox(), { x: 628, y: 68, w: 560, h: 560 });
    o.setHelperFloat({ x: 0, y: -100, w: 300, h: 900 });
    assert.deepEqual(JSON.parse(store.get('tavern-studio:helper-float')), { x: 0, y: 60, w: 300, h: 740 });
    o.resident = { frame: el() };
    o.helperPanel.hidden = false;
    assert.equal(o.helperHome.hidden, true);
    o.setHelperMode('full');
    assert.equal(o.helperMode, 'full');
    assert.equal(o.helperHome.hidden, false);
    o.root.keydown({ key: 'Escape', stopPropagation(){} });
    assert.equal(o.helperMode, 'dock');
    assert.equal(o.helperHome.hidden, true);
    o.setHelperMode('float');
    o.helperHome.click();
    assert.equal(o.helperMode, 'dock');
  `);
});
