import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import JSZip from 'jszip'
import { W, H } from '../../model.js'
import { withBrowserSession } from '../helpers/browser.js'

test('B01 回归：首格自定义图块 8→3→8→8→8→8 且可通行格不搬 NPC', async () => {
  await withBrowserSession(async ({ page: p, url, root }) => {
    const readBackup = async () => {
      const wait = p.waitForEvent('download')
      await p.click('#exportBtn')
      return JSON.parse(fs.readFileSync(await (await wait).path(), 'utf8'))
    }
    const clickCell = async (cx, cy) => {
      const rect = await p.locator('#map').boundingBox()
      assert.ok(rect && rect.width > 0 && rect.height > 0)
      await p.locator('#map').click({
        position: { x: (cx + 0.5) * (rect.width / W), y: (cy + 0.5) * (rect.height / H) }
      })
    }

    await p.goto(url)
    await p.waitForSelector('#projects option', { state: 'attached' })

    const init = await readBackup()
    assert.equal(init.cells[0], 3)
    assert.equal(init.start, 148)
    assert.equal(init.npc, 152)

    // 取消像素精修不应改动图块
    await p.click('#edit'); await p.click('#pad'); await p.click('#dismiss')
    assert.equal((await readBackup()).tiles.length, 0)

    // 新增图块 8 并点首格
    await p.click('#edit'); await p.click('#pad'); await p.click('#apply')
    await p.waitForSelector('#custom button.active')
    await clickCell(0, 0)
    const afterPaint = await readBackup()
    assert.equal(afterPaint.cells[0], 8)
    assert.equal(afterPaint.npc, 152)
    assert.equal(afterPaint.start, 148)

    await p.click('#undo')
    assert.equal((await readBackup()).cells[0], 3)

    await p.click('#redo')
    assert.equal((await readBackup()).cells[0], 8)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('v2'))
    const [proj] = await (await fetch(url + '/projects')).json()
    const v2Disk = JSON.parse(fs.readFileSync(path.join(root, proj.id, '2.json'), 'utf8'))
    assert.equal(v2Disk.cells[0], 8)
    assert.equal(v2Disk.npc, 152)
    assert.equal(v2Disk.start, 148)

    await p.reload()
    await p.waitForSelector('#custom img')
    assert.equal((await readBackup()).cells[0], 8)

    const waitZip = p.waitForEvent('download')
    await p.click('#bundle')
    const zip = await JSZip.loadAsync(fs.readFileSync(await (await waitZip).path()))
    const mapJson = JSON.parse(await zip.file('map.json').async('string'))
    const charJson = JSON.parse(await zip.file('characters.json').async('string'))
    assert.equal(mapJson.tiles[0], 8)
    assert.equal(mapJson.spawn, 148)
    assert.equal(charJson[0].cell, 152)

    // 再点可走草地格 (1,1)=21，确保不会搬 NPC
    await p.click('#custom button')
    await clickCell(1, 1)
    const afterWalkable = await readBackup()
    assert.equal(afterWalkable.cells[21], 8)
    assert.equal(afterWalkable.npc, 152)
    assert.equal(afterWalkable.start, 148)
  })
})
