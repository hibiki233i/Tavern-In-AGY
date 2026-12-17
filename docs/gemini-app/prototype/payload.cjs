const fs=require('node:fs'), readline=require('node:readline'), crypto=require('node:crypto')
const dir=__dirname+'/payload/'
const get=f=>fs.readFileSync(dir+f,'utf8')
const sha=s=>crypto.createHash('sha256').update(s,'utf8').digest('hex')
function log(s){fs.appendFileSync(dir+'events.log',new Date().toISOString()+' '+process.pid+' '+s+'\n',{mode:0o600})}
const tools=[
 {name:'wait_turn',description:'Get the active synthetic long writing prompt. No arguments returns full text. Only if truncated, use part=1 to 3 on turn 1 or part=1 to 13 on turn 2 (8000 characters per part).',inputSchema:{type:'object',properties:{part:{type:'integer',minimum:1,maximum:13}},additionalProperties:false},annotations:{readOnlyHint:true,openWorldHint:false}},
 {name:'submit_turn',description:'Submit the test text. First line must be 9 checkpoint codes separated by |, then newline and the full body.',inputSchema:{type:'object',properties:{turn:{type:'integer',minimum:1,maximum:2},answer:{type:'string',maxLength:20000}},required:['turn','answer'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}}
]
readline.createInterface({input:process.stdin}).on('line',line=>{
 let m;try{m=JSON.parse(line)}catch{return}
 const {method,params,id}=m;if(id===undefined)return
 const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
 const say=(text,isError=false)=>reply({content:[{type:'text',text}],isError})
 if(method==='initialize'){log('init');return reply({protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params.protocolVersion)?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'tavern-probe',version:'1.2.0'}})}
 if(method==='ping')return reply({})
 if(method==='tools/list')return reply({tools})
 if(method!=='tools/call')return console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}))
 const n=Number(get('phase').trim())
 if(![1,2].includes(n))return say('No task')
 const meta=JSON.parse(get(n+'.json')),a=params.arguments||{}
 if(params.name==='wait_turn'){
   const s=get(n+'.txt')
   if(sha(s)!==meta.sha256)return say('Hash mismatch',true)
   const k=a.part||0
   if(!Number.isInteger(k)||k<0||k>Math.ceil(s.length/8000))return say('Invalid part',true)
   let out=k?s.slice((k-1)*8000,k*8000):s
   log('wait '+n+' part='+k+' chars='+[...out].length+' bytes='+Buffer.byteLength(out)+' sha256='+sha(out))
   return say(out)
 }
 if(params.name==='submit_turn'&&a.turn===n&&typeof a.answer==='string'&&a.answer.length<=20000){
  const [head,...lines]=a.answer.split('\n'),body=lines.join('\n')
  const match=meta.markers.map(c=>head.includes(c)?1:0).join('')
  const exact=n===2&&body===get('echo.txt')
  const data={turn:n,head,match,outChars:[...body].length,outBytes:Buffer.byteLength(body),hash:sha(body),exact,paragraphs:[...'一二三四五六'].filter(k=>body.includes('【'+k+'】')).length,update:body.includes('<update>[{"op":"add","path":"/来信","value":1}]</update>'),end:body.endsWith('【正文结束】')}
  const fname='result-'+n+'-'+Date.now()
  fs.writeFileSync(dir+fname+'.txt',body,{flag:'wx',mode:0o600})
  fs.writeFileSync(dir+fname+'.json',JSON.stringify(data),{flag:'wx',mode:0o600})
  const receipt='RECEIVED-'+crypto.randomBytes(4).toString('hex')
  log('submitted '+n+' '+receipt+' '+JSON.stringify({...data,head:undefined}))
  return say(receipt)
 }
 log('invalid submission');return say('Invalid tool or arguments',true)
})
