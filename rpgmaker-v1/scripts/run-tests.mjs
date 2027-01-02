import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const allSuites = ['unit', 'storage', 'convert', 'browser', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09', 'X01', 'X02', 'X03', 'X04', 'X05', 'N01', 'N02', 'N03', 'N04', 'N05', 'N06', 'N07', 'T01', 'T02', 'T03', 'R01', 'R02', 'R03', 'R04']
const requested = process.argv.slice(2)
const suites = requested.length ? requested : allSuites

const files = []
for (const suite of suites) {
  const dir = path.join(root, 'tests', suite)
  if (!fs.existsSync(dir)) {
    console.error(`[test] 未找到测试套件目录: tests/${suite}`)
    process.exit(1)
  }
  const matched = fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.test.js'))
    .sort()
    .map(f => path.join(dir, f))
  if (!matched.length) {
    console.error(`[test] 测试套件为空: tests/${suite}`)
    process.exit(1)
  }
  files.push(...matched)
}

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
})

process.exit(result.status ?? 1)
