const fs=require("node:fs"),{randomBytes,createHash}=require("node:crypto")
const root='live/payload/'
const hash=s=>createHash("sha256").update(s).digest("hex")
const write=(name,s)=>fs.writeFileSync(root+name,s,{flag:"wx",mode:0o600})
const places="长堤 浅滩 灯塔 渡口 钟楼 苇塘 货栈 旧桥 码头 海湾 灰墙 茶铺 石阶 堤岸 远礁 岸边".split(' ')
const objects="木箱 风铃 票据 绳索 茶壶 明信片 铁锚 玻璃瓶 旧地图 罗盘 木桨 信封 火柴 铜镜 口琴 蓝伞".split(' ')
const verbs=['雾从远山慢慢漫过来，河面浮起极浅的一层光。','有人从身后经过，脚步声在巷子里响了又停。','最后一班船离岸时，风把孩子的纸船送回水边。','晚钟响过两声，潮水在石缝间留下细小的泡沫。','门缝里透出一线暖光，墙上挂着一件褪色的雨衣。','雨停时，云层的边缘被落日染成了一片杏黄。','一只燕子钻进檐下，路灯轻轻地晃了两下。','隔着河水，远远听见一阵手风琴的声音。']
let seed=20261216
function pick(a){seed=seed*16807%2147483647;return a[seed%a.length]}
function paragraph(){return '她在'+pick(places)+'旁看见了'+pick(objects)+'。'+pick(verbs)+'她记下了'+pick(places)+'的位置，又往'+pick(places)+'走去。'+pick(verbs)}
const echo=['《渡口手记》｜校对稿 🪶','<section data-id="harbor">',...Array.from({length:24},(_,i)=>'第'+String(i+1).padStart(2,'0')+'段 '+paragraph()),'</section>','<update>[{"op":"add","path":"/天气","value":"雾散"}]</update>','【校对结束】'].join('\n')
write('echo.txt',echo)
for(const [turn,len] of [[1,18000],[2,100000]]){
 const markers=Array.from({length:9},()=>randomBytes(4).toString("hex").toUpperCase())
 let p='【酒馆虚拟样本】角色卡：渡口记事员青禾。世界书：水城每逢潮汐换班。下文是虚构档案，〔校验点〕用于链路核对。\n'
 const last='\n【本轮】'+(turn===1?'青禾打开一封延误了十年的信。以此为起点，写一篇有完整结局的中文短篇，约1800至2200汉字。分成六段，段首依次为【一】至【六】，后接一行 <update>[{"op":"add","path":"/来信","value":1}]</update>，最后一行写【正文结束】。':'校对文本由这里开始，原样复制两个界标之间的所有行（不含界标）。\n===BEGIN===\n'+echo+'\n===END===')
 for(let i=0;i<9;i++){
  const step=Math.floor((len-last.length-46)*i/8)
  let block=''
  while(block.length<step-p.length)block+='\n【旧闻】'+paragraph()+(turn===2?' ledger '+seed+' / ferry log '+(seed%100)+' #'+seed.toString(36)+'\n':'')
  p+=block.slice(0,Math.max(0,step-p.length))+'\n〔校验点'+(i+1)+'='+markers[i]+'〕\n'
 }
 p+= ' '.repeat(len-last.length-p.length)+last
 const name=turn+'.txt'
 write(name,p)
 const meta={turn,chars:[...p].length,bytes:Buffer.byteLength(p),sha256:hash(p),markers}
 if(meta.bytes>262144)throw Error('size')
 write(turn+'.json',JSON.stringify(meta))
 console.log(meta)
}
console.log('echo',echo.length,Buffer.byteLength(echo),hash(echo))
