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

