const fs=require("node:fs"), readline=require("node:readline");
const root=__dirname+'/long/';
const mark=event=>fs.appendFileSync(root+'events.log',new Date().toISOString()+' '+process.pid+' '+event+'\n',{mode:0o600});
function once(file){
 try{fs.writeFileSync(root+file,'1',{flag:'wx',mode:0o600});return true}
 catch(e){if(e.code!=='EEXIST')throw e;return false}
}
const tools=[
 {name:"wait_turn",description:"Get the next arithmetic test question. Three waits of 60, 180, 300 seconds. A retry resumes that turn's original deadline.",inputSchema:{type:"object",properties:{},additionalProperties:false},annotations:{readOnlyHint:true,openWorldHint:false}},
 {name:"submit_turn",description:"Check the current arithmetic answer, saving only local test progress and timing.",inputSchema:{type:"object",properties:{turn:{type:"integer",minimum:1,maximum:3},answer:{type:"string",maxLength:32}},required:["turn","answer"],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}}
];
const samples=[["37+26","63",60],["93-38","55",180],["12*7","84",300]];
const pending=new Map();
const send=payload=>console.log(JSON.stringify({jsonrpc:'2.0',...payload}));
const io=readline.createInterface({input:process.stdin});
io.on('close',()=>{mark('closed');for(const w of pending.values())clearTimeout(w.timer);pending.clear()});
io.on("line",line=>{
 let msg;try{msg=JSON.parse(line)}catch{return}
 const {id,method,params}=msg;
 if(method==='notifications/cancelled'){
   const w=pending.get(params?.requestId);if(w){mark('cancel '+w.n);clearTimeout(w.timer);pending.delete(params.requestId)}return
 }
 if(id===undefined)return;
 const reply=result=>send({id,result});
 const say=(text,isError=false)=>reply({content:[{type:"text",text}],isError});
 if(method==="initialize"){mark('init');return reply({protocolVersion:["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(params.protocolVersion)?params.protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"tavern-probe",version:"1.1.0"}})}
 if(method==="ping")return reply({});
 if(method==="tools/list")return reply({tools});
 const done=n=>fs.existsSync(root+n+'.accepted');
 if(method==="tools/call"&&params.name==="wait_turn"){
   let n=1;while(done(n))n++;
   if(n>samples.length)return say('DONE: 3/3 accepted');
   const [question,,seconds]=samples[n-1],start=Date.now();
   const fresh=once(n+'.start');
   const due=Math.ceil(fs.statSync(root+n+'.start').mtimeMs)+seconds*1000;
   mark('wait '+n+' '+(fresh?'new':'retry')+' remaining_ms='+Math.max(0,due-start));
   const timer=setTimeout(()=>{
     pending.delete(id);
     if(done(n))return say('Already accepted '+n);
     once(n+'.issued');mark('issued '+n+' elapsed_ms='+(Date.now()-start));
     say(JSON.stringify({turn:n,question}));
   },Math.max(0,due-Date.now()));
   pending.set(id,{timer,n});return
 }
 if(method==="tools/call"&&params.name==="submit_turn"){
   const n=params.arguments?.turn;
   if(!Number.isInteger(n)||n<1||n>3||!fs.existsSync(root+n+'.issued')||params.arguments.answer!==samples[n-1][1]){
     mark('rejected');return say('Unexpected submission',true)
   }
   mark((once(n+'.accepted')?'accepted ':'duplicate ')+n);
   return say((n===3?'DONE: ':'')+n+'/3 accepted')
 }
 send({id,error:{code:-32601,message:"Method not found"}})
});
