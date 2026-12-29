import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const progressFile = path.join(root, '开发任务书', '03_进度.md')

function loadWhitelist() {
  const text = fs.readFileSync(progressFile, 'utf8')
  const ids = new Set()
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\|\[([A-Z]\d{2})\s/)
    if (m) ids.add(m[1])
  }
  return ids
}

const rawArgs = process.argv.slice(2).filter(arg => arg !== '--')
const taskId = rawArgs[0]?.trim()
const whitelist = loadWhitelist()

if (!taskId) {
  console.error('[test:task] 请提供工单编号，例如: npm run test:task -- B02')
  process.exit(2)
}

if (!whitelist.has(taskId)) {
  console.error(`[test:task] 工单编号不在白名单中: ${taskId}（有效编号共 ${whitelist.size} 个）`)
  process.exit(2)
}

const taskDir = path.join(root, 'tests', taskId)
if (!fs.existsSync(taskDir)) {
  console.error(`[test:task] 未找到工单 ${taskId} 对应的测试目录: tests/${taskId}`)
  process.exit(1)
}

const testFiles = fs
  .readdirSync(taskDir)
  .filter(f => f.endsWith('.test.js'))
  .sort()
  .map(f => path.join(taskDir, f))

if (!testFiles.length) {
  console.error(`[test:task] 工单 ${taskId} 下未找到任何 *.test.js 测试文件`)
  process.exit(1)
}

console.log(`[test:task] 运行工单 ${taskId}，共 ${testFiles.length} 个测试文件`)
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...testFiles], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
})

process.exit(result.status ?? 1)
