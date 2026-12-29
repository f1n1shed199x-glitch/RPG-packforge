import {stripTypeScriptTypes} from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {valid} from './model.js'
const base=path.dirname(fileURLToPath(import.meta.url))
const idOK=s=>/^[a-f0-9-]{36}$/.test(s)
export function serve(root,port=0){
 fs.mkdirSync(root,{recursive:true})
 const versions=id=>fs.readdirSync(path.join(root,id)).filter(x=>/^\d+\.json$/.test(x)).map(x=>parseInt(x)).sort((a,b)=>b-a)
 const get=(id,rev)=>JSON.parse(fs.readFileSync(path.join(root,id,rev+'.json'),'utf8'))
 const server=http.createServer(async(req,res)=>{
 const reply=(data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))}
 try{
 const host='127.0.0.1:'+server.address().port
 if(req.headers.host!==host||req.headers.origin&&req.headers.origin!=='http://'+host)return reply('来源错误',403)
 const url=req.url
 const lib={'/decoder.js':'decoder.ts','/xnb.js':'node_modules/xnb/dist/xnb.module.js','/zip.js':'node_modules/jszip/dist/jszip.min.js'}
 if(Object.hasOwn(lib,url)){
 let src=fs.readFileSync(path.join(base,lib[url]),'utf8')
 if(url==='/decoder.js')src=stripTypeScriptTypes(src,{mode:'transform'})
 res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});return res.end(src)
 }
 if(['/','/app.js','/model.js','/style.css'].includes(url)){
 const file=url==='/'?'index.html':url.slice(1)
 const content=fs.readFileSync(path.join(base,file))
 res.writeHead(200,{'Content-Type':({'html':'text/html','css':'text/css','js':'text/javascript'})[file.split('.')[1]]+'; charset=utf-8','Cache-Control':'no-store'})
 return res.end(content)
 }
 if(url!=='/projects')return reply('无此页面',404)
 if(req.method==='GET')return reply(fs.readdirSync(root).filter(idOK).flatMap(id=>{
 const [rev]=versions(id)
 if(!rev)return []
 try{return [{id,rev,name:get(id,rev).name}]}catch{return [{id,rev,name:'版本损坏，请恢复上一版'}]}
 }))
 if(req.method!=='POST'||req.headers['content-type']!=='application/json')return reply('请求类型错误',400)
 let raw=''
 req.setEncoding('utf8')
 for await(const chunk of req){raw+=chunk;if(raw.length>4000000)return reply('内容过大',413)}
 const {id,rev,data,read}=JSON.parse(raw)
 if(id!==undefined&&!idOK(id))return reply('无效编号',400)
 const list=id?versions(id):[], current=list[0]||0
 if(read)return reply({id,rev:current,data:get(id,list.includes(read)?read:current),versions:list})
 if(!valid(data))return reply('检查名称、台词与落点，出生点和角色须分开且可通行',422)
 if(rev!==current)return reply('其他窗口已保存更新，请导出草稿后重新打开',409)
 const key=id??randomUUID(),dir=path.join(root,key)
 if(!id)fs.mkdirSync(dir)
 const tmp=path.join(dir,randomUUID()+'.tmp')
 fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',flush:true})
 fs.renameSync(tmp,path.join(dir,(current+1)+'.json'))
 reply({id:key,rev:current+1,data,versions:[current+1,...list]})
 }catch{reply('读写失败，请检查工程文件与磁盘空间',500)}
 })
 return server.listen(port,'127.0.0.1')
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const server=serve(path.join(base,'projects'),4178)
 server.on('listening',()=>{
 const url='http://127.0.0.1:4178'
 console.log(url)
 if(process.argv.includes('--open'))spawn('explorer.exe',[url])
 })
}

