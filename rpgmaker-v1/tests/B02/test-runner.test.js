import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadPlaywrightCore, launchBrowser, withBrowserSession } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('checks.js 与测试辅助代码已移除固定临时路径，默认使用开发依赖 playwright-core', () => {
  const checksSrc = fs.readFileSync(path.join(projectRoot, 'checks.js'), 'utf8')
  assert.equal(checksSrc.includes('rpg-audit-01a2c0dd'), false, 'checks.js 不应保留硬编码临时路径')
  const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  assert.ok(pkg.devDependencies?.['playwright-core'], 'package.json 应将 playwright-core 列入 devDependencies')

  const prev = process.env.PW_CORE
  delete process.env.PW_CORE
  try {
    const pw = loadPlaywrightCore()
    assert.equal(typeof pw.chromium?.launch, 'function')
  } finally {
    if (prev !== undefined) process.env.PW_CORE = prev
  }
})

test('PW_CORE 显式覆盖生效且无效路径明确报错', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-pw-override-'))
  const fakeMod = path.join(tmpDir, 'index.cjs')
  fs.writeFileSync(fakeMod, 'module.exports = { __sentinel: "custom-pw-core" };')
  const prev = process.env.PW_CORE
  try {
    process.env.PW_CORE = fakeMod
    assert.equal(loadPlaywrightCore().__sentinel, 'custom-pw-core')

    process.env.PW_CORE = path.join(tmpDir, 'missing-module.cjs')
    assert.throws(() => loadPlaywrightCore(), err => err.code === 'ERR_PW_CORE_LOAD' && err.message.includes('[阻塞]'))
  } finally {
    if (prev === undefined) delete process.env.PW_CORE
    else process.env.PW_CORE = prev
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('缺少 Chrome/Chromium 时明确报阻塞（ERR_BROWSER_MISSING）', async () => {
  await assert.rejects(
    () => launchBrowser({ disableChannelChrome: true, fallbackPaths: ['/nonexistent/chrome-bin'] }),
    err => err.code === 'ERR_BROWSER_MISSING' && err.message.includes('[阻塞]')
  )

  await assert.rejects(
    () => launchBrowser({ executablePath: '/nonexistent/explicit-chrome' }),
    err => err.code === 'ERR_BROWSER_MISSING' && err.message.includes('[阻塞]')
  )
})

test('浏览器内出现未捕获 pageerror 时测试必须判定失败并清理临时目录', async () => {
  let capturedRoot = null
  await assert.rejects(
    () =>
      withBrowserSession(async ({ page, url, root }) => {
        capturedRoot = root
        await page.goto(url)
        await page.evaluate(() => {
          setTimeout(() => {
            throw new Error('simulated-pageerror-for-b02')
          }, 0)
        })
        await page.waitForTimeout(80)
      }),
    err => err.message.includes('pageerror') && err.message.includes('simulated-pageerror-for-b02')
  )
  assert.ok(capturedRoot, '应已创建临时目录')
  assert.equal(fs.existsSync(capturedRoot), false, '失败后应清理临时目录')
})

test('test:task 编号白名单与缺用例非零退出校验', t => {
  const runner = path.join(projectRoot, 'scripts', 'run-task-test.mjs')

  const missingArg = spawnSync(process.execPath, [runner], { cwd: projectRoot, encoding: 'utf8' })
  assert.notEqual(missingArg.status, 0)

  const invalidId = spawnSync(process.execPath, [runner, 'Z99'], { cwd: projectRoot, encoding: 'utf8' })
  assert.notEqual(invalidId.status, 0)
  assert.match(invalidId.stderr, /白名单/)

  // Run the real run-task-test.mjs in an isolated temp workspace copy (with 03_进度.md whitelist
  // but without tests/R04) so the missing-suite non-zero exit path remains verified even after all 43
  // tickets have real test suites.
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b02-missing-suite-'))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))
  fs.mkdirSync(path.join(tempRoot, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(tempRoot, '开发任务书'), { recursive: true })
  fs.copyFileSync(runner, path.join(tempRoot, 'scripts', 'run-task-test.mjs'))
  fs.copyFileSync(
    path.join(projectRoot, '开发任务书', '03_进度.md'),
    path.join(tempRoot, '开发任务书', '03_进度.md')
  )
  const tempRunner = path.join(tempRoot, 'scripts', 'run-task-test.mjs')

  const missingDirRes = spawnSync(process.execPath, [tempRunner, 'R04'], { cwd: tempRoot, encoding: 'utf8' })
  assert.notEqual(missingDirRes.status, 0)
  assert.match(missingDirRes.stderr, /未找到/)

  fs.mkdirSync(path.join(tempRoot, 'tests', 'R04'), { recursive: true })
  const emptyDirRes = spawnSync(process.execPath, [tempRunner, 'R04'], { cwd: tempRoot, encoding: 'utf8' })
  assert.notEqual(emptyDirRes.status, 0)
  assert.match(emptyDirRes.stderr, /未找到/)
})
