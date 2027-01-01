// Run from rpgmaker-v1 with node tests/perf/measure.mjs <output.json>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { withBrowserSession } from '../helpers/browser.js'
import { mapWorkload } from './maps.js'
import { buildAssetReleasePackPlan } from '../../src/export/assets.js'

const output = process.argv[2]
if (!output) throw new Error('请提供独立报告文件路径')

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) }
}

await withBrowserSession(async ({ page, url, browser }) => {
  const { doc, hash, bytes } = mapWorkload()
  const send = async payload => {
    const res = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const { id } = await send({ rev: 0, data: { ...doc, maps: [], assets: [] } })
  const put = await fetch(url + '/projects/' + id + '/objects/' + hash, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes
  })
  assert.equal(put.status, 200)
  await send({ id, rev: 1, data: doc })
  const cdp = await page.context().newCDPSession(page)
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage')
    return (await cdp.send('Runtime.getHeapUsage')).usedSize
  }
  await page.addInitScript(() => {
    window.tasks = []
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) window.tasks.push(entry.duration)
    }).observe({ type: 'longtask', buffered: true })
    window.afterFrame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now()))))
    document.addEventListener('pointerdown', e => {
      if (e.target.id === 'map') window.started = performance.now()
    }, true)
    document.addEventListener('pointerup', e => {
      if (e.target.id === 'map') window.drag = window.afterFrame().then(end => end - window.started)
    }, true)
  })
  const rounds = []
  for (let round = 0; round <= 5; round++) {
    if (round === 0) await page.goto(url)
    else await page.reload()
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true' &&
      document.querySelector('#status').textContent.includes('已保存'))
    const load = await page.evaluate(() => window.afterFrame())
    // Alternate frames so that every measured stroke changes the same 21 cells.
    await page.click(round % 2 ? '[data-frame="frame_2"]' : '[data-frame="frame_0"]')
    await page.selectOption('#vpZoomSelect', '1')
    const box = await page.locator('#map').boundingBox()
    const x = box.x + box.width / 2 - 156, y = box.y + box.height / 2 + 4
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 320, y, { steps: 20 })
    await page.mouse.up()
    const drag = await page.evaluate(() => window.drag)
    assert.equal(await page.getAttribute('#map', 'data-undo-count'), '1')
    const undo = await page.evaluate(async () => {
      const start = performance.now()
      document.querySelector('#undo').click()
      return (await window.afterFrame()) - start
    })
    assert.equal(await page.getAttribute('#map', 'data-undo-count'), '0')
    const change = await page.evaluate(async () => {
      const select = document.querySelector('#v2MapSelect')
      const start = performance.now()
      select.value = 'map_1'
      select.dispatchEvent(new Event('change'))
      return (await window.afterFrame()) - start
    })
    await page.selectOption('#v2MapSelect', 'map_0')
    await page.click('#redo')
    const save = await page.evaluate(async () => {
      const start = performance.now()
      const status = document.querySelector('#status')
      const finished = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (status.textContent.includes('已保存 · v') || status.textContent.includes('未保存 ·')) {
            observer.disconnect()
            resolve(status.textContent)
          }
        })
        observer.observe(status, { childList: true, subtree: true })
      })
      document.querySelector('#save').click()
      const text = await finished
      if (!text.includes('已保存 · v')) throw new Error(text)
      return performance.now() - start
    })
    const tasks = await page.evaluate(() => window.tasks.slice())
    const result = {
      load, drag, undo, change, save, heap: await heap(), longTasks: tasks.length,
      longestTask: Math.max(0, ...tasks)
    }
    console.log(JSON.stringify({ round, ...result }))
    if (round) rounds.push(result)
  }
  const cache = []
  for (let i = 0; i < 10; i++) {
    await page.selectOption('#v2MapSelect', 'map_1')
    await page.selectOption('#v2MapSelect', 'map_0')
    cache.push({ entries: Number(await page.getAttribute('#map', 'data-cache-size')), heap: await heap() })
  }
  assert.ok(cache.every(c => c.entries > 0 && c.entries <= 64))
  const final = (await send({ id, read: true })).data
  const plan = await buildAssetReleasePackPlan(final, new Map([['atlas', bytes]]), {
    selectedMapIds: final.maps.map(m => m.id)
  })
  assert.ok(plan.ok)
  const hashes = plan.manifest.files.filter(f => f.path.startsWith('maps/')).map(f => [f.path, f.sha256])
  const result = {
    browser: browser.version(), node: process.version, viewport: page.viewportSize(), maps: 30, layers: 90,
    rounds, cache, hashes, summary: Object.fromEntries(Object.keys(rounds[0]).map(key => [key, stats(rounds.map(r => r[key]))]))
  }
  fs.writeFileSync(output, JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result.summary))
}, { timeout: 120000 })