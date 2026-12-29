import {W,H,create,walk,valid} from './model.js'
const $=id=>document.getElementById(id), map=$('map'),ctx=map.getContext('2d')
let doc=create('苇岸渡口',true),id,rev=0,dirty=true,busy=false,player=null,tool=1,stroke=null,past=[],future=[]
const say=s=>$('status').textContent=s, hint=s=>$('hint').textContent=s
function tile(c,n,i=0){
 if(n>=8){const img=images.get(doc.tiles[n-8]);if(img?.naturalWidth)c.drawImage(img,0,0,32,32);return}
 const r=(x,y,w,h,color)=>{c.fillStyle=color;c.fillRect(x,y,w,h)}
 if(n<6)r(0,0,32,32,['#7ab869','#e2b672','#3885ad','#6ba963','#326f97','#7ab869'][n]||'#334451')
 if(n<6)for(let k=0;k<4;k++)r((i*7+k*13)%26,(i*17+k*9)%29,n===2?6:3,2,n===2?'#65c6cf':n===1?'#c5955b':'#fff2')
 if(n===3){r(4,24,24,6,'#487e53');r(13,19,6,11,'#855337');for(let j=0;j<4;j++){r(2+j*3,18-j*5,28-j*6,7,'#185448');r(3+j*3,15-j*5,24-j*6,6,j===3?'#90cb63':'#328254')}}
 if(n===4){for(let x=0;x<32;x+=8){r(x,2,7,28,'#ac673e');r(x,4,7,20,'#dc9955')}for(let y of [2,26])r(0,y,32,3,'#77442d')}
 if(n===5)for(let [x,y] of [[6,8],[21,16],[11,24]]){r(x-2,y,7,3,'#fff1d5');r(x,y-2,3,7,'#ffdda4');r(x,y,3,3,'#d57445')}
 if(n>=6){r(6,26,20,4,'#20363465');r(10,23,4,6,'#352e41');r(18,23,4,6,'#352e41');r(8,15,16,10,n===6?'#305eac':'#98456c');r(9,6,14,11,'#ffcb96');r(6,4,20,6,'#44304b');r(9,1,14,4,'#654665');for(let x of [12,19])r(x,11,2,3,'#342740');r(8,17,16,2,'#ffd875')}
}
function draw(){
 doc.cells.forEach((n,i)=>{ctx.save();ctx.translate(i%W*32,Math.floor(i/W)*32);tile(ctx,n,i)
 if(i===doc.npc)tile(ctx,7)
 if(i===(player??doc.start))tile(ctx,6)
 if(player===null&&$('grid').checked){ctx.strokeStyle='#122e3733';ctx.strokeRect(.5,.5,32,32)}
 ctx.restore()})
 $('undo').disabled=!past.length||player!==null;$('redo').disabled=!future.length||player!==null
}
const names=['草地','小径','河水','松树','木桥','野花','出生点','角色']
names.forEach((s,n)=>{const b=document.createElement('button'),c=document.createElement('canvas');c.width=c.height=32;tile(c.getContext('2d'),n);b.append(c,s);$(n<6?'tools':'objects').append(b);b.onclick=()=>choose(n)})
function choose(n){tool=n;document.querySelectorAll('#tools button,#objects button').forEach((b,i)=>b.classList.toggle('active',i===n));if(player===null)hint('当前工具 · '+(names[n]??('图块 '+n)))}
choose(1)
const fields=['name','actor','line']
function render(){palette();for(const k of fields)$(k).value=doc[k];draw()}
function changed(){dirty=true;say('有未保存修改');draw()}
function record(before){past.push(before);if(past.length>80)past.shift();future=[];changed()}
for(const k of fields)$(k).oninput=()=>{const before=structuredClone(doc);doc[k]=$(k).value;record(before)}
function move(a,b){if(!a.length||player!==null||stroke)return;b.push(doc);doc=a.pop();render();changed()}
$('undo').onclick=()=>move(past,future);$('redo').onclick=()=>move(future,past)
$('grid').onchange=draw
function index(e){const r=map.getBoundingClientRect();const x=Math.floor(W*(e.clientX-r.left)/r.width),y=Math.floor(H*(e.clientY-r.top)/r.height);return x<0||x>=W||y<0||y>=H?-1:y*W+x}
function paint(e){
 if(!stroke)return
 const i=index(e);if(i<0)return
 if(tool<6){if([2,3].includes(tool)&&[doc.start,doc.npc].includes(i))return;doc.cells[i]=tool}
 else if(walk(doc,i)&&i!==(tool===6?doc.npc:doc.start))doc[tool===6?'start':'npc']=i
 draw()
}
map.oncontextmenu=e=>e.preventDefault()
map.onpointerdown=e=>{if(player!==null||busy||stroke)return;if(e.button===2)return choose(doc.cells[index(e)]);map.setPointerCapture(e.pointerId);stroke=structuredClone(doc);paint(e)}
map.onpointermove=paint
map.onlostpointercapture=()=>{if(stroke&&JSON.stringify(stroke)!==JSON.stringify(doc))record(stroke);stroke=null}

async function api(body){
 const r=await fetch('/projects',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})
 const data=await r.json();if(!r.ok)throw Error(data);return data
}
function lock(value){busy=value;for(const e of document.querySelectorAll('button,input,textarea,select'))e.disabled=value||player!==null&&e.id!=='play';draw()}
async function run(fn){if(busy||player!==null||stroke)return;lock(true);try{await fn()}catch(e){say(e.message)}finally{lock(false)}}
function options(el,list){el.replaceChildren(...list.map(([label,v])=>new Option(label,v)))}
async function load(result){
 if(!valid(result.data))throw Error('工程格式不支持')
 doc=result.data;id=result.id;rev=result.rev;past=[];future=[];dirty=false
 options($('history'),result.versions.map(v=>['版本 '+v,v]))
 render();choose(1);say('已保存 · v'+rev)
 options($('projects'),(await api()).map(p=>[p.name,p.id]));$('projects').value=id
}
const safe=()=>!dirty||confirm('丢弃当前未保存的修改？')
$('save').onclick=()=>run(async()=>load(await api({id,rev,data:doc})))
$('projects').onchange=e=>{const key=e.target.value;e.target.value=id;run(async()=>{if(safe())await load(await api({id:key,read:true}))})}
$('restore').onclick=()=>run(async()=>{const old=await api({id,read:Number($('history').value)});if(!valid(old.data))throw Error('版本不可用');record(doc);doc=old.data;render()})
$('add').onclick=()=>$('dialog').showModal()
$('cancel').onclick=()=>$('dialog').close()
$('form').onsubmit=e=>{e.preventDefault();if(!safe())return;run(async()=>{$('dialog').close();await load(await api({rev:0,data:create($('title').value,$('demo').checked)}))})}
function download(blob,name){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}
$('exportBtn').onclick=()=>download(new Blob([JSON.stringify(doc)]),'project.json')
$('importBtn').onclick=()=>$('file').click()
$('file').onchange=e=>{const f=e.target.files[0];e.target.value='';if(f&&safe())run(async()=>load(await api({rev:0,data:JSON.parse(await f.text())})))}
window.onbeforeunload=e=>{if(dirty){e.preventDefault();e.returnValue=true}}
$('play').onclick=()=>{player=player===null?doc.start:null;lock(false);$('play').textContent=player===null?'▶ 试玩':'退出试玩';hint(player===null?'编辑模式':'方向键移动，靠近角色按空格对话');$('play').blur()}
window.onkeydown=e=>{
 if(busy)return
 if(player===null){if(e.ctrlKey&&e.key==='s'){e.preventDefault();$('save').click()}return}
 const delta={ArrowLeft:-1,ArrowRight:1,ArrowUp:-W,ArrowDown:W}[e.key]
 const near=i=>Math.abs(i%W-player%W)+Math.abs(Math.floor(i/W)-Math.floor(player/W))===1
 if(e.key===' '){e.preventDefault();hint(near(doc.npc)?doc.actor+' · '+doc.line:'请走到角色旁边');return}
 if(delta){e.preventDefault();const i=player+delta;if(near(i)&&walk(doc,i)&&i!==doc.npc){player=i;draw();hint('方向键移动 · 空格互动')}}
}

const images=new Map()
function palette(){
 const el=$('custom');el.replaceChildren()
 doc.tiles.forEach((src,i)=>{
 let img=images.get(src)
 if(!img){img=new Image();images.set(src,img);img.onload=draw;img.src=src}
 const b=document.createElement('button');b.title='图块 '+(i+8);b.append(img.cloneNode());b.onclick=()=>choose(i+8);el.append(b)
 })
 if(tool>=8+doc.tiles.length)choose(1)
}
function append(tiles){
 if(tiles.length+doc.tiles.length>256)throw Error('本版每个工程最多 256 个自定义图块')
 const before=structuredClone(doc),n=8+doc.tiles.length
 doc.tiles.push(...tiles);record(before);palette();choose(n)
}
function canvas(w=32,h=32){const c=document.createElement('canvas');c.width=w;c.height=h;return c}
$('pick').onclick=()=>$('asset').click()
$('asset').onchange=e=>{
 const f=e.target.files[0];e.target.value='';if(!f)return
 run(async()=>{
 let source=f
 if(!/\.png$/i.test(f.name)){
 const {decodeStardewXnb,rgbaToPngBlob}=await import('./decoder.js')
 const out=decodeStardewXnb(await f.arrayBuffer(),f.name)
 if(out.kind==='unsupported')throw Error(out.reason)
 if(out.kind==='map'){download(new Blob([JSON.stringify(out.map)]),'map.decoded.json');return hint('已导出地图解析 JSON，未合并到当前场景')}
 source=await rgbaToPngBlob(out.width,out.height,out.rgba)
 download(source,'texture.png')
 }
 const img=await createImageBitmap(source),n=Number($('size').value)
 try{
 if(img.width%n||img.height%n)throw Error('图像尺寸须为所选格宽的整数倍')
 if(img.width*img.height/n/n+doc.tiles.length>256)throw Error('超出 256 格容量，请分割图集')
 const tiles=[]
 for(let y=0;y<img.height;y+=n)for(let x=0;x<img.width;x+=n){
 const c=canvas(),g=c.getContext('2d');g.imageSmoothingEnabled=false;g.drawImage(img,x,y,n,n,0,0,32,32);tiles.push(c.toDataURL())
 }
 append(tiles)
 }finally{img.close()}
 })
}
const pad=$('pad'),pen=pad.getContext('2d')
$('edit').onclick=()=>{pen.clearRect(0,0,32,32);if(tool!==6&&tool!==7)tile(pen,tool);$('pixel').showModal()}
pad.onpointerdown=e=>{pad.setPointerCapture(e.pointerId);ink(e)}
pad.onpointermove=e=>{if(pad.hasPointerCapture(e.pointerId))ink(e)}
function ink(e){const r=pad.getBoundingClientRect(),x=Math.floor((e.clientX-r.left)*32/r.width),y=Math.floor((e.clientY-r.top)*32/r.height)
 pen.fillStyle=$('color').value;if($('erase').checked)pen.clearRect(x,y,1,1);else pen.fillRect(x,y,1,1)}
$('dismiss').onclick=()=>$('pixel').close()
$('png').onclick=()=>pad.toBlob(b=>download(b,'tile.png'))
$('apply').onclick=()=>{$('pixel').close();try{append([pad.toDataURL()])}catch(e){say(e.message)}}
$('bundle').onclick=()=>run(async()=>{
 if(!valid(doc))throw Error('请检查世界名、角色、台词和落点')
 await Promise.all(doc.tiles.map(src=>images.get(src).decode()))
 const zip=new JSZip(),count=8+doc.tiles.length,atlas=canvas(256,32*Math.ceil(count/8)),g=atlas.getContext('2d')
 for(let i=0;i<count;i++){g.save();g.translate(i%8*32,Math.floor(i/8)*32);tile(g,i);g.restore()}
 zip.file('atlas.png',atlas.toDataURL().split(',')[1],{base64:true})
 const put=(name,data)=>zip.file(name,JSON.stringify(data,null,2))
 put('manifest.json',{format:'packforge-resource/1',name:doc.name,atlas:'atlas.png',tileSize:32,columns:8,count,map:'map.json',characters:'characters.json'})
 put('map.json',{width:W,height:H,tiles:doc.cells,collision:doc.cells.map((_,i)=>walk(doc,i)?0:1),spawn:doc.start,playerSprite:6})
 put('characters.json',[{id:'npc_1',name:doc.actor,cell:doc.npc,sprite:7,dialogue:doc.line}])
 download(await zip.generateAsync({type:'blob'}),'packforge.zip');hint('已生成图集、地图与角色资源包')
})
render()
run(async()=>{const list=await api();await load(await api(list.length?{id:list[0].id,read:true}:{rev:0,data:doc}))})

