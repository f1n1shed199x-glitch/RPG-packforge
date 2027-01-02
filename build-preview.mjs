import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'

const output = 'dist/rpgmaker-v1'
mkdirSync(output, { recursive: true })
const runtime = [
  'index.html', 'style.css', 'app.js', 'model.js', 'checks.js',
  'decoder.ts', 'server.js', 'src'
]
for (const name of runtime) {
  cpSync(path.join('rpgmaker-v1', name), path.join(output, name), { recursive: true })
}
const bridge = readFileSync('server.ts', 'utf8')
writeFileSync('dist/server.js', stripTypeScriptTypes(bridge))
