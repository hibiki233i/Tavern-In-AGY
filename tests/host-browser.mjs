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
const allowed = new Set(['library','get','helper.chunk','helper.store','helper.worldbook','helper.messages','helper.library']);
const server = createServer(async (req, res) => {
  if (req.headers.host === new URL(origin).host) {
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
        if (['helper.generate','bg.stop','bg.sync'].includes(method))
          return res.end(JSON.stringify({value:await jobReply(method,params)}));
        if (!allowed.has(method)) throw Error('Blocked RPC ' + method);
        return res.end(JSON.stringify({value:await rpc[method](params)}));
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
    buttons:['草稿','读取','替换','追加','并发','查书','人设','规则','资源','移动','消息','生成','停止'].map(name=>({name,visible:true}))}};
  const data = {name,first_mes:'hi',extensions:{tavern_helper:{scripts:[script]}}};
  return rpc['story.configure']({...await rpc.create({json:JSON.stringify({data})}),lorebookIds,
    richDisplayEnabled:true,richBridgeEnabled:true});
}

async function reader(t, story, sidebar=false) {
  const page = await browser.newPage({viewport:{width:sidebar?410:1100,height:900}});
  const errors = [];
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error=>errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  await page.addInitScript(id=>{if(window===top)localStorage.setItem('tavern-studio:last-story',id)},story.id);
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
