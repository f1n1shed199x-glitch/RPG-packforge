import {serve} from './server.js'
import {create} from './model.js'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import JSZip from 'jszip'
import {createRequire} from 'node:module'
const {chromium}=createRequire(import.meta.url)(process.env.PW_CORE||path.join(os.tmpdir(),'rpg-audit-01a2c0dd/node_modules/playwright-core'))
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pf-check-'))
const server=serve(root)
await new Promise(r=>server.once('listening',r))
const b=await chromium.launch({channel:'chrome'})
try{
const url='http://127.0.0.1:'+server.address().port
const p=await b.newPage()
p.setDefaultTimeout(4500)
p.on('pageerror',e=>console.log('ERROR',e.message))
await p.goto(url)
await p.waitForSelector('#projects option',{state:'attached'})
const click=s=>p.click('#'+s)
await click('edit');await click('pad');await click('apply')
await p.locator('#map').click({position:{x:10,y:10}})
await click('undo');await click('redo');await click('save')
await p.waitForFunction(()=>document.querySelector('#status').textContent.includes('v2'))
await p.reload();await p.waitForSelector('#custom img')
const post=data=>fetch(url+'/projects',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
const [info]=await (await fetch(url+'/projects')).json()
assert.equal((await post({id:info.id,rev:1,data:create('old')})).status,409)
console.log('save reload conflict OK')
const getFile=async id=>{const wait=p.waitForEvent('download');await click(id);return fs.readFileSync(await (await wait).path())}
const zip=await JSZip.loadAsync(await getFile('bundle'))
assert.equal(JSON.parse(await zip.file('map.json').async('string')).tiles[0],8)
assert.equal(JSON.parse(await zip.file('manifest.json').async('string')).count,9)
assert.equal((await zip.file('atlas.png').async('nodebuffer')).readUInt32BE(16),256)
console.log('pixel paint ZIP OK')
await p.selectOption('#size','32')
await p.setInputFiles('#asset',{name:'图.png',mimeType:'image/png',buffer:await zip.file('atlas.png').async('nodebuffer')})
await p.waitForFunction(()=>document.querySelectorAll('#custom img').length===17)
console.log('PNG split OK')
await p.evaluate(()=>import('/decoder.js').then(()=>true))
const reader='Microsoft.Xna.Framework.Content.Texture2DReader'
const bytes=Buffer.concat([Buffer.from('XNBw'),Buffer.from([5,0,0,0,0,0,1,reader.length]),Buffer.from(reader),Buffer.alloc(5),Buffer.from([1]),Buffer.from(new Uint32Array([0,16,16,1,1024]).buffer),Buffer.alloc(1024,255)])
bytes.writeUInt32LE(bytes.length,6)
const pending=p.waitForEvent('download')
await p.selectOption('#size','16')
await p.setInputFiles('#asset',{name:'sample.xnb',mimeType:'application/octet-stream',buffer:bytes})
await p.waitForTimeout(350)
console.log(await p.textContent('#status'))
const png=fs.readFileSync(await (await pending).path())
assert.equal(png.readUInt32BE(16),16)
console.log('XNB texture OK')
}finally{await b.close();server.close()}
