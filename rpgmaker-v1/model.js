export const W=20,H=14
export function create(name,demo=false){
 const cells=Array.from({length:W*H},(_,i)=>{
  const x=i%W,y=Math.floor(i/W)
  if(!demo)return 0
  const river=4+Math.round(Math.sin(y*.5))
  if(Math.abs(x-river)<=1)return y===7?4:2
  if(y===7||x===12&&y>3)return 1
  if(!x||!y||x===19||y===13||[49,50,57,69,97,116,161,181,190,197,218,248,249,256].includes(i))return 3
  return (i*17%23<3)?5:0
 })
 return {format:1,tiles:[],name,cells,start:148,npc:152,actor:demo?'岚':'向导',line:demo?'过了木桥，沿河往北走。萤火虫亮起的地方就是渡口。':'欢迎来到这里。'}
}
export function valid(p){
 return p?.format===1&&[p.name,p.actor,p.line].every(v=>typeof v==='string'&&v.trim()&&v.length<=500)
 &&Array.isArray(p.tiles)&&p.tiles.length<=256&&p.tiles.every(t=>typeof t==='string'&&/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(t))
 &&Array.isArray(p.cells)&&p.cells.length===W*H&&p.cells.every(x=>Number.isInteger(x)&&x>=0&&(x<6||x>=8&&x<8+p.tiles.length))
 &&p.start!==p.npc&&[p.start,p.npc].every(i=>Number.isInteger(i)&&i>=0&&i<W*H&&walk(p,i))
}
export const walk=(p,i)=>p.cells[i]>=8||[0,1,4,5].includes(p.cells[i])
export const isValidTile=(tile,tileCount=0)=>Number.isInteger(tile)&&((tile>=0&&tile<6)||(tile>=8&&tile<8+tileCount))
export function resolveTool(input,tileCount=0){
 if(input&&typeof input==='object'){
  if(input.kind==='spawn')return {kind:'spawn'}
  if(input.kind==='npc')return {kind:'npc'}
  if(input.kind==='tile'&&isValidTile(input.tile,tileCount))return {kind:'tile',tile:input.tile}
  return null
 }
 if(Number.isInteger(input)){
  if(input===6)return {kind:'spawn'}
  if(input===7)return {kind:'npc'}
  if(isValidTile(input,tileCount))return {kind:'tile',tile:input}
 }
 return null
}
export function applyTool(doc,toolInput,cellIndex){
 if(!doc||!Array.isArray(doc.cells)||!Array.isArray(doc.tiles))return false
 if(!Number.isInteger(cellIndex)||cellIndex<0||cellIndex>=doc.cells.length)return false
 const tool=resolveTool(toolInput,doc.tiles.length)
 if(!tool)return false
 if(tool.kind==='tile'){
  if((tool.tile===2||tool.tile===3)&&(cellIndex===doc.start||cellIndex===doc.npc))return false
  if(doc.cells[cellIndex]===tool.tile)return false
  doc.cells[cellIndex]=tool.tile
  return true
 }
 if(tool.kind==='spawn'){
  if(!walk(doc,cellIndex)||cellIndex===doc.npc||doc.start===cellIndex)return false
  doc.start=cellIndex
  return true
 }
 if(tool.kind==='npc'){
  if(!walk(doc,cellIndex)||cellIndex===doc.start||doc.npc===cellIndex)return false
  doc.npc=cellIndex
  return true
 }
 return false
}

