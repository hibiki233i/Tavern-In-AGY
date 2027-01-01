// Deliberately outside Vitest discovery. Run with npm run test:host:browser.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const dir = mkdtempSync(join(tmpdir(), 'reader-browser-'));
const dist = new URL('../dist/host-extension/', import.meta.url);
let rpc, dataDir;
const calls = [];
let origin, browser;
const html = `<!doctype html><meta charset=utf-8><link rel=stylesheet href="/reader.css">
<style>body{margin:0}main{height:100vh}</style><main></main><script type=module>
const api = {backend:{async invoke(method, params){
  // Host validates before transport. JSON.stringify alone silently drops undefined properties.
  if (params !== undefined) JSON.stringify(params, (key, value) => {
    if (value === undefined) {
      const message = 'Undefined RPC parameter: ' + method + '.' + key;
      console.error(message);
      throw Error(message);
    }
    return value;
  });
  const response = await fetch('/rpc',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({method,params})});
  const {error,value} = await response.json();
  if(error) throw Error(error);
  return value;
}}};
const root = document.querySelector('main');
if(location.search === '?sidebar'){
  api.rightSidebar = {registerTab(tab){return tab.render(root)}};
  api.track = () => {};
  (await import('/web.mjs')).activate(api);
} else (await import('/page.mjs')).mount(root,api);
</script>`;

// Simulate only the job lifecycle. Never dispatch to a CLI, provider or model.
const jobs = new Map();
async function jobReply(method, params) {
  const {id,request,key} = params;
  const story = await rpc.get({id});
  if (method === 'helper.generate') jobs.set(id,{kind:'helper_gen',key:'fake-job',helperRequest:request});
  if (method === 'bg.stop' && key === jobs.get(id)?.key) jobs.delete(id);
  return {...story,backgroundJob:jobs.get(id) ?? null};
}
const allowed = new Set(['image.open','export.chunk','export.abort','floor.selectCandidate','floors.page','card.favorite','card.page','card.replacePreview','card.replace','defaults.save','upload.begin','upload.chunk','upload.abort','story.importChat','story.branch','library','get','story.configure','floor.edit','floors.setHidden','preview','previewDetail','helper.chunk','helper.store','helper.worldbook','helper.messages','helper.library','persona.bind']);
// A case that sets this runs planning and writing for real, with the external API pointed at this server.
let live;
// A case that sets this answers like a backend from before floors could be hidden.
let beforeHiding = false;
// A case that sets this answers like a backend from before the preview explained itself.
let beforeBreakdown = false;
// A case that sets this answers like a backend from before it checked which model a writer ran on.
let beforeModelCheck = false;
// A case that sets this answers like a backend from before card personas and full copies.
let beforePersonaCopy = false;
const liveMethods = new Set(['start','sync','qrf.planStart','bg.sync','bg.stop','bg.discard','goals.save','goals.clear']);
const server = createServer(async (req, res) => {
  if (req.headers.host === new URL(origin).host) {
    if (req.url.startsWith('/v1/') && req.method === 'POST' && live) {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const {messages} = JSON.parse(body);
      const kind = /跨轮目标模式|Plot Planner/.test(messages[0].content) ? 'plan' : 'write';
      live.requests.push({kind, text: messages.map(m => m.content).join('\n')});
      const reply = live.reply(kind, live.requests.filter(r => r.kind === kind).length);
      if (reply === null) return; // never answers
      res.writeHead(reply.status ?? 200, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({choices:[{message:{content:reply.text ?? ''}}]}));
    }
    if (req.url === '/' || req.url === '/?sidebar') return res.end(html);
    if (['/page.mjs','/web.mjs','/reader.css'].includes(req.url)) {
      res.setHeader('Content-Type', req.url.endsWith('css') ? 'text/css' : 'text/javascript');
      return res.end(readFileSync(new URL(req.url.slice(1), dist)));
    }
    if (req.url === '/rpc' && req.method === 'POST' && req.headers.origin === origin &&
        req.headers['content-type'] === 'application/json') {
      try {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        const {method,params} = JSON.parse(body);
        calls.push({method,params});
        if (method === 'available') return res.end('{"value":[]}');
        if (method === 'catalog') return res.end('{"value":{"harnesses":[]}}');
        if (!live && ['helper.generate','bg.stop','bg.sync'].includes(method))
          return res.end(JSON.stringify({value:await jobReply(method,params)}));
        if (!allowed.has(method) && !(live && liveMethods.has(method))) throw Error('Blocked RPC ' + method);
        let value = await rpc[method](params);
        // An older backend sends no plotGoals at all.
        if (live?.oldBackend) value = JSON.parse(JSON.stringify(value, (key, item) => key === 'plotGoals' ? undefined : item));
        if (beforeHiding) value = JSON.parse(JSON.stringify(value, (key, item) => key === 'hiddenFloorCount' ? undefined : item));
        if (beforeBreakdown && method === 'previewDetail') delete value.breakdown;
        if (beforeModelCheck) value = JSON.parse(JSON.stringify(value,
          (key, item) => key === 'modelCheck' || key === 'skipWriterNotice' ? undefined : item));
        if (beforePersonaCopy) value = JSON.parse(JSON.stringify(value,
          (key, item) => key === 'cardPersonas' || key === 'storyCopy' ? undefined : item));
        return res.end(JSON.stringify({value}));
      } catch (error) { return res.end(JSON.stringify({error:error.message})); }
    }
  }
  res.writeHead(403).end();
});

async function restartBackend() {
  const { activate } = await import(new URL('backend.mjs', dist));
  rpc = Object.create(null);
  await activate({dataDir, handle(name,fn){rpc[name]=fn}});
}

// Node runs these tests serially. Only readers within one case share storage.
beforeEach(async () => {
  dataDir = process.env.CODEXHOST_DATA_DIR = mkdtempSync(join(dir,'story-'));
  jobs.clear();
  calls.length = 0;
  live = undefined;
  beforeHiding = false;
  beforeBreakdown = false;
  beforeModelCheck = false;
  beforePersonaCopy = false;
  await restartBackend();
});

before(async () => {
  process.env.HOME = dir;
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', chromiumSandbox:true,
    env:{HOME:dir,PATH:process.env.PATH,TMPDIR:dir}});
  console.log(browser.version());
});
after(async () => {
  await browser?.close();
  server.close();
  rmSync(dir,{recursive:true,force:true});
});

const content = `
const chat = {type:'chat'};
const show = value => {
  let out = document.querySelector('output');
  if (!out) out = document.body.appendChild(document.createElement('output'));
  out.textContent = JSON.stringify(value);
};
eventOnButton('人设',async()=>{await createPersona('访客');show('created')});
eventOnButton('规则',async()=>{
  await replaceTavernRegexes([{script_name:'rule',find_regex:'/UNUSED_MARKER/g',replace_string:'b',enabled:true,
    source:{ai_output:true},destination:{display:true}}],{type:'global'});
  show('saved');
});
eventOnButton('资源',()=>show([getPersonaNames().includes('访客'),
  getTavernRegexes({type:'global'}).map(rule=>rule.script_name)]));
eventOnButton('移动',async()=>{await rotateChatMessages(1,3,5);show('moved')});
eventOnButton('消息',()=>show(getChatMessages('1-4').map(m=>m.message)));
eventOnButton('生成',async()=>{
  try {await generateRaw({generation_id:'demo',ordered_prompts:[{role:'user',content:'hi'}]})}
  catch(error){show(String(error))}
});
eventOnButton('停止',()=>stopGenerationById('demo'));
eventOnButton('初始化',()=>replaceVariables({enabled:false,level:0,items:[null]}, {type:'global'}));
eventOnButton('读全局',()=>show(getVariables({type:'global'})));
eventOnButton('草稿',()=>replaceVariables({ticket:[7,true]},chat));
eventOnButton('读取',()=>show(getVariables(chat)));
eventOnButton('替换',async()=>{
  try { await replaceWorldbook('shared',[]); show('written'); }
  catch(error){show(String(error))}
});
eventOnButton('追加',async()=>{
  await createWorldbookEntries('shared',[{content:'new'}]); show('added');
});
eventOnButton('并发',()=>Promise.allSettled(['left','right'].map(content =>
  createWorldbookEntries(content,[{content}]))).then(results=>show(results.map(r=>r.status))));
eventOnButton('查书',async()=>show((await getWorldbook('shared')).map(e=>e.content)));
`;
async function card(name, lorebookIds = []) {
  const script = {id:'contract',name:'测试',enabled:true,content,button:{enabled:true,
    buttons:['草稿','读取','替换','追加','并发','查书','人设','规则','资源','移动','消息','生成','停止','初始化','读全局'].map(name=>({name,visible:true}))}};
  const data = {name,first_mes:'hi',extensions:{tavern_helper:{scripts:[script]}}};
  return rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),lorebookIds,
    richDisplayEnabled:true,richBridgeEnabled:true});
}

async function reader(t, story, sidebar=false, intercept) {
  const page = await browser.newPage({viewport:{width:sidebar?410:1100,height:900}});
  const errors = [];
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(8000);
  page.on('console', msg=>{if(msg.text().startsWith('Undefined RPC parameter:')) errors.push(msg.text())});
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  if(intercept) await page.route('https://assets.example/**',intercept);
  await page.addInitScript(id=>{if(window===top&&!localStorage.getItem('tavern-studio:last-story'))localStorage.setItem('tavern-studio:last-story',id)},story.id);
  await page.goto(origin+(sidebar?'/?sidebar':'/'));
  const panel = page.locator('.ts-helper-panel');
  const outer = panel.frameLocator('iframe');
  const inner = outer.frameLocator('iframe');
  const click = name=>inner.getByRole('button',{name,exact:true}).click();
  const review = name=>panel.getByRole('button',{name,exact:true}).click();
  async function open(expand=false){
    await panel.locator('summary').filter({hasText:'已载入'}).click();
    if(expand) {
      await review('允许读取当前资源并重载');
      await panel.locator('summary').filter({hasText:'已授权'}).waitFor();
    }
    assert.equal(await panel.locator('iframe').getAttribute('sandbox'),'allow-scripts');
    assert.equal(await outer.locator('iframe').getAttribute('sandbox'),'allow-scripts');
    await inner.getByText('草稿',{exact:true}).waitFor();
  }
  const result = text=>inner.locator('output').filter({hasText:text}).waitFor({state:'attached'});
  return {page,panel,click,review,open,result};
}

test('MVU-style global initialization survives Host parameter validation and restart',async t=>{
  const r = await reader(t,await card('全局变量'));
  await r.open();
  const stored = r.page.waitForResponse(res=>res.url()===origin+'/rpc' &&
    res.request().postDataJSON().method==='helper.store');
  await r.click('初始化');
  assert.equal((await (await stored).json()).value.stored,true);
  const {params} = calls.find(c=>c.method==='helper.store');
  assert.equal(params.scope,'global');
  assert.ok(params.baseline);
  assert.ok(!('scopeId' in params) && !('messageId' in params));
  await restartBackend();
  await r.page.reload();
  await r.open();
  await r.click('读全局');
  await r.result('{"enabled":false,"level":0,"items":[null]}');
});

test('reject and confirm typed chat variables across reloads',async t=>{
  const r = await reader(t,await card('甲'));
  for(const accept of [false,true]){
    await r.open();
    await r.click('草稿');
    await r.click('提交聊天变量');
    await r.panel.getByText(/ticket/).waitFor();
    await r.review(accept?'确认写入':'拒绝修改');
    await r.panel.getByText('确认写入').waitFor({state:'detached'});
    await restartBackend();
    await r.page.reload();
    await r.open();
    await r.click('读取');
    await r.result(accept?'{"ticket":[7,true]}':'{}');
    if(!accept) await r.page.reload();
  }
});

async function book(name) {
  return (await rpc['lorebook.import']({name,json:'{}'})).lorebook.id;
}

test('two independent button requests queue for separate decisions',async t=>{
  const r = await reader(t,await card('乙',[await book('left'),await book('right')]));
  await r.open(true);
  const start = calls.length;
  await r.click('并发');
  await r.panel.locator('pre').filter({hasText:'left'}).waitFor();
  await r.review('拒绝修改');
  await r.panel.locator('pre').filter({hasText:'right'}).waitFor();
  await r.review('确认写入');
  await r.result('["rejected","fulfilled"]');
  assert.deepEqual(calls.slice(start).filter(c=>c.method==='helper.worldbook').map(c=>c.params.name),['right']);
});

test('a sidebar append invalidates the main reader’s pending replacement',async t=>{
  const shared = await book('shared');
  const a = await reader(t,await card('丙',[shared]));
  const b = await reader(t,await card('丁',[shared]),true);
  await a.open(true);
  await b.open(true);
  await a.click('替换');
  await a.panel.getByText('确认写入').waitFor();
  await b.click('追加');
  await b.review('确认写入');
  await b.result('added');
  await a.review('确认写入');
  await a.result('重读');
  await a.page.reload();
  await a.open(true);
  await a.click('查书');
  await a.result('["new"]');
});

test('switching to a fresh run or another card discards pending reviews',async t=>{
  const a = await card('戊');
  const branch = (await rpc['story.branch']({id:a.id,revision:a.revision})).story;
  const b = await card('己');
  const r = await reader(t,a);
  await r.open();
  const start = calls.length;
  for (const target of [branch,b,a]) {
    await r.click('草稿');
    await r.click('提交聊天变量');
    await r.panel.getByText('确认写入').waitFor();
    const old = await r.panel.locator('iframe').elementHandle();
    await r.page.locator('.ts-switch').selectOption(target.id);
    await r.page.waitForFunction(frame=>!frame.isConnected,old);
    await r.open();
    assert.equal(await r.panel.getByText('确认写入').count(),0);
    await r.click('读取');
    await r.result('{}');
  }
  assert(!calls.slice(start).some(c=>c.method==='helper.store'));
});

test('approved persona and global regex are readable after a fresh grant',async t=>{
  const r = await reader(t,await card('庚'));
  await r.open(true);
  for (const [action,receipt] of [['人设','created'],['规则','saved']]) {
    await r.click(action);
    await r.review('确认写入');
    await r.result(receipt);
  }
  await r.page.reload();
  await r.open(true);
  await r.click('资源');
  await r.result('[true,["rule"]]');
});

test('approved rotation persists the half-open message range',async t=>{
  const story = await card('辛');
  await rpc['helper.messages']({id:story.id,revision:story.revision,reviewed:true,
    change:{op:'create',messages:['u1','a1','u2','a2'].map((message,i)=>({message,role:i%2?'assistant':'user'}))}});
  const r = await reader(t,story);
  await r.open();
  await r.click('移动');
  await r.review('确认写入');
  await r.result('moved');
  await r.page.reload();
  await r.open();
  await r.click('消息');
  await r.result('["u2","a2","u1","a1"]');
});

test('generation requires permission and the initiating script can cancel a simulated job',async t=>{
  const story = await card('壬');
  const r = await reader(t,story);
  await r.open();
  await r.click('生成');
  await r.result('没有允许');
  assert(!calls.some(c=>c.method==='helper.generate'));
  await rpc['story.configure']({id:story.id,revision:story.revision,helperAccess:{generate:true}});
  await r.page.reload();
  await r.open();
  await r.click('生成');
  await r.page.getByText(/酒馆助手脚本正在请求生成/).first().waitFor();
  await r.click('停止');
  await r.result('生成已停止');
  assert(!jobs.has(story.id));
  assert.deepEqual(calls.filter(c=>c.method==='bg.stop').map(c=>c.params.key),['fake-job']);
});

test('a static portrait needs only image permission, revocation rebuilds both CSPs', async t=>{
  const img = '<img src="https://assets.example/private.png?sig=SECRET">';
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({name:'画',first_mes:img})}),
    richDisplayEnabled:true});
  const requests = [];
  const {page} = await reader(t,story,false,route=>{
    requests.push(route.request().resourceType());
    return route.fulfill({contentType:'image/png',
      body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')});
  });
  const inner = page.frameLocator('.ts-sandbox iframe').frameLocator('iframe');
  const diagnostic = inner.locator('[data-ts-diagnostics]');
  await diagnostic.filter({hasText:'assets.example'}).waitFor();
  assert.doesNotMatch(await diagnostic.textContent(), /SECRET|private.png/);
  assert.deepEqual(requests,[]);
  async function save(value) {
    await page.locator('[data-focus="desk-open"]').click();
    await page.getByRole('tab',{name:'本故事'}).click();
    await page.getByLabel('图片域名',{exact:true}).fill(value);
    await page.getByRole('button',{name:'保存图片域名'}).click();
    await page.getByText(value?'已更新图片域名。':'已清空图片域名。',{exact:true}).first().waitFor();
    await page.locator('[data-focus="desk-close"]').click();
  }
  await save('assets.example');
  await inner.locator('meta[content*="img-src data: https://assets.example"]').waitFor({state:'attached'});
  const width = await inner.locator('img').evaluate(el=>new Promise((resolve,reject)=>{
    const deadline = performance.now()+4000;
    const check = ()=>{
      if(el.naturalWidth) resolve(el.naturalWidth);
      else if(performance.now()>deadline) reject(Error(document.body.innerText || 'portrait did not load'));
      else requestAnimationFrame(check);
    };
    check();
  }));
  assert.equal(width,1);
  assert.deepEqual(requests,['image']);
  assert.equal(await diagnostic.count(),0);
  await save('');
  await diagnostic.filter({hasText:'安全策略拦截'}).waitFor();
  assert.deepEqual(requests,['image']);
});

test('image grants cannot load modules, explicit script grants handle compact imports', async t=>{
  const scripts = [{id:'a',name:'模块测试',enabled:true,content:
    "import 'https://assets.example/start.js?sig=PRIVATE';import{x}from'https://assets.example/mod.js';document.querySelector('output').textContent=x;"}];
  const data = {name:'脚本',first_mes:'hi',extensions:{tavern_helper:{scripts}}};
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true, richBridgeEnabled:true, helperAccess:{openHttps:false,compatibility:true}, imageHosts:['assets.example']});
  const requests = [];
  const r = await reader(t,story,true,route=>{
    requests.push(route.request().resourceType());
    return route.fulfill({contentType:'text/javascript',headers:{'Access-Control-Allow-Origin':'*'},body:'export const x="loaded"'});
  });
  const show = ()=>r.panel.locator('summary').filter({hasText:'已载入'}).click();
  await show();
  await r.result('联网开关未开启');
  const inner = r.panel.frameLocator('iframe').frameLocator('iframe');
  await inner.locator('[data-ts-diagnostics]').filter({hasText:'酒馆助手联网权限'}).waitFor();
  assert.doesNotMatch(await inner.locator('body').innerText(), /PRIVATE|start\.js/);
  assert.deepEqual(requests,[]);
  await rpc['story.configure']({id:story.id,revision:story.revision,helperAccess:{openHttps:false,network:true,networkHosts:['assets.example']}});
  await r.page.reload();
  await show();
  await r.result('loaded');
  assert.deepEqual(requests,['script','script']);
});

test('existing bridged stories load HTTPS modules by default and can restore the old host list', async t => {
  const scripts = [{id:'module',name:'脚本',enabled:true,content:
    "import {value} from 'https://assets.example/other.js';document.querySelector('output').textContent=value;"}];
  const data = {name:'联网',first_mes:'hi',extensions:{tavern_helper:{scripts}}};
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true,richBridgeEnabled:true,helperAccess:{network:true,networkHosts:['old.example']}});
  const r = await reader(t,story,false,route=>route.fulfill({contentType:'text/javascript',
    headers:{'Access-Control-Allow-Origin':'*'},body:'export const value="loaded"'}));
  const show = () => r.panel.locator('summary').filter({hasText:'已载入'}).click();
  await show();
  await r.result('loaded');
  const inner = r.panel.frameLocator('iframe').frameLocator('iframe');
  const policy = await inner.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  assert.match(policy,/script-src 'unsafe-inline' https:;/);
  assert.match(policy,/connect-src https:;/);
  assert.doesNotMatch(policy,/unsafe-eval/);
  const saved = await rpc['story.configure']({...story,helperAccess:{...story.helperAccess,openHttps:false}});
  assert.deepEqual(saved.helperAccess.networkHosts,['old.example']);
  await r.page.reload();
  await show();
  await r.result('不在酒馆助手允许的网址中');
});

test('a failed request to an allowed image host is distinct from CSP denial',async t=>{
  const data = {name:'缺失图片',first_mes:'<div><img src="https://assets.example/missing.png?sig=SECRET"></div>'};
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true,imageHosts:['assets.example']});
  const {page} = await reader(t,story,true,route=>route.fulfill({status:403,body:'denied'}));
  const inner = page.frameLocator('.ts-sandbox iframe').frameLocator('iframe');
  const notice = inner.locator('[data-ts-diagnostics]');
  await notice.filter({hasText:'加载失败'}).waitFor();
  assert.doesNotMatch(await notice.innerText(), /安全策略拦截|SECRET|missing/);
});

test('MVU dependencies are available to an imported ES module before startup and stay in the card frame', async t=>{
  const scripts = [{id:'mvu',name:'MVU',enabled:true,content:"import 'https://assets.example/mvu.js';"}];
  const data = {name:'响应式状态',first_mes:'hi',extensions:{tavern_helper:{scripts}}};
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true,richBridgeEnabled:true,helperAccess:{network:true,networkHosts:['assets.example']}});
  const requests = [];
  const r = await reader(t,story,false,route=>{
    requests.push(route.request().url());
    return route.fulfill({contentType:'text/javascript',headers:{'Access-Control-Allow-Origin':'*'},body:`
      const { createApp, h, ref, nextTick, computed } = Vue;
      const save = _.debounce(SillyTavern.saveChat, 1000);
      save();
      await save.flush();
      const count = ref(z.number().parse(YAML.parseDocument('score: 41').get('score')));
      const label = computed(() => YAML.parse(YAML.stringify({ score: count.value })).score);
      const node = document.createElement('div');
      document.body.append(node);
      createApp({ render: () => h('span', 'score=' + label.value) }).mount(node);
      count.value++;
      await nextTick();
      document.querySelector('output').textContent = Vue.version.split('.')[0] + ':' + node.textContent;
    `});
  });
  await r.panel.locator('summary').filter({hasText:'已载入'}).click();
  const shell = r.panel.frameLocator('iframe');
  const inner = shell.frameLocator('iframe');
  const out = inner.locator('output');
  await out.filter({hasText:/./}).waitFor({state:'attached'});
  assert.equal(await out.textContent(),'3:score=42');
  assert.deepEqual(requests,['https://assets.example/mvu.js']);
  assert.equal(await r.page.evaluate(()=>('Vue' in window || 'YAML' in window)),false);
  assert.equal(await shell.locator('body').evaluate(()=>('Vue' in window || 'YAML' in window)),false);
  assert.doesNotMatch(await inner.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'),/unsafe-eval/);
});

test('the dock can be dragged taller, keeps its height after a reload and returns to auto', async t => {
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  const {page} = await reader(t,story);
  const dock = page.locator('.ts-dock');
  const grip = page.locator('.ts-dock-grip');
  await dock.locator('.ts-measure').waitFor();
  const height = async () => (await dock.boundingBox()).height;
  const auto = await height();
  const g = await grip.boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - 150, {steps:6});
  await page.mouse.up();
  const taller = await height();
  assert.ok(Math.abs(taller - auto - 150) <= 2, `dragged ${auto} → ${taller}`);
  assert.equal(Number(await grip.getAttribute('aria-valuenow')), Math.round(taller));
  await page.reload();
  await dock.locator('.ts-measure').waitFor();
  assert.ok(Math.abs(await height() - taller) <= 1);
  // The manuscript keeps a quarter of the page however far the dock goes.
  await grip.focus();
  await page.keyboard.press('End');
  assert.ok(await height() <= 900 * 0.75 + 1);
  await page.keyboard.press('Escape');
  assert.ok(Math.abs(await height() - auto) <= 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('tavern-studio:dock')), null);
});

test('on a phone without element full screen the reader covers the screen and its fields do not zoom', async t => {
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  const context = await browser.newContext({viewport:{width:390,height:664},isMobile:true,hasTouch:true,deviceScaleFactor:2});
  const page = await context.newPage();
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  await page.addInitScript(id=>{
    localStorage.setItem('tavern-studio:last-story',id);
    // iPhone Safari: no element full screen.
    delete Element.prototype.requestFullscreen;
    delete Element.prototype.webkitRequestFullscreen;
  },story.id);
  await page.goto(origin+'/?sidebar');
  // No director here: the dock offers to bind one, which brings up a text field.
  await page.getByRole('button',{name:'绑定已有导演会话',exact:true}).tap();
  const field = page.locator('.ts-dock .ts-field').first();
  await field.waitFor();
  // The sidebar sits somewhere inside the client's chrome, inside a transformed drawer.
  await page.evaluate(() => { document.querySelector('main').style.cssText = 'height:50%;margin:90px 0 0 30px;transform:translateX(0)'; });
  assert.equal(await field.evaluate(el => getComputedStyle(el).fontSize), '16px');
  await page.getByRole('button',{name:'全屏',exact:true}).tap();
  const box = await page.locator('.ts-root').boundingBox();
  const seen = await page.evaluate(() => [visualViewport.offsetLeft, visualViewport.offsetTop,
    Math.round(visualViewport.width), Math.round(visualViewport.height)]);
  assert.deepEqual([box.x, box.y, Math.round(box.width), Math.round(box.height)], seen);
  assert.equal(await page.getByRole('button',{name:'退出全屏',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'退出全屏',exact:true}).tap();
  const back = await page.locator('.ts-root').boundingBox();
  assert.deepEqual([Math.round(back.x), Math.round(back.y)], [30, 90]);
});

test('Gemini App and the external API can be picked as writers, the API even before a director exists', async t => {
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'shared-model'}});
  const {page} = await reader(t,story);
  const hand = id => page.locator(`.ts-hand[data-hand="${id}"]`);
  await hand('external-api').waitFor();
  // The Host reports no engines here: Gemini reads as not installed, the API as ready with its model.
  assert.equal(await hand('gemini-app').locator('input').isDisabled(), true);
  assert.equal(await hand('gemini-app').locator('.ts-hand-state').textContent(), '未安装');
  assert.equal(await hand('external-api').locator('input').isDisabled(), false);
  assert.match(await hand('external-api').textContent(), /shared-model/);
  // No engine is ready and no director exists, so the writer that needs neither is the one picked.
  assert.equal(await hand('external-api').locator('input').isChecked(), true);
  await hand('external-api').click();
  const send = page.getByRole('button',{name:'交给 外部 API 续写',exact:true});
  await send.waitFor();
  assert.equal(await page.locator('.ts-writer-model').inputValue(), '');
  assert.equal(await page.locator('.ts-writer-model option').textContent(), '外部 API：shared-model');
  await page.locator('.ts-draft').fill('查看船票');
  // The start call is refused here, so no request ever leaves for the model.
  await send.click();
  await page.locator('.ts-notice').filter({hasText:'Blocked RPC start'}).waitFor();
  const {params} = calls.find(c => c.method === 'start');
  assert.deepEqual(Object.keys(params).sort(), ['harness','id','input','revision','writerRole']);
  assert.equal(params.harness, 'external-api');
  // The choice survives a reload.
  await page.reload();
  await page.getByRole('button',{name:'交给 外部 API 续写',exact:true}).waitFor();
  // On a phone-width sidebar all five fit one row under short names, still named in full for a screen reader.
  const side = await reader(t,story,true);
  await side.page.setViewportSize({width:375,height:700});
  const pills = side.page.locator('.ts-hand');
  await pills.last().waitFor();
  const rows = new Set(await pills.evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top))));
  assert.equal(rows.size, 1);
  assert.deepEqual(await pills.locator('.ts-hand-short').allTextContents(), ['Claude','AGY','Codex','Gemini','API']);
  await side.page.getByRole('radio',{name:'外部 API'}).waitFor();
});

test('the preset-summary switch round-trips for this story and for new stories', async t => {
  const {preset} = await rpc['preset.import']({name:'合成预设',json:JSON.stringify({main_prompt:'用 <summary></summary> 写小结。'})});
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})}),
    presetId:preset.id, memoryEnabled:true});
  const {page} = await reader(t,story);
  const saved = () => page.waitForResponse(res=>res.url()===origin+'/rpc' &&
    ['story.configure','defaults.save'].includes(res.request().postDataJSON().method));
  const desk = async () => {
    await page.locator('[data-focus="desk-open"]').click();
    await page.getByRole('tab',{name:'本故事'}).click();
  };
  await desk();
  const own = page.locator('[data-focus="preset-summary"]');
  assert.equal(await own.isChecked(), false);
  let done = saved();
  await own.check();
  await done;
  assert.deepEqual(calls.filter(c=>c.method==='story.configure').at(-1).params.presetSummary, true);
  await restartBackend();
  await page.reload();
  await desk();
  assert.equal(await own.isChecked(), true);
  await page.getByRole('tab',{name:'通用设定'}).click();
  const fresh = page.locator('[data-focus="new-presetSummary"]');
  assert.equal(await fresh.isChecked(), false);
  done = saved();
  await fresh.check();
  await done;
  assert.equal((await rpc.library()).defaults.story.presetSummary, true);
  assert.equal((await rpc.create({json:JSON.stringify({data:{name:'新舟',first_mes:'hi'}})})).presetSummary, true);
});

test('an imported chat reports its chapter summaries and the reuse switch round-trips', async t => {
  const leaf = n => ({id:'l'+n, text:`第${n}次见闻，记下了这一程的经过。`, swipe:0});
  const jsonl = [{chat_metadata:{baibai_book:{summaries:[{id:'p1',level:1,childIds:['l1','l2'],text:'众人渡河。'}]}}},
    {mes:'hi'}, ...Array.from({length:10},(_,i)=>[{is_user:true,mes:'行'+i},
      {mes:'文'+i, extra:{bbs_leaf:leaf(i+1), tavern_memory_summary:leaf(i+1).text}}]).flat()]
    .map(row=>JSON.stringify(row)).join('\n');
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  const {page} = await reader(t,story);
  const desk = async tab => {
    await page.locator('[data-focus="desk-open"]').click();
    await page.getByRole('tab',{name:tab}).click();
  };
  const saved = () => page.waitForResponse(res=>res.url()===origin+'/rpc' &&
    ['story.configure','defaults.save'].includes(res.request().postDataJSON().method));
  await desk('本故事');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-focus="chat-import"]').click();
  await (await chooser).setFiles({name:'旧聊天.jsonl', mimeType:'application/jsonl', buffer:Buffer.from(jsonl)});
  await page.locator('.ts-notice').filter({hasText:'带有 1 段章节总结，当前可用 1 段，可在「本故事」里开启'}).waitFor();
  const own = page.locator('[data-focus="layered-summary"]');
  assert.equal(await own.isChecked(), false);
  await page.getByText('本周目记录了 1 段，当前可用 1 段。').waitFor();
  let done = saved();
  await own.check();
  await done;
  await page.locator('.ts-notice').filter({hasText:'当前可用 1 段章节总结'}).waitFor();
  assert.equal(calls.filter(c=>c.method==='story.configure').at(-1).params.layeredSummary, true);
  await restartBackend();
  await page.reload();
  await desk('本故事');
  assert.equal(await own.isChecked(), true);
  await page.getByRole('tab',{name:'通用设定'}).click();
  const fresh = page.locator('[data-focus="new-layeredSummary"]');
  assert.equal(await fresh.isChecked(), false);
  done = saved();
  await fresh.check();
  await done;
  assert.equal((await rpc.library()).defaults.story.layeredSummary, true);
  // A chat whose summaries fail the check says so instead of silently using none.
  await page.getByRole('tab',{name:'本故事'}).click();
  const again = page.waitForEvent('filechooser');
  await page.locator('[data-focus="chat-import"]').click();
  const commented = jsonl + '\n' + JSON.stringify({mes:'旁注',is_system:true});
  await (await again).setFiles({name:'旁注.jsonl', mimeType:'application/jsonl', buffer:Buffer.from(commented)});
  await page.locator('.ts-notice').filter({hasText:'聊天里带有章节总结，但没有通过核对，这次没有采用'}).waitFor();
});

test('preset scripts can mount dependencies in the local Tavern document and import ST modules',async t=>{
  const scripts=[{id:'mount',name:'挂载',enabled:true,content:`
    $(()=>{
      let root=window.frameElement.parentElement;
      while(root && root.tagName!=='BODY') root=root.parentElement;
      const script=document.createElement('script');
      script.src='https://assets.example/bootstrap.js';
      root.appendChild(script);
    });`}];
  const data={name:'测试卡',first_mes:'hello'};
  const {preset}=await rpc['preset.import']({name:'合成预设',json:JSON.stringify({
    prompts:[{identifier:'main',content:'test'}],extensions:{tavern_helper:{scripts}}
  })});
  const story=await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),presetId:preset.id,
    richDisplayEnabled:true,richBridgeEnabled:true,helperAccess:{compatibility:true}});
  const r=await reader(t,story,false,route=>route.fulfill({contentType:'text/javascript',body:`
    const ctx=SillyTavern.getContext();
    const el=document.createElement('div');
    el.id='test-vue';
    document.body.append(el);
    Vue.createApp({template:'<span>{{ 21 * 2 }}</span>'}).mount(el);
    ctx.callGenericPopup('测试菜单',ctx.POPUP_TYPE.DISPLAY);
    const mod=document.createElement("script");
    mod.type="module";
    mod.textContent='import {promptManager} from "./scripts/openai.js"; import {getContext} from "./script.js";'
      +'document.querySelector("#completion_prompt_manager").textContent=promptManager.preparePrompt({content:"mounted"}).content+":"+getContext().chatCompletionSettings.prompts[0].content;';
    document.body.appendChild(mod);
  `}));
  await r.panel.locator('summary').filter({hasText:'已载入'}).click();
  const inner=r.panel.frameLocator('iframe').frameLocator('iframe');
  await inner.locator('#completion_prompt_manager').filter({hasText:'mounted:test'}).waitFor({state:'attached'});
  assert.equal(await inner.locator('#test-vue').textContent(),'42');
  await inner.getByRole('button',{name:'关闭'}).click();
  assert.equal(await inner.getByRole('dialog').count(),0);
  assert.equal(await r.page.locator('#completion_prompt_manager').count(),0);
});

test('the helper bridge loads static HTTPS portraits by default without granting static HTML script access', async t => {
  const first_mes = '<img src="https://assets.example/avatar.png">';
  const story = await rpc['story.configure']({...await rpc.create({json:JSON.stringify({name:'画',first_mes})}),
    richDisplayEnabled:true,richBridgeEnabled:true});
  const {page} = await reader(t,story,false,route=>route.fulfill({contentType:'image/png',
    body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')}));
  const inner = page.frameLocator('.ts-sandbox iframe').frameLocator('iframe');
  const policy = await inner.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  assert.match(policy,/img-src data: https:;/);
  assert.match(policy,/script-src 'nonce-[^']+';/);
  await inner.locator('img').evaluate(img=>img.decode());
});

test('JSONL player-only rows stay separate in the sidebar, editor and live helper after restart', async t=>{
  const base = await card('记录');
  const jsonl = [{chat_metadata:{variables:{n:2,raw:'2',flag:false}}},
    {is_user:true,mes:'独白',extra:{tavern_user_only:true}}, {is_user:true,mes:'敲门'},
    {mes:'开门'}, {is_user:true,mes:'等一下'}].map(row=>JSON.stringify(row)).join('\n');
  const {story} = await rpc['story.importChat']({...base,jsonl});
  assert.equal(story.helperMessageCount,5);
  const r = await reader(t,story,true);
  const last = r.page.getByRole('article',{name:'第 3 楼，玩家消息'});
  await last.getByRole('button',{name:'编辑第 3 楼'}).click();
  assert.equal(await last.locator('textarea').count(),1);
  await last.locator('textarea').fill('再等一下');
  await last.getByRole('button',{name:'保存修改'}).click();
  await last.locator('.ts-action').filter({hasText:'再等一下'}).waitFor();
  await restartBackend();
  await r.page.reload();
  await r.open();
  await r.click('消息');
  await r.result('["独白","敲门","开门","再等一下"]');
  await r.click('读取');
  await r.result('{"n":2,"raw":"2","flag":false}');
  assert.equal(await r.page.locator('[data-focus="redraft"]').count(),0);
});

test('a player beautifier uses a static panel inside the action and keeps its original input', async t=>{
  const data = {name:'乘客',first_mes:'开场',extensions:{regex_scripts:[{scriptName:'票',placement:[1],
    markdownOnly:true,findRegex:'递出(.+)',replaceString:'<div style="color:red">出示 $1</div>'}]}};
  const base = await rpc.create({json:JSON.stringify({data})});
  const jsonl = [{user_name:'旅人',character_name:'乘客'},{name:'旅人',is_user:true,mes:'递出船票'},
    {name:'乘客',is_user:false,mes:'收到'}].map(line=>JSON.stringify(line)).join('\n');
  const {story} = await rpc['story.importChat']({...base,jsonl});
  const on = await rpc['story.configure']({id:story.id,revision:story.revision,richDisplayEnabled:true,richBridgeEnabled:true});
  const {page}=await reader(t,on,true);
  await page.frameLocator('.ts-action .ts-sandbox iframe').frameLocator('iframe').getByText('出示 船票').waitFor();
  assert.equal(on.floors[0].input,'递出船票');
});

test('a card with no resident scripts can read and change its own defaults on initial widget load', async t=>{
  const first_mes = `所在位置 <%= getvar("city") %>\n\n<div id="city"></div><script>
  const scope={type:'character'};
  document.getElementById('city').textContent=getVariables(scope).city;
  if(getVariables(scope).city==='渡口') replaceVariables({city:'旧街'},scope);
  </script>`;
  const data={name:'路牌',first_mes,extensions:{tavern_helper:{variables:{city:'渡口'}}}};
  const story=await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true,richBridgeEnabled:true});
  const {page}=await reader(t,story);
  const inner=page.frameLocator('.ts-sandbox iframe').frameLocator('iframe');
  await inner.getByText('渡口',{exact:true}).waitFor();
  for(let i=0;i<100 && (await rpc.get({id:story.id})).helperCharacter.value.city!=='旧街';i++)
    await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal((await rpc.get({id:story.id})).helperCharacter.value.city,'旧街');
  await page.getByText('所在位置 旧街',{exact:true}).waitFor();
  await page.reload();
  await inner.getByText('旧街',{exact:true}).waitFor();
});

test('a redrawn widget with a resident script uses the new character write baseline', async t=>{
  const first_mes = `地点 <%= getvar("city") %>\n\n<button>前进</button><script>
  const scope={type:'character'};
  document.querySelector('button').onclick=()=>replaceVariables({city:getVariables(scope).city==='渡口'?'旧街':'茶铺'},scope);
  </script>`;
  const data={name:'向导',first_mes,extensions:{tavern_helper:{variables:{city:'渡口'},
    scripts:[{id:'resident',name:'常驻',content:'// reader',enabled:true}]}}};
  const story=await rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),
    richDisplayEnabled:true,richBridgeEnabled:true});
  const {page,panel}=await reader(t,story);
  await panel.locator('summary').filter({hasText:'已载入'}).waitFor();
  const inner=page.frameLocator('.ts-sandbox iframe').frameLocator('iframe');
  for (const city of ['旧街','茶铺']) {
    await inner.getByRole('button',{name:'前进'}).click();
    await page.getByText('地点 '+city,{exact:true}).waitFor();
  }
  assert.equal((await rpc.get({id:story.id})).helperCharacter.value.city,'茶铺');
});

test('legacy cards restore stored character variables without a resident script after restart', async t=>{
  const first_mes = `<div id="city"></div><script>
    document.getElementById('city').textContent=getVariables({type:'character'}).city;
  </script>`;
  const story=await rpc['story.configure']({...await rpc.create({json:JSON.stringify({name:'旧卡',first_mes})}),
    richDisplayEnabled:true,richBridgeEnabled:true});
  await rpc['helper.store']({id:story.id,revision:story.revision,scope:'character',scopeId:story.cardId,value:{city:'旧码头'}});
  await restartBackend();
  const {page}=await reader(t,story);
  await page.frameLocator('.ts-sandbox iframe').frameLocator('iframe').getByText('旧码头',{exact:true}).waitFor();
  const off=await rpc['story.configure']({id:story.id,revision:story.revision,richBridgeEnabled:false});
  assert.equal(off.helperCharacter,undefined);
});

test('sidebar card replacement previews plain text and changes only selected fields in one run', async t=>{
  const a = await card('青禾');
  const b = (await rpc['story.branch']({...a,playthroughName:'第二次'})).story;
  const {page} = await reader(t,a,true);
  await page.locator('[data-focus="card-library"]').click();
  await page.getByRole('button',{name:'更新角色卡 青禾'}).click();
  const panel = page.locator('.ts-replace');
  const data = {name:'新名',first_mes:'新开场',description:'<img src=x onerror="window.bad=true">守夜人'};
  await panel.getByLabel('选择新版角色卡').setInputFiles({name:'更新.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({data}))});
  const group = panel.locator('fieldset').first();
  await group.getByRole('checkbox',{name:'描述'}).waitFor();
  assert.match(await group.innerText(), /当前/);
  assert.equal(await panel.locator('img').count(),0);
  assert.ok(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth + 1));
  await group.getByRole('checkbox',{name:'描述'}).check();
  await panel.getByRole('button',{name:'确认更新 1 个周目'}).click();
  await page.getByText(/已更新 1 个周目/).waitFor();
  await restartBackend();
  assert.equal((await rpc['card.get']({id:a.id})).description,data.description);
  assert.notEqual((await rpc['card.get']({id:b.id})).description,data.description);
  assert.equal((await rpc.get({id:a.id})).name,'青禾');
  assert.equal((await rpc.get({id:a.id})).richBridgeEnabled,false);
  assert.equal((await rpc.get({id:b.id})).richBridgeEnabled,true);
});

test('replay forks before an edited action and preserves both drafts on dispatch failure', async t=>{
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const base = await rpc.create({json:JSON.stringify({name:'舟',first_mes:'渡口'})});
  const jsonl = [{chat_metadata:{}},{is_user:true,mes:'登船'},{mes:'船开了'},{is_user:true,mes:'问路'},{mes:'向北'}]
    .map(row=>JSON.stringify(row)).join('\n');
  const {story} = await rpc['story.importChat']({...base,jsonl});
  const {page} = await reader(t,story);
  await page.locator('.ts-draft').fill('原来未发送的行动');
  await page.getByRole('button',{name:'重演第 2 楼'}).click();
  await page.locator('.ts-redact textarea').fill('改向西行');
  await page.getByRole('button',{name:'新建分支并重演'}).click();
  await page.waitForFunction(()=>document.querySelector('.ts-draft')?.value==='改向西行');
  await page.locator('.ts-notice').filter({hasText:'Blocked RPC start'}).waitFor();
  const id = await page.locator('.ts-switch').inputValue();
  const starts = calls.filter(c=>c.method==='start');
  assert.equal(starts.length,1);
  assert.equal(starts[0].params.id,id);
  assert.equal(starts[0].params.input,'改向西行');
  assert.notEqual(id,story.id);
  assert.deepEqual((await rpc.get({id})).floors.map(f=>f.input),['登船']);
  assert.deepEqual((await rpc.get({id:story.id})).floors.map(f=>f.input),['登船','问路']);
  await page.locator('.ts-switch').selectOption(story.id);
  await page.waitForFunction(()=>document.querySelector('.ts-draft')?.value==='原来未发送的行动');
});

test('replay of the first action keeps it visible before writer setup', async t=>{
  const base = await rpc.create({json:JSON.stringify({name:'渡口',first_mes:'天亮了'})});
  const jsonl = [{chat_metadata:{}},{is_user:true,mes:'登船'},{mes:'船开了'}].map(row=>JSON.stringify(row)).join('\n');
  const {story} = await rpc['story.importChat']({...base,jsonl});
  const {page} = await reader(t,story,true);
  await page.getByRole('button',{name:'重演第 1 楼'}).click();
  await page.locator('.ts-redact textarea').fill('不上船');
  await page.getByRole('button',{name:'新建分支并重演'}).click();
  assert.equal(await page.locator('.ts-draft').inputValue(),'不上船');
  assert.equal(calls.find(c=>c.method==='story.branch').params.fromFloor,0);
  assert.equal(calls.some(c=>c.method==='start'),false);
});

test('card replacement drops an old preview after a failed file change and revokes the assistant before readback', async t=>{
  const a = await card('渡口');
  const {page, panel:assistant} = await reader(t,a);
  await assistant.locator('iframe').waitFor({state:'attached'});
  await page.locator('[data-focus="card-library"]').click();
  await page.getByRole('button',{name:'更新角色卡 渡口'}).click();
  const panel = page.locator('.ts-replace');
  const pick = text=>panel.getByLabel('选择新版角色卡').setInputFiles({name:'新.json',mimeType:'application/json',
    buffer:Buffer.from(text)});
  const good = JSON.stringify({name:'渡口',first_mes:'天亮了'});
  await pick(good);
  await panel.getByRole('checkbox',{name:'开场及备选开场'}).check();
  await pick('{');
  // The same text is also announced to screen readers outside the dialog.
  const error = page.getByRole('dialog',{name:'设定'}).locator('.ts-notice.is-error');
  await error.filter({hasText:/这个 JSON 文件无法解析/}).waitFor();
  assert.equal(await panel.getByRole('button',{name:/确认更新/}).count(),0);
  assert.equal(calls.some(c=>c.method==='card.replace'),false);
  await pick(good);
  await panel.getByRole('checkbox',{name:'开场及备选开场'}).check();
  await page.route(origin+'/rpc', route=>route.request().postDataJSON().method==='get'
    ? route.fulfill({json:{error:'测试读取失败'}}) : route.continue());
  await panel.getByRole('button',{name:'确认更新 1 个周目'}).click();
  await error.filter({hasText:/角色卡已保存，重新读取失败/}).waitFor();
  assert.equal(await assistant.locator('iframe').count(),0);
  assert.equal((await rpc.get({id:a.id})).richBridgeEnabled,false);
});

async function readerHistory(count, panel=false) {
  const base = await rpc.create({json:JSON.stringify({name:'旅人',first_mes:'渡口'})});
  const rows = [{chat_metadata:{}}];
  for (let n=1;n<=count;n++) {
    rows.push({is_user:true,mes:'行动'+n},{mes:panel
      ? '<div style="height:'+(typeof panel==='number'?panel:144)+'px">第'+n+'张地图</div><script>document.body.dataset.loaded="yes"</script>'
      : ('窗外的雨落在青石板上。\n').repeat(6)+'第'+n+'段'});
  }
  const {story} = await rpc['story.importChat']({...base,jsonl:rows.map(row=>JSON.stringify(row)).join('\n')});
  return rpc['story.configure']({id:story.id,revision:story.revision,richDisplayEnabled:true});
}

const settleReader = page => page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))));
const scrollReader = (page,top) => page.locator('.ts-scroll').evaluate((el,y)=>{el.scrollTop=y??el.scrollHeight},top);
const readerGeometry = page => page.locator('.ts-scroll').evaluate(el=>({
  top:el.scrollTop, left:el.scrollHeight-el.scrollTop-el.clientHeight,
  reply:el.querySelectorAll('.ts-floor > .ts-prose').item(el.querySelectorAll('.ts-floor > .ts-prose').length-1)?.getBoundingClientRect().top-el.getBoundingClientRect().top,
}));

test('reader performance mounts nearby plates once, including when scrolling back and resizing',async t=>{
  const story = await readerHistory(24,true);
  const {page} = await reader(t,story,true);
  const plates = page.locator('.ts-floor .ts-sandbox');
  await plates.last().locator('iframe').waitFor({state:'attached'});
  await settleReader(page);
  const mounted = await plates.locator('iframe').count();
  console.log('initial frames',mounted,'/',await plates.count());
  assert.equal(await plates.count(),24);
  assert.ok(mounted>=2 && mounted<10);
  assert.equal(await plates.first().locator('iframe').count(),0);
  await scrollReader(page,0);
  const first = plates.first().locator('iframe');
  await first.waitFor({state:'attached'});
  const handle = await first.elementHandle();
  await first.contentFrame().frameLocator('iframe').getByText('第1张地图').waitFor();
  await scrollReader(page,null);
  await page.setViewportSize({width:390,height:720});
  await settleReader(page);
  await scrollReader(page,0);
  await settleReader(page);
  assert.equal(await first.evaluate((el,before)=>el===before,handle),true);
  assert.equal(await first.getAttribute('sandbox'),'allow-scripts');
});

async function simulateNewReply(page,story,extra={}) {
  const text = '回信第一行\n'+'远处的灯又亮了。\n'.repeat(65)+'回信末行';
  const next = {index:story.floors.at(-1).index+1,harness:'external-api',input:'回信',text,candidateCount:1,candidateIndex:0,...extra};
  await page.route(origin+'/rpc',route=>{
    const {method}=route.request().postDataJSON();
    if(method==='start')return route.fulfill({json:{value:{...story,pending:{key:'test',turnId:'turn',
      mode:'start',input:'回信',harness:'external-api',dispatchKind:'external',startedAt:Date.now()}}}});
    if(method==='sync')return route.fulfill({json:{value:{...story,revision:story.revision+1,floors:[...story.floors,next]}}});
    return route.continue();
  });
  await page.locator('.ts-draft').fill('回信');
  await page.locator('[data-focus="send"]').click();
  await page.locator('.ts-floor.is-pending').waitFor({state:'attached'});
}

test('reader performance positions the first line of a long reply only once',async t=>{
  const story = await readerHistory(6);
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story);
  await page.evaluate(()=>localStorage.setItem('tavern-studio:reading',JSON.stringify({replyStart:true})));
  await page.reload();
  await page.locator('.ts-draft').waitFor();
  assert.ok((await readerGeometry(page)).left<5);
  await simulateNewReply(page,story);
  await page.getByText('回信第一行',{exact:true}).waitFor({state:'attached'});
  const geo=await readerGeometry(page);
  console.log('first line offset',Math.round(geo.reply));
  assert.ok(geo.reply>=-1 && geo.reply<46 && geo.left>500);
  await scrollReader(page,geo.top+210);
  await page.setViewportSize({width:990,height:800});
  await settleReader(page);
  assert.ok((await readerGeometry(page)).reply < -90);
});

test('reader controls navigate only existing replies from an empty composer, respecting IME and selection',async t=>{
  const base=await rpc.create({json:JSON.stringify({name:'舟',first_mes:'起风了'})});
  const jsonl = [{chat_metadata:{}},{is_user:true,mes:'转向'},{mes:'东边',swipes:['东边','南边','北边'],swipe_id:0}]
    .map(row=>JSON.stringify(row)).join('\n');
  const {story}=await rpc['story.importChat']({...base,jsonl});
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story,true);
  const draft=page.locator('.ts-draft');
  const moves=()=>calls.filter(c=>c.method==='floor.selectCandidate');
  await draft.fill('还没写完');
  await draft.press('ArrowRight');
  await draft.fill('');
  await draft.dispatchEvent('compositionstart');
  await draft.press('ArrowRight');
  await draft.dispatchEvent('compositionend');
  await draft.press('Shift+ArrowRight');
  await draft.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})));
  const pane=page.locator('.ts-scroll');
  await pane.focus();
  await pane.evaluate(el=>{
    const range=document.createRange();
    range.selectNodeContents(el.querySelector('.ts-floor .ts-prose p'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await page.keyboard.press('ArrowRight');
  await page.evaluate(()=>getSelection().removeAllRanges());
  await draft.focus();
  await page.evaluate(()=>document.body.append(Object.assign(document.createElement('dialog'),{open:true})));
  await page.keyboard.press('ArrowRight');
  await page.evaluate(()=>document.querySelector('dialog').remove());
  await settleReader(page);
  assert.equal(moves().length,0);
  await draft.press('ArrowRight');
  await page.getByText('南边',{exact:true}).waitFor();
  assert.equal(await draft.evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('ArrowRight');
  await page.getByText('北边',{exact:true}).waitFor();
  await page.keyboard.press('ArrowRight');
  await settleReader(page);
  assert.equal(moves().length,2);
  assert.equal(calls.some(c=>c.method==='regenerate'||c.method==='start'),false);
  await page.keyboard.press('ArrowLeft');
  await page.getByText('南边',{exact:true}).waitFor();
  assert.equal(moves().length,3);
});

test('reader controls cycle openings in the manuscript and ignore keys in the settings dialog',async t=>{
  const story=await rpc.create({json:JSON.stringify({name:'船长',first_mes:'晨光',alternate_greetings:['夜色']})});
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story);
  await page.getByText('晨光',{exact:true}).waitFor();
  await page.locator('.ts-scroll').press('ArrowLeft');
  await page.getByText('夜色',{exact:true}).waitFor();
  await page.keyboard.press('ArrowRight');
  await page.getByText('晨光',{exact:true}).waitFor();
  await page.locator('[data-focus="desk-open"]').click();
  await page.getByRole('tab',{name:'阅读显示'}).click();
  await page.locator('[data-focus="reading-size"]').press('ArrowLeft');
  await page.locator('[data-focus="reading-reply-start"]').check();
  await page.locator('[data-focus="reading-size"]').fill('19');
  await page.locator('[data-focus="reading-size"]').blur();
  await page.locator('[data-focus="desk-close"]').click();
  assert.equal(calls.filter(c=>c.method==='story.configure').length,2);
  assert.equal(await page.locator('.ts-opening .ts-prose').evaluate(el=>getComputedStyle(el).fontSize),'19px');
  assert.equal(await page.locator('.ts-draft').evaluate(el=>getComputedStyle(el).fontSize),'19px');
  await page.reload();
  await page.locator('[data-focus="desk-open"]').click();
  await page.getByRole('tab',{name:'阅读显示'}).click();
  assert.equal(await page.locator('[data-focus="reading-reply-start"]').isChecked(),true);
});

test('reader controls jump at either end of the card library and clamp full-width page numbers',async t=>{
  const stories=[];
  for(let i=1;i<=26;i++)stories.push(await rpc.create({json:JSON.stringify({name:'船票'+i,first_mes:'船票'})}));
  const {page}=await reader(t,stories[0],true);
  await page.setViewportSize({width:340,height:860});
  await page.locator('[data-focus="card-library"]').click();
  const top=page.getByRole('navigation',{name:'角色卡分页顶部'});
  const bottom=page.getByRole('navigation',{name:'角色卡分页底部'});
  const number=nav=>nav.getByLabel('跳转页码');
  await number(top).fill('９９');
  await number(top).press('Enter');
  await bottom.getByRole('button',{name:'下一页',disabled:true}).waitFor();
  assert.equal(await number(bottom).inputValue(),'3');
  assert.equal(await page.locator('.ts-card-row').count(),2);
  await number(bottom).fill('0');
  await bottom.getByRole('button',{name:'跳转'}).click();
  await top.getByRole('button',{name:'上一页',disabled:true}).waitFor();
  assert.equal(await number(top).inputValue(),'1');
  assert.equal(await page.locator('.ts-card-row').count(),12);
  assert.ok(await top.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await number(top).fill('二');
  await number(top).press('Enter');
  assert.equal(await number(top).getAttribute('aria-invalid'),'true');
  await number(top).fill('２');
  await number(top).press('Enter');
  await page.locator('.ts-card-row').first().waitFor();
  assert.equal(await number(top).inputValue(),'2');
  // A late page response must not replace the result of a new search.
  let release;
  const gate=new Promise(done=>{release=done});
  const requested=page.waitForRequest(req=>req.url()===origin+'/rpc'&&req.postDataJSON().method==='card.page');
  await page.route(origin+'/rpc',async route=>{
    if(route.request().postDataJSON().method==='card.page'){
      await page.unroute(origin+'/rpc');
      await gate;
    }
    return route.continue();
  });
  await number(top).fill('３');
  await number(top).press('Enter');
  await requested;
  await page.getByLabel('搜索角色卡').fill('船票２６');
  await page.getByText('找到 1 张',{exact:true}).waitFor();
  const late=page.waitForResponse(res=>res.url()===origin+'/rpc'&&res.request().postDataJSON().method==='card.page');
  release();
  await late;
  await settleReader(page);
  assert.equal(await page.locator('.ts-card-row').count(),1);
  assert.equal(await top.count(),0);
});

test('reader positioning remembers each playthrough and respects scrolling back during a new turn',async t=>{
  const story=await readerHistory(11);
  const other=(await rpc['story.branch']({...story,fromFloor:8})).story;
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story);
  await page.locator('.ts-draft').waitFor();
  await scrollReader(page,550);
  await page.locator('.ts-switch').selectOption(other.id);
  await page.getByText('第11段',{exact:true}).waitFor({state:'detached'});
  assert.ok((await readerGeometry(page)).left<5);
  await scrollReader(page,320);
  await page.locator('.ts-switch').selectOption(story.id);
  await page.getByText('第11段',{exact:true}).waitFor({state:'attached'});
  assert.ok(Math.abs((await readerGeometry(page)).top-550)<5);
  await page.reload();
  await page.locator('.ts-draft').waitFor();
  assert.ok(Math.abs((await readerGeometry(page)).top-550)<5);
  await simulateNewReply(page,story);
  await scrollReader(page,340);
  await page.getByText('回信第一行',{exact:true}).waitFor({state:'attached'});
  assert.ok(Math.abs((await readerGeometry(page)).top-340)<5);
});

test('reader positioning restores earlier IPC pages after import cancellation and a reload',async t=>{
  const base=await rpc.create({json:JSON.stringify({name:'长篇',first_mes:'开场'})});
  const rows=[{chat_metadata:{}}];
  for(let n=1;n<=14;n++)rows.push({is_user:true,mes:'行动'+n},
    {mes:'第'+n+'话\n'+'平静的江面。\n'.repeat(6),extra:{reasoning:'潮'.repeat(22000)}});
  const {story}=await rpc['story.importChat']({...base,jsonl:rows.map(row=>JSON.stringify(row)).join('\n')});
  assert.ok(story.floors[0].index>1);
  const {page}=await reader(t,story,true);
  await page.locator('[data-focus="load-earlier"]').click();
  await page.getByText('第1话',{exact:true}).waitFor({state:'attached'});
  await scrollReader(page,320);
  await page.locator('[data-focus="new"]').click();
  await page.getByText('返回当前故事',{exact:true}).click();
  assert.ok(Math.abs((await readerGeometry(page)).top-320)<5);
  await page.reload();
  await page.getByText('第1话',{exact:true}).waitFor({state:'attached'});
  assert.ok(Math.abs((await readerGeometry(page)).top-320)<5);
  assert.equal(calls.filter(c=>c.method==='floors.page').length,2);
});

test('reader positioning settles a tall widget at its first line as the sandbox grows',async t=>{
  const story=await readerHistory(5);
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story);
  await page.evaluate(()=>localStorage.setItem('tavern-studio:reading',JSON.stringify({replyStart:true})));
  await page.reload();
  await simulateNewReply(page,story,{displaySegments:[{kind:'widget',title:'来信',html:'<div style="height:1800px">巨幅地图</div>'}]});
  const frame=page.locator('.ts-sandbox iframe');
  await frame.waitFor({state:'attached'});
  await page.waitForFunction(()=>document.querySelector('.ts-sandbox iframe')?.clientHeight>1400);
  const offset=await page.locator('.ts-floor > .ts-segments').evaluate(el=>el.getBoundingClientRect().top-el.closest('.ts-scroll').getBoundingClientRect().top);
  assert.ok(offset>=-1 && offset<48,'unexpected offset '+offset);
  assert.ok((await readerGeometry(page)).left>500);
});

test('reader performance keeps a widget alive while its avatar loads and falls back without observers',async t=>{
  const base=await readerHistory(6,true);
  const story=await rpc['image.attach']({id:base.id,revision:base.revision,target:'card',
    data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='});
  const {page}=await reader(t,story,true);
  await page.locator('img.ts-face').first().waitFor({state:'attached'});
  let release;
  const gate=new Promise(done=>{release=done});
  await page.route(origin+'/rpc',async route=>{
    if(route.request().postDataJSON().method==='image.open')await gate;
    return route.continue();
  });
  await page.addInitScript(()=>{window.IntersectionObserver=undefined});
  await page.reload();
  const frames=page.locator('.ts-sandbox iframe');
  const handle=await frames.last().elementHandle();
  assert.equal(await frames.count(),6);
  release();
  await page.locator('img.ts-face').last().waitFor({state:'attached'});
  await settleReader(page);
  assert.equal(await frames.last().evaluate((el,before)=>el===before,handle),true);
});

test('reader positioning waits for a hidden sidebar to be shown before jumping to the end',async t=>{
  const story=await readerHistory(15);
  const {page}=await reader(t,story,true);
  await page.locator('.ts-opening').waitFor();
  await page.addInitScript(()=>{
    if(window===top)document.addEventListener('DOMContentLoaded',()=>{document.querySelector('body > main').hidden=true});
  });
  await page.reload();
  await page.locator('.ts-opening').waitFor({state:'attached'});
  await settleReader(page);
  await page.evaluate(()=>{document.querySelector('body > main').hidden=false});
  await settleReader(page);
  assert.ok((await readerGeometry(page)).left<5);
});

test('reader positioning restores the middle of a tall historical panel after refresh',async t=>{
  const story=await readerHistory(14,1800);
  const {page}=await reader(t,story,true);
  const first=page.locator('[data-floor="1"] .ts-sandbox iframe');
  await page.locator('.ts-opening').waitFor();
  await scrollReader(page,0);
  const tall=()=>page.waitForFunction(()=>document.querySelector('[data-floor="1"] .ts-sandbox iframe')?.clientHeight>1400);
  await tall();
  await first.evaluate(el=>{
    const scroller=el.closest('.ts-scroll');
    scroller.scrollTop+=el.getBoundingClientRect().top-scroller.getBoundingClientRect().top+1100;
  });
  await settleReader(page);
  await page.reload();
  await tall();
  await settleReader(page);
  const offset=await first.evaluate(el=>el.closest('.ts-scroll').getBoundingClientRect().top-el.getBoundingClientRect().top);
  assert.ok(Math.abs(offset-1100)<5,'unexpected panel offset '+offset);
});

test('reader positioning keeps the old floor in view when a redraft starts and finishes',async t=>{
  const story=await readerHistory(12);
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'fake'}});
  const {page}=await reader(t,story);
  await page.evaluate(()=>localStorage.setItem('tavern-studio:reading',JSON.stringify({replyStart:true})));
  await page.reload();
  await page.locator('[data-focus="redraft"]').waitFor();
  const last=story.floors.at(-1);
  const next={index:last.index,input:last.input,harness:'external-api',text:'新候选首行\n'+'远处的灯又亮了。\n'.repeat(65),
    candidateCount:2,candidateIndex:1};
  await page.route(origin+'/rpc',route=>{
    const {method}=route.request().postDataJSON();
    if(method==='regenerate')return route.fulfill({json:{value:{...story,pending:{key:'redo',turnId:'redo',
      mode:'regenerate',input:last.input,harness:'external-api',dispatchKind:'external',startedAt:Date.now()}}}});
    if(method==='sync')return route.fulfill({json:{value:{...story,revision:story.revision+1,floors:[...story.floors.slice(0,-1),next]}}});
    return route.continue();
  });
  await scrollReader(page,340);
  await page.locator('[data-focus="redraft"]').click();
  await page.locator('.ts-floor.is-pending').waitFor({state:'attached'});
  assert.ok(Math.abs((await readerGeometry(page)).top-340)<5);
  await page.getByText('新候选首行',{exact:true}).waitFor({state:'attached'});
  assert.ok(Math.abs((await readerGeometry(page)).top-340)<5);
});

const PLAN = '<director>\n长期目标: 查清渡口旧案\n中期目标: 拿到账本\n短期目标: 让船夫开口\n下一步: 船夫点灯\n本轮推进: 船夫试探来客\n</director>';
async function goalStory(reply, goals = {}) {
  live = {requests: [], reply: reply ?? ((kind, n) => ({text: kind === 'plan' ? PLAN : `新写的第${n}段。`}))};
  await rpc['externalApi.save']({settings:{enabled:true,url:origin+'/v1',model:'test-model'}});
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  return rpc['story.configure']({id:story.id,revision:story.revision,backgroundExecutor:'external_api',
    plotPlannerConfig:{enabled:true},plotGoalsConfig:{enabled:true,...goals}});
}
const kinds = () => live.requests.map(r => r.kind);
const slow = {timeout: 20000};
async function dock(t, story) {
  const {page} = await reader(t,story);
  const send = page.getByRole('button',{name:'交给 外部 API 续写',exact:true});
  const draft = page.locator('.ts-draft');
  await send.waitFor();
  const act = async text => { await draft.fill(text); await send.click(); };
  const wrote = text => page.getByText(text,{exact:true}).waitFor(slow);
  const note = text => page.locator('.ts-qrf-note').filter({hasText:text}).waitFor(slow);
  return {page,send,draft,act,wrote,note};
}

test('goal mode plans on its own only when due, then writes straight from the ledger', async t => {
  const r = await dock(t, await goalStory());
  await r.note('发送前先规划细纲');
  await r.act('查看船票');
  await r.wrote('新写的第1段。');
  assert.deepEqual(kinds(), ['plan','write']);
  assert.match(live.requests[1].text, /【剧情目标】[\s\S]*短期目标: 让船夫开口[\s\S]*【本轮剧情细纲（QRF）】/);
  await r.note('目标还没到期，发送后直接续写');
  assert.equal(await r.send.getAttribute('title'), '⌘/Ctrl + Enter');
  await r.act('登上渡船');
  await r.wrote('新写的第2段。');
  assert.deepEqual(kinds(), ['plan','write','write']);
  assert.match(live.requests[2].text, /【剧情目标】/);
  assert.doesNotMatch(live.requests[2].text, /【本轮剧情细纲/);
  assert.equal(calls.filter(c => c.method === 'qrf.planStart').length, 1);
});

for (const [name, reply, giveUp] of [
  ['fails', (kind, n) => kind === 'plan' ? {status:500} : {text:`新写的第${n}段。`}, async () => {}],
  ['is stopped', (kind, n) => kind === 'plan' ? null : {text:`新写的第${n}段。`},
    async page => page.locator('[data-focus="bg-stop"]').click()],
]) test(`after a goal plan ${name} the next send writes without planning again`, async t => {
  const r = await dock(t, await goalStory(reply));
  await r.act('查看船票');
  await giveUp(r.page);
  await r.page.locator('.ts-notice').filter({hasText:'规划没有完成，再点发送会直接续写。'}).waitFor(slow);
  assert.equal(await r.draft.inputValue(), '查看船票');
  await r.note('目标还没到期，发送后直接续写');
  await r.send.click();
  await r.wrote('新写的第1段。');
  assert.deepEqual(kinds(), ['plan','write']);
  assert.equal(calls.filter(c => c.method === 'qrf.planStart').length, 1);
});

test('goals are edited and cleared in a narrow sidebar without an IME keystroke saving anything', async t => {
  const story = await goalStory();
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:720});
  const desk = async () => {
    await page.locator('[data-focus="desk-open"]').click();
    await page.getByRole('tab',{name:'规划与分析'}).click();
  };
  const saved = method => page.waitForResponse(res=>res.url()===origin+'/rpc' && res.request().postDataJSON().method===method);
  const field = key => page.locator(`[data-focus="goal-${key}"]`);
  await desk();
  assert.equal(await page.locator('[data-focus="goals-enabled"]').isChecked(), true);
  await page.getByText('还没有目标，下次发送时先规划。').waitFor();
  assert.equal(await page.locator('[data-focus="goals-save"]').isDisabled(), true);
  assert.equal(await page.locator('[data-focus="goals-clear"]').isDisabled(), true);
  await field('long').fill('查清渡口旧案');
  await field('short').dispatchEvent('compositionstart');
  await field('short').fill('让船夫开口');
  await field('short').dispatchEvent('keydown', {key:'Enter', isComposing:true});
  assert.equal(calls.filter(c => c.method === 'goals.save').length, 0);
  await field('short').dispatchEvent('compositionend');
  let done = saved('goals.save');
  await page.locator('[data-focus="goals-save"]').click();
  await done;
  await page.getByText('设定于开场时（手动编辑）。').waitFor();
  await page.getByText('下次刷新：写完第 5 楼后。').waitFor();
  const interval = page.locator('[data-focus="goals-minInterval"]');
  await interval.fill('8');
  await interval.dispatchEvent('keydown', {key:'Enter', isComposing:true});
  assert.equal(calls.filter(c => c.method === 'story.configure').length, 0);
  await interval.fill('61');
  assert.equal(await page.locator('[data-focus="goals-config-save"]').isDisabled(), true);
  await interval.fill('8');
  done = saved('story.configure');
  await interval.press('Enter');
  await done;
  assert.deepEqual(calls.filter(c => c.method === 'story.configure').at(-1).params.plotGoalsConfig, {minInterval:8});
  assert.equal(await page.locator('.ts-desk').evaluate(el =>
    [el, ...el.querySelectorAll('*')].every(x => x.getBoundingClientRect().right <= innerWidth + 1)), true);
  await restartBackend();
  await page.reload();
  await desk();
  assert.equal(await field('long').inputValue(), '查清渡口旧案');
  assert.equal(await field('short').inputValue(), '让船夫开口');
  assert.equal(await interval.inputValue(), '8');
  done = saved('goals.clear');
  await page.locator('[data-focus="goals-clear"]').click();
  await done;
  await page.getByText('还没有目标，下次发送时先规划。').waitFor();
  assert.equal(await field('long').inputValue(), '');
});

test('an older backend shows no goal controls and plans before every turn', async t => {
  const story = await goalStory();
  live.oldBackend = true;
  const r = await dock(t, story);
  await r.note('发送前先规划细纲');
  await r.page.locator('[data-focus="desk-open"]').click();
  await r.page.getByRole('tab',{name:'规划与分析'}).click();
  await r.page.locator('[data-focus="qrf-enabled"]').waitFor();
  assert.equal(await r.page.locator('[data-focus="goals-enabled"]').count(), 0);
  assert.equal(await r.page.getByText('跨轮目标').count(), 0);
});

const longStory = async (count, extra = n => ({})) => {
  const base = await rpc.create({json:JSON.stringify({name:'长篇',first_mes:'开场'})});
  const rows = [{chat_metadata:{}}];
  for (let n=1;n<=count;n++) rows.push({is_user:true,mes:'行动'+n},
    {mes:'第'+n+'话\n'+'平静的江面。\n'.repeat(6), ...extra(n)});
  return (await rpc['story.importChat']({...base,jsonl:rows.map(row=>JSON.stringify(row)).join('\n')})).story;
};
const hiddenSaved = async id => (await rpc.get({id})).hiddenFloorCount;
const setHiddenDone = page => page.waitForResponse(res=>
  res.url()===origin+'/rpc' && res.request().postDataJSON().method==='floors.setHidden');

test('reader hides and restores one floor on an older page without moving the text being read', async t => {
  const story = await longStory(14, () => ({extra:{reasoning:'潮'.repeat(22000)}}));
  assert.ok(story.floors[0].index > 2);
  const {page} = await reader(t,story,true);
  await page.locator('[data-focus="load-earlier"]').click();
  await page.getByText('第1话',{exact:true}).waitFor({state:'attached'});
  const floor = page.locator('.ts-floor[data-floor="2"]');
  const button = page.locator('[data-focus="floor-hide-2"]');
  await button.evaluate(el => el.scrollIntoView({block:'center'}));
  const top = () => floor.evaluate(el => el.getBoundingClientRect().top);
  assert.equal(await button.textContent(), '隐藏');
  const before = await top();
  let done = setHiddenDone(page);
  await button.click();
  await done;
  await page.locator('.ts-floor.is-hidden[data-floor="2"]').waitFor();
  assert.ok(Math.abs(await top() - before) < 5);
  // The older pages stay, the text stays readable and only this floor is marked.
  assert.equal(await page.getByText('第1话',{exact:true}).count(), 1);
  assert.equal(await floor.getByText('第2话',{exact:true}).isVisible(), true);
  assert.equal(await floor.getByText('不进上下文',{exact:true}).isVisible(), true);
  assert.equal(await floor.locator('.ts-prose').evaluate(el => getComputedStyle(el).opacity), '0.55');
  assert.equal(await page.locator('.ts-floor.is-hidden').count(), 1);
  assert.equal(await button.textContent(), '恢复');
  assert.equal(await hiddenSaved(story.id), 1);
  done = setHiddenDone(page);
  await button.click();
  await done;
  await page.locator('.ts-floor.is-hidden').waitFor({state:'detached'});
  assert.ok(Math.abs(await top() - before) < 5);
  assert.equal(await page.getByText('不进上下文',{exact:true}).count(), 0);
  assert.equal(await hiddenSaved(story.id), 0);
});

test('a range of floors is hidden from a narrow sidebar and stays hidden after a restart', async t => {
  const story = await longStory(5);
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:720});
  const desk = () => page.locator('[data-focus="desk-open"]').click();
  const field = page.locator('[data-focus="hide-range"]');
  const apply = page.locator('[data-focus="hide-range-apply"]');
  await desk();
  await page.getByText('当前隐藏 0 楼。').waitFor();
  assert.equal(await apply.isDisabled(), true);
  await field.dispatchEvent('compositionstart');
  await field.fill('2-3，5');
  await field.dispatchEvent('keydown', {key:'Enter', isComposing:true});
  await field.dispatchEvent('compositionend');
  assert.equal(calls.filter(c => c.method === 'floors.setHidden').length, 0);
  await field.fill('9');
  let done = setHiddenDone(page);
  await apply.click();
  await done;
  await page.getByText('楼层超出范围，本周目共 5 楼。').waitFor();
  assert.equal(await field.inputValue(), '9');
  await field.fill('2-3，5');
  done = setHiddenDone(page);
  await field.press('Enter');
  await done;
  await page.getByText('当前隐藏 3 楼。').waitFor();
  await page.getByText('已隐藏 3 楼，之后的续写和规划不再带入。').first().waitFor();
  assert.equal(await field.inputValue(), '');
  // The tab strip above scrolls sideways by itself; the panel must fit.
  assert.equal(await page.locator('.ts-desk .ts-panel').evaluate(el =>
    [el, ...el.querySelectorAll('*')].every(x => x.getBoundingClientRect().right <= innerWidth + 1)), true);
  await restartBackend();
  await page.reload();
  const marked = () => page.locator('.ts-floor.is-hidden').evaluateAll(nodes => nodes.map(n => n.dataset.floor));
  await page.locator('.ts-floor.is-hidden').first().waitFor();
  assert.deepEqual(await marked(), ['2','3','5']);
  assert.equal(await page.locator('.ts-floor').evaluateAll(nodes =>
    nodes.every(n => n.getBoundingClientRect().right <= innerWidth + 1)), true);
  await desk();
  await page.getByText('当前隐藏 3 楼。').waitFor();
  await field.fill('1-5');
  done = setHiddenDone(page);
  await page.locator('[data-focus="hide-range-restore"]').click();
  await done;
  await page.getByText('当前隐藏 0 楼。').waitFor();
  assert.deepEqual(await marked(), []);
});

test('an older backend shows no controls for hiding floors', async t => {
  const story = await longStory(3);
  beforeHiding = true;
  const {page} = await reader(t,story,true);
  await page.locator('[data-focus="floor-edit-2"]').waitFor({state:'attached'});
  assert.equal(await page.locator('[data-focus^="floor-hide-"]').count(), 0);
  await page.locator('[data-focus="desk-open"]').click();
  await page.locator('[data-focus="ctx-history"]').waitFor({state:'attached'});
  assert.equal(await page.locator('[data-focus="hide-range"]').count(), 0);
  assert.equal(calls.filter(c => c.method === 'floors.setHidden').length, 0);
});

// Two floors hidden or out of the window, an entry with nowhere to go, and a preset with its own slots.
async function explainedStory() {
  // A writer that needs no director, so the composer is there. Nothing is ever sent.
  await rpc['externalApi.save']({settings:{enabled:true,url:'https://models.example.org/v1',model:'shared-model'}});
  const entry = (comment, extra = {}) => ({comment, content:'〔'+comment+'〕', keys:['船票'], ...extra});
  const base = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'开场', character_book:{entries:[
    entry('船票'), entry('龙', {keys:['龙']}), entry('无名出口', {constant:true, extensions:{position:7}}),
    entry('停用', {enabled:false}),
  ]}}})});
  const rows = [{chat_metadata:{}}];
  for (let n=1;n<=6;n++) rows.push({is_user:true,mes:'行动'+n}, {mes:'第'+n+'话'});
  const {story} = await rpc['story.importChat']({...base,jsonl:rows.map(row=>JSON.stringify(row)).join('\n')});
  const {preset} = await rpc['preset.import']({name:'合成预设',json:JSON.stringify({prompts:[
    {identifier:'main',name:'主提示',content:'<img src=x onerror=alert(1)>'+'长'.repeat(30)+'x'.repeat(300)},
    {identifier:'worldInfoAfter',name:'世界书（后）',marker:true},
    {identifier:'blank',name:'空条目',content:'{{// 无}}'},
    {identifier:'chatHistory',name:'历史',marker:true},
  ]})});
  const configured = await rpc['story.configure']({id:story.id,revision:story.revision,presetId:preset.id,historyFloors:4});
  return rpc['floors.setHidden']({id:story.id,revision:configured.revision,floors:'2',hidden:true});
}
async function openPreview(page) {
  await page.locator('.ts-draft').fill('查看船票');
  await page.locator('[data-focus="preview"]').click();
  await page.locator('.ts-sheet .ts-prompt').first().waitFor({state:'attached'});
}

test('reader preview explains floors, lore and preset slots within a narrow sidebar', async t => {
  const story = await explainedStory();
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:720});
  await openPreview(page);
  const sheet = page.locator('.ts-sheet');
  assert.match(await sheet.locator('.ts-gauge').textContent(), /约 [\d,]+ tokens（估算）/);
  assert.deepEqual(await sheet.locator('[data-part="history"] li').allTextContents(),
    ['第 1 楼 · 全文', '第 2 楼 · 省略：已隐藏', '第 3–6 楼 · 全文']);
  const lore = sheet.locator('[data-part="lore"]');
  assert.deepEqual(await lore.locator('h3, h4').allTextContents(), ['世界书','命中了，但没有位置可放（1）','已送出（1）']);
  assert.match(await lore.locator('[data-group="unplaced"]').textContent(), /无名出口.*没有填出口名称/);
  assert.match(await lore.locator('[data-group="sent"]').textContent(), /船票.*关键词「船票」 · 角色定义后/);
  assert.match(await lore.textContent(), /另有 1 条已停用。/);
  assert.equal(await lore.locator('[data-group="missed"]').isVisible(), false);
  // Folds open from the keyboard, and stay open when the reader redraws.
  await lore.locator('[data-focus="explain-missed"]').focus();
  await page.keyboard.press('Enter');
  await lore.locator('[data-group="missed"]').waitFor();
  assert.match(await lore.locator('[data-group="missed"]').textContent(), /龙.*关键词没出现/);
  await sheet.locator('[data-focus="explain-tokens"]').click();
  await sheet.getByText('末尾规则',{exact:true}).waitFor();
  await sheet.locator('[data-focus="explain-slots"]').focus();
  await page.keyboard.press('Enter');
  assert.match(await sheet.textContent(), /空条目系统 · 正文前 · 为空，未送出/);
  await sheet.locator('[data-focus="explain-slot-0"]').focus();
  await page.keyboard.press('Space');
  const slot = sheet.locator('details details[open] pre');
  await slot.waitFor();
  assert.match(await slot.textContent(), /^<img src=x onerror=alert\(1\)>长长/);
  assert.equal(await sheet.locator('img').count(), 0);
  await page.setViewportSize({width:340,height:700});
  assert.equal(await lore.locator('[data-group="missed"]').isVisible(), true);
  assert.equal(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll('*')].every(x => x.getBoundingClientRect().right <= innerWidth + 1)), true);
  await page.keyboard.press('Escape');
  await sheet.waitFor({state:'hidden'});
});

test('an older backend keeps the plain context preview', async t => {
  const story = await explainedStory();
  beforeBreakdown = true;
  const {page} = await reader(t,story,true);
  await openPreview(page);
  const sheet = page.locator('.ts-sheet');
  await sheet.getByText('这一轮命中世界书 2 条').waitFor();
  assert.equal(await sheet.locator('[data-part], details').count(), 0);
  assert.doesNotMatch(await sheet.textContent(), /tokens|估算/);
  // Closing and opening again builds the sheet anew.
  await sheet.locator('[data-focus="sheet-close"]').click();
  await sheet.waitFor({state:'hidden'});
  beforeBreakdown = false;
  await openPreview(page);
  await sheet.locator('[data-part="history"]').waitFor();
});

test('reader floor tails word actual and requested models, and a long name stays inside a narrow sidebar', async t => {
  const long = 'claude-opus-with-a-very-long-dated-preview-name-that-no-sidebar-can-fit-20270101';
  const floor = more => ({harness:'claude-code',input:'',text:'河面起雾。',state:{},...more});
  const json = JSON.stringify({version:1,floors:[
    floor({model:long,thinking:'low',modelVerified:true,requestedModel:'opus',requestedThinking:'high'}),
    floor({model:'sonnet',modelVerified:true}),
    floor({model:'haiku',thinking:'high'}),
    floor({harness:'antigravity',model:'subagent:pro'}),
    floor({harness:'antigravity',model:'subagent:inherit'}),
  ]});
  const empty = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  const {story} = await rpc['story.importArchive']({id:empty.id,revision:empty.revision,json});
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:800});
  const notes = page.locator('.ts-colophon .ts-model-note');
  await notes.nth(4).waitFor();
  assert.deepEqual(await notes.allTextContents(),
    [long,'sonnet','haiku','原生子代理 · 请求 Pro','原生子代理 · 继承导演']);
  const titles = await notes.evaluateAll(els => els.map(el => el.title));
  assert.ok(titles[0].startsWith(`请求 opus，实际 ${long}，请求思考 `), titles[0]);
  assert.match(titles[0], /，实际 /);
  assert.ok(titles[1].startsWith('实际模型 sonnet'), titles[1]);
  assert.ok(titles[2].startsWith('请求的模型 haiku，请求思考 '), titles[2]);
  assert.match(titles[3], /^原生子代理 · 请求 Pro，书房无法核实/);
  assert.match(titles[4], /^原生子代理 · 继承导演，书房无法核实/);
  const fit = await notes.first().evaluate(el => ({clipped:el.scrollWidth > el.clientWidth,
    right:el.getBoundingClientRect().right, ellipsis:getComputedStyle(el).textOverflow}));
  assert.equal(fit.clipped, true);
  assert.equal(fit.ellipsis, 'ellipsis');
  assert.ok(fit.right <= 340, String(fit.right));
  // Nothing in the manuscript is pushed sideways by the name.
  assert.equal(await page.locator('.ts-floor').first().evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  // An older backend cannot say what was checked: its floors keep the plain wording.
  beforeModelCheck = true;
  await page.reload();
  await notes.nth(4).waitFor();
  assert.ok((await notes.nth(2).getAttribute('title')).startsWith('模型 haiku，思考 '));
});

test('reader saves the writer-notice switch, and an older backend shows none', async t => {
  const story = await rpc.create({json:JSON.stringify({data:{name:'渡口',first_mes:'hi'}})});
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:800});
  const general = async () => {
    await page.locator('[data-focus="desk-open"]').click();
    await page.getByRole('tab',{name:'通用设定'}).click();
    await page.locator('[data-focus="default-director-hand"]').waitFor();
  };
  await general();
  const toggle = page.locator('[data-focus="director-skip-notice"]');
  assert.equal(await toggle.isChecked(), false);
  assert.match(await page.locator('label.ts-entry').filter({has:toggle}).textContent(),
    /少唤醒它一次[\s\S]*不再出现「写手已完成」[\s\S]*原生子代理和 Gemini App 不受影响/);
  const done = page.waitForResponse(res => res.url()===origin+'/rpc' &&
    res.request().postDataJSON().method === 'defaults.save');
  await toggle.check();
  await done;
  assert.deepEqual(calls.filter(c => c.method === 'defaults.save').at(-1).params, {skipWriterNotice:true});
  await restartBackend();
  await page.reload();
  await general();
  assert.equal(await toggle.isChecked(), true);
  beforeModelCheck = true;
  await page.reload();
  await general();
  assert.equal(await toggle.count(), 0);
});

// A card already being played, with one persona besides the default in the library.
async function playedStory(name = '渡口') {
  const {persona} = await rpc['persona.save']({name:'小舟',description:'老船长'});
  const base = await rpc.create({json:JSON.stringify({data:{name,first_mes:'{{user}}来了。'}})});
  const story = (await rpc['story.importChat']({...base,
    jsonl:['{"chat_metadata":{}}','{"is_user":true,"mes":"问路"}','{"mes":"往东走。"}'].join('\n')})).story;
  return {base, story, persona};
}
const deskTab = async (page, tab) => {
  if (!await page.locator('.ts-desk .ts-panel').isVisible()) await page.locator('[data-focus="desk-open"]').click();
  await page.getByRole('tab',{name:tab}).click();
};
const answered = (page, method) => page.waitForResponse(res =>
  res.url()===origin+'/rpc' && res.request().postDataJSON().method===method);
const panelFits = page => page.locator('.ts-desk .ts-panel').evaluate(el =>
  [el, ...el.querySelectorAll('*')].every(x => x.getBoundingClientRect().right <= innerWidth + 1));

test('reader binds a persona to the card, starts a blank run as it and leaves the old run alone', async t => {
  const {story, persona} = await playedStory('渡口'+'A'.repeat(50));
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:800});
  await deskTab(page,'本故事');
  const select = page.locator('[data-focus="story-persona"]');
  const toggle = page.locator('[data-focus="persona-bind"]');
  await select.waitFor();
  assert.equal(await toggle.count(), 0);
  let done = answered(page,'story.configure');
  await select.selectOption(persona.id);
  await done;
  assert.match(await page.locator('label.ts-entry').filter({has:toggle}).textContent(),
    /这张卡新开周目时默认用这个人设[\s\S]*已有周目不变/);
  assert.equal(await toggle.isChecked(), false);
  done = answered(page,'persona.bind');
  await toggle.check();
  await done;
  await page.getByText('这张卡新开周目时会默认用这个人设。').first().waitFor();
  assert.equal(await toggle.isChecked(), true);
  // The floor played before keeps the name it was written under.
  assert.equal((await rpc.get({id:story.id})).floors[0].player, '旅人');

  // Another choice for this run: the binding is named and can be undone from here.
  done = answered(page,'story.configure');
  await select.selectOption('default');
  await done;
  await page.getByText('这张卡新开周目时默认用「小舟」。').waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await panelFits(page), true);

  await deskTab(page,'人设');
  await page.getByText(/新开周目默认用于：《渡口A+》/).waitFor();
  assert.equal(await panelFits(page), true);

  await deskTab(page,'本故事');
  const before = await rpc.get({id:story.id});
  done = answered(page,'story.branch');
  await page.locator('[data-focus="run-new"]').click();
  const {value} = await (await done).json();
  assert.equal(value.story.player, '小舟');
  assert.equal(value.story.personaId, persona.id);
  assert.equal(value.story.opening, '小舟来了。');
  await page.getByText('小舟来了。').waitFor();
  const old = await rpc.get({id:story.id});
  assert.deepEqual([old.player, old.personaId, old.revision], [before.player, before.personaId, before.revision]);

  await deskTab(page,'本故事');
  done = answered(page,'persona.bind');
  await toggle.uncheck();
  await done;
  await deskTab(page,'人设');
  await page.getByText('小舟',{exact:true}).first().waitFor();
  assert.equal(await page.locator('.ts-bound-cards').count(), 0);
});

test('reader copies a playthrough, stays on the original and can switch to the copy', async t => {
  const {story} = await playedStory();
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:800});
  await deskTab(page,'本故事');
  const name = (await rpc.get({id:story.id})).playthroughName;
  const done = answered(page,'story.branch');
  await page.locator('[data-focus="run-copy"]').click();
  const {value} = await (await done).json();
  assert.deepEqual(calls.filter(c => c.method === 'story.branch').at(-1).params,
    {id:story.id, revision:story.revision, copy:true});
  await page.getByText(`已复制为「${name} 副本」。现在仍在原周目，点标题可以切换过去。`).first().waitFor();
  assert.equal(await page.locator('[data-focus="run-name"]').inputValue(), name);
  assert.equal(await panelFits(page), true);

  await page.reload();
  await page.getByText('往东走。',{exact:true}).waitFor();
  await page.locator('[data-focus="card-library"]').click();
  await page.locator(`[data-focus="runs-${story.cardId}"]`).selectOption(value.story.id);
  await page.locator(`[data-focus="read-${story.cardId}"]`).click();
  await page.getByText('往东走。',{exact:true}).waitFor();
  await deskTab(page,'本故事');
  assert.equal(await page.locator('[data-focus="run-name"]').inputValue(), `${name} 副本`);
});

test('an older backend shows neither the card persona switch nor the copy button', async t => {
  const {story, persona} = await playedStory();
  await rpc['persona.bind']({...story, personaId:persona.id});
  beforePersonaCopy = true;
  const {page} = await reader(t,story,true);
  await page.setViewportSize({width:340,height:800});
  await deskTab(page,'本故事');
  await page.locator('[data-focus="story-persona"]').waitFor();
  await page.locator('[data-focus="run-new"]').waitFor();
  assert.equal(await page.locator('[data-focus="run-copy"]').count(), 0);
  assert.equal(await page.locator('[data-focus="persona-bind"]').count(), 0);
  assert.equal(await page.locator('[data-focus="persona-unbind"]').count(), 0);
  await deskTab(page,'人设');
  await page.getByText('老船长').waitFor();
  assert.equal(await page.locator('.ts-bound-cards').count(), 0);
  assert.equal(calls.filter(c => c.method === 'persona.bind' || c.params?.copy !== undefined).length, 0);
});
