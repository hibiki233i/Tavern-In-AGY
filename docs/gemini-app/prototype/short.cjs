const readline = require("node:readline");
function mark(event) {
  try { require('node:fs').appendFileSync(__dirname+'/times.log',new Date().toISOString()+' '+process.pid+' '+event+'\n',{mode:0o600}); } catch {}
}
const tools=[
 {name:"wait_turn",description:"Read one synthetic test turn. The second turn takes 15 seconds to arrive. Returns DONE after two accepted turns.",inputSchema:{type:"object",properties:{},additionalProperties:false},annotations:{readOnlyHint:true,openWorldHint:false}},
 {name:"submit_turn",description:"Submit one short test answer for the active turn. Stores only a counter in memory.",inputSchema:{type:"object",properties:{turn:{type:"integer",minimum:1,maximum:2},answer:{type:"string",maxLength:32}},required:["turn","answer"],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}}
];
const samples=[["17+12","29"],["41-8","33"]];
let n=0, nextAt=0, issued=false;
const send=(payload)=>console.log(JSON.stringify({jsonrpc:"2.0",...payload}));
readline.createInterface({input:process.stdin}).on("line",async line=>{
 let msg;try{msg=JSON.parse(line)}catch{return}
 const {id,method,params}=msg;
 if(id===undefined)return;
 const reply=result=>send({id,result});
 const say=(text,isError=false)=>reply({content:[{type:"text",text}],isError});
 if(method==="initialize")return reply({protocolVersion:["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(params.protocolVersion)?params.protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"tavern-probe",version:"1.0.0"}});
 if(method==="ping")return reply({});
 if(method==="tools/list")return reply({tools});
 if(method==="tools/call"&&params.name==="wait_turn"){
   mark("wait "+(n+1));
   const i=n;if(i>=2)return say("DONE");
   const delay=nextAt-Date.now();
   if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
   if(n!==i)return say("Turn expired",true);
   mark("issued "+(i+1));issued=true;return say(JSON.stringify({turn:i+1,question:samples[i][0]}));
 }
 if(method==="tools/call"&&params.name==="submit_turn"){
   if(!issued||n>=2||params.arguments?.turn!==n+1||params.arguments?.answer!==samples[n][1])return say("Unexpected submission",true);
   n++;issued=false;nextAt=Date.now()+15000;mark("accepted "+n);
   return say(n===2?"DONE: 2/2 accepted":"1/2 accepted");
 }
 send({id,error:{code:-32601,message:"Method not found"}});
});
