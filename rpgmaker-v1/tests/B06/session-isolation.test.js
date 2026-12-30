import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { create } from '../../model.js'
import { migrateV1 } from '../../src/core/migrate.js'
import { validateDocument } from '../../src/core/schema.js'
import {
  createEditorSession,
  applyEditableField,
  validateAnyProjectDoc,
  describeV2ReadOnlySummary
} from '../../src/ui/session.js'
import {
  withBrowserSession,
  makeSyntheticPngBuffer,
  makeSyntheticTextureXnbBuffer
} from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

function makeRichV2Bundle() {
  const v1 = create('渡口初版', true)
  const migrated = migrateV1(v1)
  assert.equal(migrated.ok, true)
  const doc = migrated.document
  doc.characters[0].aliases = ['阿舟']
  doc.characters[0].hiddenSecret = '只读私密字段不得丢失'
  doc.characters[0].relationships = [{ targetId: 'char_v1_npc_1', label: '自省' }]
  doc.events.push({
    id: 'evt_ferry_01',
    title: '渡口初遇',
    kind: 'history',
    time: { raw: '三月初', type: 'exact' },
    participants: ['char_v1_npc_1'],
    mapId: 'map_v1_main',
    causes: [],
    effects: [],
    evidence: []
  })
  const chapterBytes = Buffer.from('第一章：苇岸渡口。\n', 'utf8')
  const chapterHash = crypto.createHash('sha256').update(chapterBytes).digest('hex')
  const objects = new Map(migrated.objects)
  objects.set(chapterHash, chapterBytes)
  doc.sources.push({
    id: 'src_chap_1',
    revision: 1,
    hash: chapterHash,
    title: '第一章',
    encoding: 'utf-8'
  })
  doc.activities.push({ id: 'act_1', kind: 'note', text: '保留活动记录' })
  doc.extensions.customMeta = { keep: true, nested: [1, 2, 3], tag: 'v2-only' }
  assert.equal(validateDocument(doc).ok, true)
  return { doc, objects }
}

test('B06-1 会话模块单元测试：任务令牌、保存中编辑保脏、保存不清空撤销栈、跨工程撤销清空与 v2 无损编辑', () => {
  const session = createEditorSession(create('初始', true))
  session.openProject({ id: '11111111-1111-1111-1111-111111111111', rev: 1, headRev: 1, loadedRev: 1, versions: [1], data: create('工程A', true) })
  assert.equal(session.isDirty(), false)
  assert.equal(session.getSnapshot().canUndo, false)

  // 编辑一次 -> dirty=true，可撤销
  const before1 = structuredClone(session.state.doc)
  session.recordMutation(before1, applyEditableField(before1, 'name', '工程A-一改'))
  assert.equal(session.isDirty(), true)
  assert.equal(session.getSnapshot().canUndo, true)

  // 发起保存，并在保存返回前继续编辑
  const saveJob = session.beginSave()
  assert.equal(saveJob.payload.data.name, '工程A-一改')
  const before2 = structuredClone(session.state.doc)
  session.recordMutation(before2, applyEditableField(before2, 'name', '工程A-二改'))

  // 保存响应返回：不得覆盖二改，不得清除脏标记，也不得清空当前工程撤销栈
  const outcome = session.completeSave(saveJob.token, {
    id: '11111111-1111-1111-1111-111111111111',
    rev: 2,
    headRev: 2,
    loadedRev: 2,
    versions: [2, 1],
    data: saveJob.payload.data
  })
  assert.equal(outcome.applied, true)
  assert.equal(outcome.stillDirty, true)
  assert.equal(session.isDirty(), true)
  assert.equal(session.state.doc.name, '工程A-二改')
  assert.equal(session.getSnapshot().canUndo, true, '保存成功不能顺手清空当前工程撤销栈')

  // 挂起一个异步任务后切换到工程 B -> 旧任务立即失效且不可应用，撤销栈清空不能跨项目
  const jobA = session.beginJob('asset-import')
  assert.equal(session.canApplyJob(jobA.token), true)
  session.openProject({ id: '22222222-2222-2222-2222-222222222222', rev: 1, headRev: 1, loadedRev: 1, versions: [1], data: create('工程B', true) })
  assert.equal(jobA.signal.aborted, true)
  assert.equal(session.canApplyJob(jobA.token), false)
  assert.equal(session.undo(), false, '切换工程后撤销绝不能跨项目')
  assert.equal(session.state.doc.name, '工程B')

  // v2 只读字段无损编辑
  const { doc: richV2 } = makeRichV2Bundle()
  const editedV2 = applyEditableField(richV2, 'name', '新v2名')
  assert.equal(validateAnyProjectDoc(editedV2).ok, true)
  assert.equal(editedV2.name, '新v2名')
  assert.deepEqual(editedV2.assets, richV2.assets)
  assert.deepEqual(editedV2.maps, richV2.maps)
  assert.deepEqual(editedV2.events, richV2.events)
  assert.deepEqual(editedV2.sources, richV2.sources)
  assert.deepEqual(editedV2.activities, richV2.activities)
  assert.deepEqual(editedV2.extensions, richV2.extensions)
  assert.equal(editedV2.characters[0].hiddenSecret, '只读私密字段不得丢失')
  assert.match(describeV2ReadOnlySummary(editedV2), /只读保留字段/)
})

test('B06-2 真实浏览器：A 改名未保存切 B 取消仍在 A；三选项（取消/保存/放弃）与撤销不能跨项目', async () => {
  await withBrowserSession(async ({ page: p, url, root }) => {
    const resA = await postJson(url, { rev: 0, data: create('工程甲', true) })
    const resB = await postJson(url, { rev: 0, data: create('工程乙', true) })
    const idA = resA.body.id
    const idB = resB.body.id

    await p.goto(url)
    await p.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)

    // 先确保处于工程甲
    if ((await p.inputValue('#projects')) !== idA) {
      await p.selectOption('#projects', idA)
      await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idA)
    }
    assert.equal(await p.inputValue('#name'), '工程甲')

    // 1) A 改名未保存 -> 切 B -> 点取消 -> 仍在 A 且保留未保存草稿
    await p.fill('#name', '工程甲-未保存草稿')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('未保存'))
    await p.selectOption('#projects', idB)
    await p.waitForSelector('#switchDialog[open]')
    await p.click('#switchCancel')
    await p.waitForFunction(() => !document.querySelector('#switchDialog').open)

    assert.equal(await p.inputValue('#projects'), idA, '取消切换后必须仍在工程 A')
    assert.equal(await p.inputValue('#name'), '工程甲-未保存草稿', '取消切换后必须保留 A 草稿')
    assert.equal(await p.locator('#undo').isDisabled(), false, 'A 自身撤销栈仍可用')
    assert.deepEqual(fs.readdirSync(path.join(root, idA)), ['1.json'], '取消切换不得落盘保存')

    // 2) A 再次切 B -> 点保存并继续 -> A 落盘 v2 并切到 B
    await p.selectOption('#projects', idB)
    await p.waitForSelector('#switchDialog[open]')
    await p.click('#switchSave')
    await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idB)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    assert.equal(await p.inputValue('#name'), '工程乙')
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, idA, '2.json'), 'utf8')).name, '工程甲-未保存草稿')

    // 3) 撤销不能跨项目：刚切到 B 时撤销按钮禁用；B 编辑并撤销只能回到 B 原状，绝不出现 A 内容
    assert.equal(await p.locator('#undo').isDisabled(), true, '切到 B 后撤销按钮必须禁用，禁止撤销 A 的历史')
    await p.fill('#name', '工程乙-一次编辑')
    assert.equal(await p.locator('#undo').isDisabled(), false)
    await p.click('#undo')
    assert.equal(await p.inputValue('#name'), '工程乙')
    assert.equal(await p.locator('#undo').isDisabled(), true, 'B 撤销到底后不得跨项目弹出 A')

    // 4) B 改名未保存 -> 切 A -> 点放弃修改 -> B 磁盘仍为 v1，回到 A 且 A 撤销栈清空
    await p.fill('#name', '工程乙-准备放弃')
    await p.selectOption('#projects', idA)
    await p.waitForSelector('#switchDialog[open]')
    await p.click('#switchDiscard')
    await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idA)

    assert.equal(await p.inputValue('#name'), '工程甲-未保存草稿')
    assert.deepEqual(fs.readdirSync(path.join(root, idB)), ['1.json'], '放弃修改后 B 磁盘不得写入 v2')
    assert.equal(await p.locator('#undo').isDisabled(), true, '切回 A 后不得撤销 B 的编辑')
  })
})

test('B06-3 真实浏览器：B 延迟导图（XNB 网络延迟 + PNG 解码延迟）时切 A，延迟响应绝不能写入 A', async () => {
  await withBrowserSession(async ({ page: p, url }) => {
    const resA = await postJson(url, { rev: 0, data: create('渡口甲', true) })
    const resB = await postJson(url, { rev: 0, data: create('渡口乙', true) })
    const idA = resA.body.id
    const idB = resB.body.id

    await p.goto(url)
    await p.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)

    // 先切换到工程 B
    if ((await p.inputValue('#projects')) !== idB) {
      await p.selectOption('#projects', idB)
      await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idB)
    }
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 子用例 A：拦截 /decoder.js 模拟 B 导入 XNB 延迟，期间切到 A，再放行 /decoder.js
    let releaseDecoder
    const decoderGate = new Promise(resolve => { releaseDecoder = resolve })
    let decoderHitResolve
    const decoderHit = new Promise(resolve => { decoderHitResolve = resolve })
    let xnbDownloadTriggered = false
    p.on('download', () => { xnbDownloadTriggered = true })

    await p.route('**/decoder.js', async route => {
      decoderHitResolve()
      await decoderGate
      await route.continue()
    })

    await p.selectOption('#size', '16')
    const xnbBytes = makeSyntheticTextureXnbBuffer(16, 16)
    await p.setInputFiles('#asset', { name: 'delayed.xnb', mimeType: 'application/octet-stream', buffer: xnbBytes })
    await decoderHit

    // B 导图进行中，直接切到 A
    await p.selectOption('#projects', idA)
    await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idA)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 放行 B 的延迟 /decoder.js 响应
    releaseDecoder()
    await p.waitForTimeout(350)
    await p.unroute('**/decoder.js')

    assert.equal(await p.inputValue('#projects'), idA)
    assert.equal(await p.inputValue('#name'), '渡口甲')
    assert.equal(await p.locator('#custom img').count(), 0, 'B 的延迟 XNB 导图响应绝不能写入 A 的图块库')
    assert.equal((await p.textContent('#status')).includes('已保存 · v1'), true, 'B 的延迟响应绝不能污染 A 的保存状态')
    assert.equal(await p.locator('#undo').isDisabled(), true)
    assert.equal(xnbDownloadTriggered, false, '切走后 B 的过期任务不得继续触发下载')

    // 子用例 B：模拟 B 导入 PNG 时 createImageBitmap 延迟，期间切到 A，再放行解码
    await p.selectOption('#projects', idB)
    await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idB)

    await p.evaluate(() => {
      const orig = window.createImageBitmap.bind(window)
      window.__pngGateHit = false
      window.__releasePngDecode = null
      window.createImageBitmap = async (...args) => {
        window.__pngGateHit = true
        await new Promise(resolve => { window.__releasePngDecode = resolve })
        window.createImageBitmap = orig
        return orig(...args)
      }
    })

    const rgba = new Uint8Array(32 * 32 * 4).fill(200)
    const pngBuf = makeSyntheticPngBuffer(32, 32, rgba)
    await p.selectOption('#size', '32')
    await p.setInputFiles('#asset', { name: 'delayed.png', mimeType: 'image/png', buffer: pngBuf })
    await p.waitForFunction(() => window.__pngGateHit === true)

    // 切换到 A
    await p.selectOption('#projects', idA)
    await p.waitForFunction(expected => document.querySelector('#projects').value === expected, idA)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 放行 B 的 PNG 解码
    await p.evaluate(() => window.__releasePngDecode && window.__releasePngDecode())
    await p.waitForTimeout(250)

    assert.equal(await p.locator('#custom img').count(), 0, 'B 的延迟 PNG 导图响应绝不能写入 A')
    assert.equal((await p.textContent('#status')).includes('已保存 · v1'), true)
    assert.equal(await p.locator('#undo').isDisabled(), true)
  })
})

test('B06-4 真实浏览器：保存中继续编辑不被旧响应清掉 + 断写后显示未保存，重试成功刷新一致', async () => {
  let holdSaveV2 = true
  let saveV2EnteredResolve
  const saveV2Entered = new Promise(resolve => { saveV2EnteredResolve = resolve })
  let releaseSaveV2
  const saveV2Gate = new Promise(resolve => { releaseSaveV2 = resolve })

  const hooks = {
    async beforeWriteTemp({ kind, rev }) {
      if (holdSaveV2 && kind === 'version' && rev === 2) {
        holdSaveV2 = false
        saveV2EnteredResolve()
        await saveV2Gate
      }
    }
  }

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))
    const [proj] = await (await fetch(url + '/projects')).json()
    const id = proj.id

    // 1) 编辑为“一改”并点击保存；保存尚未返回时继续编辑为“二改”
    await p.fill('#name', '渡口-一改')
    await p.click('#save')
    await saveV2Entered

    // 保存进行中继续编辑 -> 输入框不得被全局锁死
    await p.fill('#name', '渡口-二改')
    releaseSaveV2()

    // 旧响应（v2）返回后，必须保留“二改”且仍提示未保存
    await p.waitForFunction(() => {
      const s = document.querySelector('#status').textContent
      return s.includes('v2') && s.includes('未保存')
    })
    assert.equal(await p.inputValue('#name'), '渡口-二改', '保存中继续编辑绝不能被旧响应覆盖')
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '2.json'), 'utf8')).name, '渡口-一改')

    // 再次保存 -> 将“二改”保存为 v3
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '3.json'), 'utf8')).name, '渡口-二改')

    // 2) 断写（模拟网络断开）-> 显示未保存，不得落盘 v4；恢复后重试保存成功，刷新重开一致
    await p.fill('#name', '断写重试一致版')
    await p.route('**/projects', route => {
      if (route.request().method() === 'POST') return route.abort('failed')
      return route.continue()
    })

    await p.click('#save')
    await p.waitForFunction(() => {
      const s = document.querySelector('#status').textContent
      return s.includes('未保存') && s.includes('网络断开')
    })
    assert.equal((await p.textContent('#status')).startsWith('已保存'), false)
    assert.equal(fs.existsSync(path.join(root, id, '4.json')), false)

    // 恢复连接并重试保存
    await p.unroute('**/projects')
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '4.json'), 'utf8')).name, '断写重试一致版')

    // 刷新页面确认落盘一致
    await p.reload()
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    assert.equal(await p.inputValue('#name'), '断写重试一致版')
  }, { serverOptions: { hooks } })
})

test('B06-5 真实浏览器：加载与重存 v2 工程必须只读保留所有未支持字段（零丢字段），同时保留旧 v1 备份入口', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  await withBrowserSession(async ({ page: p, url, root }) => {
    const { doc: richV2, objects } = makeRichV2Bundle()
    // 严格遵守 B05 数据完整性：先创建空 v2 骨架，上传全部引用素材对象，再保存 richV2
    const seed = await postJson(url, {
      rev: 0,
      data: {
        format: 2,
        name: richV2.name,
        assets: [],
        maps: [],
        characters: [],
        events: [],
        sources: [],
        activities: [],
        extensions: {}
      }
    })
    assert.equal(seed.status, 200)
    const idV2 = seed.body.id
    for (const [sha256, bytes] of objects.entries()) {
      const up = await fetch(`${url}/projects/${idV2}/objects/${sha256}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes
      })
      assert.equal(up.status, 200)
    }
    const savedRich = await postJson(url, { id: idV2, rev: 1, data: richV2 })
    assert.equal(savedRich.status, 200)

    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    // 验证界面识别 v2 并展示只读保留提示，且禁用了旧 v1 专属画笔/试玩按钮
    assert.equal(await p.locator('#v2Notice').isVisible(), true)
    assert.match(await p.textContent('#v2Notice'), /工程 v2 · 只读保留字段/)
    assert.equal(await p.locator('#bundle').isDisabled(), true)
    assert.equal(await p.locator('#play').isDisabled(), true)
    assert.equal(await p.inputValue('#name'), '渡口初版')
    assert.equal(await p.inputValue('#actor'), richV2.characters[0].name)

    // 编辑当前界面支持的 v2 字段（世界名与角色名）并保存为 v3
    await p.fill('#name', '渡口v2已改名')
    await p.fill('#actor', '老渡夫')
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))

    // 直接从磁盘读取 2.json 与 3.json，验证所有未支持字段逐项无损保留
    const v2Disk = JSON.parse(fs.readFileSync(path.join(root, idV2, '2.json'), 'utf8'))
    const v3Disk = JSON.parse(fs.readFileSync(path.join(root, idV2, '3.json'), 'utf8'))
    assert.equal(v3Disk.format, 2)
    assert.equal(v3Disk.name, '渡口v2已改名')
    assert.equal(v3Disk.characters[0].name, '老渡夫')
    assert.deepEqual(v3Disk.assets, v2Disk.assets)
    assert.deepEqual(v3Disk.maps, v2Disk.maps)
    assert.deepEqual(v3Disk.events, v2Disk.events)
    assert.deepEqual(v3Disk.sources, v2Disk.sources)
    assert.deepEqual(v3Disk.activities, v2Disk.activities)
    assert.deepEqual(v3Disk.extensions, v2Disk.extensions)
    assert.deepEqual(v3Disk.characters[0].aliases, v2Disk.characters[0].aliases)
    assert.equal(v3Disk.characters[0].hiddenSecret, v2Disk.characters[0].hiddenSecret)
    assert.deepEqual(v3Disk.characters[0].relationships, v2Disk.characters[0].relationships)

    // 验证“工程备份”导出完整 v2 JSON 无丢字段
    const waitExport = p.waitForEvent('download')
    await p.click('#exportBtn')
    const exportedV2 = JSON.parse(fs.readFileSync(await (await waitExport).path(), 'utf8'))
    assert.deepEqual(exportedV2, v3Disk)

    // 验证无人物的纯 v2 工程：角色/台词只读且重存不会伪造人物数组
    const emptyCharsV2 = {
      format: 2,
      name: '纯扩展v2',
      assets: [],
      maps: [],
      characters: [],
      events: [],
      sources: [],
      activities: [],
      extensions: { customFlag: 'untouched' }
    }
    const createdEmpty = await postJson(url, { rev: 0, data: emptyCharsV2 })
    assert.equal(createdEmpty.status, 200)
    await p.reload()
    await p.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)
    await p.selectOption('#projects', createdEmpty.body.id)
    await p.waitForFunction(() => document.querySelector('#name').value === '纯扩展v2')
    assert.equal(await p.locator('#actor').evaluate(el => el.readOnly), true)
    assert.equal(await p.locator('#line').evaluate(el => el.readOnly), true)
    await p.fill('#name', '纯扩展v2-改名')
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    const emptySaved = JSON.parse(fs.readFileSync(path.join(root, createdEmpty.body.id, '2.json'), 'utf8'))
    assert.deepEqual(emptySaved.characters, [])
    assert.deepEqual(emptySaved.extensions, { customFlag: 'untouched' })

    // 验证保留旧 v1 备份导入入口：通过 #file 导入旧 format 1 JSON 创建新工程，并等待切换完成
    const legacyBackup = create('旧备份世界', true)
    await p.setInputFiles('#file', {
      name: 'legacy-v1.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(legacyBackup), 'utf8')
    })
    await p.waitForFunction(() =>
      document.querySelector('#name').value === '旧备份世界' &&
      document.querySelector('#status').textContent.includes('已保存 · v1') &&
      document.querySelectorAll('#projects option').length === 3
    )
    assert.equal(await p.locator('#v2Notice').isVisible(), false)
    assert.equal(await p.locator('#bundle').isDisabled(), false)
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})
