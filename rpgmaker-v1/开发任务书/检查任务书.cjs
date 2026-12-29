const fs=require("fs"),path=require("path"),assert=require("assert/strict"),dir="开发任务书",read=f=>fs.readFileSync(path.join(dir,f),"utf8");
const files=fs.readdirSync(dir,{recursive:true}).filter(f=>f.endsWith(".md"))
const seen=new Set(),old=new Set(),index=read("03_进度.md")
for(const row of index.split("\n").filter(x=>x.startsWith("|["))){
const [,link,deps,source]=row.split("|"),id=link.slice(1,4),s=read("工单/"+id+".md")
assert(!seen.has(id)&&s.startsWith("# "+id)&&s.includes("前置 "+deps+"。")&&s.includes("对应旧清单 "+source))
for(const dep of deps.split(" "))assert(dep==="无"||seen.has(dep),dep)
source.split(" ").forEach(x=>old.add(x));seen.add(id)
}
assert.equal(seen.size,43)
let links=0
for(const f of files){const s=read(f);assert(!s.includes("�"));for(const [,to] of s.matchAll(/\]\(([^)]+\.md)\)/g)){assert(fs.existsSync(path.resolve(dir,path.dirname(f),to)),to);links++}}
const req=[...fs.readFileSync("新版详细任务清单.md","utf8").matchAll(/^- \[ \] (\d+\.\d+)/gm)].map(m=>m[1])
assert(req.length>20);assert.deepEqual(req.filter(x=>!old.has(x)),[])
console.log({cards:seen.size,original:req.length,links,files:files.length})