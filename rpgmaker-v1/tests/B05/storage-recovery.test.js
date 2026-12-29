import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { create } from '../../model.js'
import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { withTempServer, withBrowserSession } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const f1Dir = path.join(projectRoot, 'tests', 'fixtures', 'F1_assets')

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

test('B05-1 两个窗口同时保存 v1：按工程串行校验，仅一份 v2，另一份 409 且保留乙窗草稿', async () => {
  // 1) HTTP 并发交错测试：在首个 v2 写临时文件前注入 40ms 异步延迟，验证按工程串行锁
  let delayedOnce = false
  await withTempServer(async ({ url, root }) => {
    // 工程 A、B 同名不同 ID
    const createdA = await postJson(url, { rev: 0, data: create('同名渡口', true) })
    const createdB = await postJson(url, { rev: 0, data: create('同名渡口', true) })
    assert.equal(createdA.status, 200)
    assert.equal(createdB.status, 200)
    assert.notEqual(createdA.body.id, createdB.body.id)

    const idA = createdA.body.id
    const docWin1 = create('甲窗提交版', true)
    const docWin2 = create('乙窗提交版', true)

    const [r1, r2] = await Promise.all([
      postJson(url, { id: idA, rev: 1, data: docWin1 }),
      postJson(url, { id: idA, rev: 1, data: docWin2 })
    ])

    const statuses = [r1.status, r2.status].sort((a, b) => a - b)
    assert.deepEqual(statuses, [200, 409], '同时基于 v1 保存必须且仅允许一份 200、一份 409')

    const winner = r1.status === 200 ? r1 : r2
    const loser = r1.status === 409 ? r1 : r2
    assert.equal(winner.body.rev, 2)
    assert.equal(winner.body.headRev, 2)
    assert.equal(winner.body.loadedRev, 2)
    assert.equal(loser.body.code, 'CONFLICT')
    assert.equal(loser.body.headRev, 2)
    assert.equal(loser.body.expectedRev, 1)

    // 磁盘仅存在 1.json 与 2.json，无 3.json，无残留临时文件
    const filesA = fs.readdirSync(path.join(root, idA)).sort()
    assert.deepEqual(filesA, ['1.json', '2.json'])
    const savedV2 = JSON.parse(fs.readFileSync(path.join(root, idA, '2.json'), 'utf8'))
    assert.equal(savedV2.name, winner.body.data.name)

    // 同名工程 B 完全不受影响
    const readB = await postJson(url, { id: createdB.body.id, read: true })
    assert.equal(readB.status, 200)
    assert.equal(readB.body.headRev, 1)
    assert.equal(readB.body.data.name, '同名渡口')
  }, {
    hooks: {
      async beforeWriteTemp({ kind, rev }) {
        if (kind === 'version' && rev === 2 && !delayedOnce) {
          delayedOnce = true
          await new Promise(resolve => setTimeout(resolve, 40))
        }
      }
    }
  })

  // 2) 真实双浏览器窗口：同时打开 v1，甲窗保存 v2 后乙窗保存触发 409，乙窗保留草稿且不更新已保存标记
  await withBrowserSession(async ({ page: winA, browser, url, root }) => {
    await winA.goto(url)
    await winA.waitForFunction(() => document.querySelector('#status').textContent.includes('v1'))

    const winB = await browser.newPage()
    const winBErrors = []
    winB.on('pageerror', err => winBErrors.push(err.message || String(err)))
    try {
      await winB.goto(url)
      await winB.waitForFunction(() => document.querySelector('#status').textContent.includes('v1'))

      // 甲窗修改并保存 -> v2
      await winA.fill('#name', '渡口-甲窗')
      await winA.click('#save')
      await winA.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

      // 乙窗修改并尝试保存 -> 409 冲突
      await winB.fill('#name', '渡口-乙窗草稿')
      await winB.click('#save')
      await winB.waitForFunction(() => document.querySelector('#status').textContent.includes('其他窗口'))

      const statusB = await winB.textContent('#status')
      assert.equal(statusB.startsWith('已保存'), false, '保存失败绝不能更新已保存标记')
      assert.equal(statusB.includes('已保存 ·'), false, '保存失败绝不能显示已保存版本号标记')
      assert.match(statusB, /其他窗口已保存更新/)
      assert.equal(await winB.inputValue('#name'), '渡口-乙窗草稿', '冲突后乙窗必须保留当前草稿')

      // 核对磁盘仍是甲窗的 v2，无 v3
      const [proj] = await (await fetch(url + '/projects')).json()
      assert.equal(proj.rev, 2)
      assert.deepEqual(fs.readdirSync(path.join(root, proj.id)).sort(), ['1.json', '2.json'])
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, proj.id, '2.json'), 'utf8')).name, '渡口-甲窗')
      assert.equal(winBErrors.length, 0)
    } finally {
      await winB.close()
    }
  })
})

test('B05-2 不可变二进制先写临时文件并核对摘要，再发布版本 JSON，拒绝篡改与越权路径', async () => {
  const redPng = fs.readFileSync(path.join(f1Dir, 'dir_a', '草地.png'))
  const bluePng = fs.readFileSync(path.join(f1Dir, 'dir_b', '草地.png'))
  const truncatedPng = fs.readFileSync(path.join(f1Dir, 'fault_truncated.png'))
  const fakePng = fs.readFileSync(path.join(f1Dir, 'fault_fake.png'))
  const redHash = sha256(redPng)
  const blueHash = sha256(bluePng)
  assert.notEqual(redHash, blueHash)

  await withTempServer(async ({ url, root }) => {
    // 1) 未创建工程前拒绝上传二进制
    const missingProjRes = await fetch(url + `/projects/00000000-0000-0000-0000-000000000000/objects/${redHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: redPng
    })
    assert.equal(missingProjRes.status, 404)

    // 2) 创建 v2 工程并上传两份同名不同内容的 PNG
    const v2Init = createEmptyDocumentV2('素材仓储测试')
    const created = await postJson(url, { rev: 0, data: v2Init })
    assert.equal(created.status, 200)
    const id = created.body.id

    const putRed = await fetch(url + `/projects/${id}/objects/${redHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: redPng
    })
    assert.equal(putRed.status, 200)
    const putRedBody = await putRed.json()
    assert.equal(putRedBody.sha256, redHash)
    assert.equal(putRedBody.size, redPng.length)
    assert.equal(putRedBody.existed, false)

    // 重复上传幂等
    const putRedAgain = await fetch(url + `/projects/${id}/objects/${redHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: redPng
    })
    assert.equal(putRedAgain.status, 200)
    assert.equal((await putRedAgain.json()).existed, true)

    // GET 读回逐字节一致
    const getRed = await fetch(url + `/projects/${id}/objects/${redHash}`)
    assert.equal(getRed.status, 200)
    assert.equal(getRed.headers.get('content-type'), 'image/png')
    assert.equal(getRed.headers.get('x-content-type-options'), 'nosniff')
    const gotBytes = Buffer.from(await getRed.arrayBuffer())
    assert.deepEqual(gotBytes, redPng)

    // 3) 负例校验：摘要不符、截断 PNG、非法 MIME、超限大小、越权路径、直接访问仓储源码
    const wrongHashRes = await fetch(url + `/projects/${id}/objects/${blueHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: redPng
    })
    assert.equal(wrongHashRes.status, 422)
    assert.equal((await wrongHashRes.json()).code, 'HASH_MISMATCH')
    assert.equal(fs.existsSync(path.join(root, id, 'objects', blueHash)), false)

    const badPngRes = await fetch(url + `/projects/${id}/objects/${sha256(truncatedPng)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: truncatedPng
    })
    assert.equal(badPngRes.status, 422)

    const fakePngRes = await fetch(url + `/projects/${id}/objects/${sha256(fakePng)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: fakePng
    })
    assert.equal(fakePngRes.status, 422)

    const badMimeRes = await fetch(url + `/projects/${id}/objects/${blueHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/html' },
      body: bluePng
    })
    assert.equal(badMimeRes.status, 415)

    const oversized = Buffer.alloc(64 * 1024 + 1, 0x41)
    const bigRes = await fetch(url + `/projects/${id}/objects/${sha256(oversized)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: oversized
    })
    assert.equal(bigRes.status, 413)

    const traversalRes = await fetch(url + `/projects/${id}/objects/..%2F1.json`)
    assert.equal(traversalRes.status, 404)

    const repoLeakRes = await fetch(url + '/src/storage/repository.js')
    assert.equal(repoLeakRes.status, 404)

    // objects 目录不得残留 .tmp 文件
    const objFiles = fs.readdirSync(path.join(root, id, 'objects'))
    assert.deepEqual(objFiles, [redHash])
  }, { maxObjectBytes: 64 * 1024 })

  // 4) 验证仓储层严格顺序：先写临时二进制并核对摘要发布，再写并发布版本 JSON
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b05-order-'))
  try {
    const timeline = []
    const repo = createProjectRepository(tmpRoot, {
      hooks: {
        beforeWriteTemp({ kind, hash, rev }) {
          timeline.push(`beforeWriteTemp:${kind}:${hash ?? rev}`)
        },
        afterWriteTemp({ kind, tmpPath }) {
          assert.equal(fs.existsSync(tmpPath), true, '临时文件必须先落盘')
          timeline.push(`afterWriteTemp:${kind}`)
        },
        beforePublishObject({ hash }) {
          timeline.push(`beforePublishObject:${hash}`)
        },
        beforePublishVersion({ rev }) {
          timeline.push(`beforePublishVersion:${rev}`)
        }
      }
    })

    const v2 = createEmptyDocumentV2('顺序验证')
    v2.assets.push({
      id: 'asset-grass-b',
      name: '草地.png',
      kind: 'tile',
      sourceHash: blueHash,
      currentHash: blueHash,
      width: 16,
      height: 16,
      tags: []
    })

    const saved = await repo.saveVersion({
      rev: 0,
      data: v2,
      objects: [{ sha256: blueHash, bytes: bluePng, contentType: 'image/png' }]
    })
    assert.equal(saved.rev, 1)
    assert.deepEqual(timeline, [
      `beforeWriteTemp:object:${blueHash}`,
      'afterWriteTemp:object',
      `beforePublishObject:${blueHash}`,
      'beforeWriteTemp:version:1',
      'afterWriteTemp:version',
      'beforePublishVersion:1'
    ])

    // 若二进制摘要失败，版本 JSON 绝对不能发布
    const v2Next = structuredClone(v2)
    v2Next.name = '不应发布'
    await assert.rejects(
      () => repo.saveVersion({
        id: saved.id,
        rev: 1,
        data: v2Next,
        objects: [{ sha256: redHash, bytes: bluePng, contentType: 'image/png' }]
      }),
      err => err.status === 422 && err.code === 'HASH_MISMATCH'
    )
    assert.deepEqual(await repo.scanVersions(saved.id), [1])
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('B05-3 故障注入：写失败、写完未提交、发布失败、列表失败与最新 JSON 损坏不覆盖坏版', async () => {
  // 1) 写临时文件失败 & 写完未提交（残留 .tmp）& 发布版本失败
  const failMode = { mode: 'none' }
  const hooks = {
    preserveTmpOnFailure: false,
    async beforeWriteTemp({ kind, rev }) {
      if (failMode.mode === 'write_fail' && kind === 'version' && rev === 2) {
        const err = new Error('simulated ENOSPC')
        err.code = 'ENOSPC'
        throw err
      }
    },
    async afterWriteTemp({ kind, rev }) {
      if (failMode.mode === 'uncommitted_tmp' && kind === 'version' && rev === 2) {
        throw new Error('simulated crash after temp write')
      }
    },
    async beforePublishVersion({ rev }) {
      if (failMode.mode === 'publish_fail' && rev === 2) {
        throw new Error('simulated publish failure')
      }
    },
    async beforeListProjects() {
      if (failMode.mode === 'list_fail') {
        throw new Error('simulated list failure')
      }
    }
  }

  await withTempServer(async ({ url, root }) => {
    const created = await postJson(url, { rev: 0, data: create('原始渡口', true) })
    assert.equal(created.status, 200)
    const id = created.body.id

    // A. 模拟写文件失败 -> 500，旧版可读，无 2.json 与 .tmp
    failMode.mode = 'write_fail'
    hooks.preserveTmpOnFailure = false
    const writeFailRes = await postJson(url, { id, rev: 1, data: create('写失败版', true) })
    assert.equal(writeFailRes.status, 500)
    assert.deepEqual(fs.readdirSync(path.join(root, id)), ['1.json'])

    // B. 模拟写完临时文件未提交（保留 .tmp 模拟断电）-> 500，旧版可读，列表忽略 .tmp
    failMode.mode = 'uncommitted_tmp'
    hooks.preserveTmpOnFailure = true
    const uncommittedRes = await postJson(url, { id, rev: 1, data: create('未提交版', true) })
    assert.equal(uncommittedRes.status, 500)
    const dirEntriesAfterCrash = fs.readdirSync(path.join(root, id))
    assert.equal(dirEntriesAfterCrash.some(f => f.startsWith('.tmp-v2-')), true, '应留有未提交临时文件以验证容错')
    assert.equal(dirEntriesAfterCrash.includes('2.json'), false, '未提交时绝不能发布 2.json')

    failMode.mode = 'none'
    hooks.preserveTmpOnFailure = false
    const readAfterCrash = await postJson(url, { id, read: true })
    assert.equal(readAfterCrash.status, 200)
    assert.equal(readAfterCrash.body.headRev, 1)
    assert.equal(readAfterCrash.body.loadedRev, 1)
    assert.equal(readAfterCrash.body.data.name, '原始渡口')

    // C. 模拟二进制对象已落盘但发布版本 JSON 失败 -> 500，旧版仍为 v1
    const redPng = fs.readFileSync(path.join(f1Dir, 'dir_a', '草地.png'))
    const redHash = sha256(redPng)
    const putObj = await fetch(url + `/projects/${id}/objects/${redHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: redPng
    })
    assert.equal(putObj.status, 200)

    failMode.mode = 'publish_fail'
    const publishFailRes = await postJson(url, { id, rev: 1, data: create('发布失败版', true) })
    assert.equal(publishFailRes.status, 500)
    assert.equal(fs.existsSync(path.join(root, id, '2.json')), false)

    // D. 正常提交 v2 后注入列表刷新失败 -> GET /projects 500，但已提交 v2 仍可查
    failMode.mode = 'none'
    const savedV2 = await postJson(url, { id, rev: 1, data: create('正式二版', true) })
    assert.equal(savedV2.status, 200)
    assert.equal(savedV2.body.rev, 2)

    failMode.mode = 'list_fail'
    const listFail = await fetch(url + '/projects')
    assert.equal(listFail.status, 500)
    const readV2WhileListFails = await postJson(url, { id, read: true })
    assert.equal(readV2WhileListFails.status, 200)
    assert.equal(readV2WhileListFails.body.headRev, 2)
    assert.equal(readV2WhileListFails.body.data.name, '正式二版')

    // E. 故意损坏最新 2.json -> 列表跳过坏版并提示，读最新明确报错，读 v1 成功，保存得到 v3 且 2.json 不被自动覆盖
    failMode.mode = 'none'
    const brokenContent = '{broken json intentionally'
    fs.writeFileSync(path.join(root, id, '2.json'), brokenContent, 'utf8')

    const listWithBroken = await (await fetch(url + '/projects')).json()
    assert.equal(listWithBroken.length, 1)
    assert.equal(listWithBroken[0].rev, 2)
    assert.equal(listWithBroken[0].headRev, 2)
    assert.equal(listWithBroken[0].latestValidRev, 1)
    assert.equal(listWithBroken[0].damaged, true)
    assert.deepEqual(listWithBroken[0].validVersions, [1])
    assert.deepEqual(listWithBroken[0].damagedVersions, [2])
    assert.match(listWithBroken[0].name, /原始渡口/)
    assert.match(listWithBroken[0].name, /损坏/)
    assert.match(listWithBroken[0].warning, /跳过|恢复/)

    const readBrokenLatest = await postJson(url, { id, read: true })
    assert.equal(readBrokenLatest.status, 422)
    assert.equal(readBrokenLatest.body.code, 'VERSION_CORRUPTED')
    assert.equal(readBrokenLatest.body.latestValidRev, 1)

    const readOldV1 = await postJson(url, { id, read: 1 })
    assert.equal(readOldV1.status, 200)
    assert.equal(readOldV1.body.loadedRev, 1)
    assert.equal(readOldV1.body.headRev, 2)
    assert.equal(readOldV1.body.rev, 2)
    assert.equal(readOldV1.body.data.name, '原始渡口')

    // 基于读回的 headRev=2 保存恢复的 v1 -> 写入 v3，2.json 损坏原件保持不动
    const restoredSave = await postJson(url, { id, rev: readOldV1.body.rev, data: readOldV1.body.data })
    assert.equal(restoredSave.status, 200)
    assert.equal(restoredSave.body.rev, 3)
    assert.equal(restoredSave.body.headRev, 3)
    assert.equal(restoredSave.body.loadedRev, 3)
    assert.deepEqual(restoredSave.body.versions, [3, 2, 1])
    assert.deepEqual(restoredSave.body.validVersions, [3, 1])
    assert.deepEqual(restoredSave.body.damagedVersions, [2])

    assert.equal(
      fs.readFileSync(path.join(root, id, '2.json'), 'utf8'),
      brokenContent,
      '损坏版本 2.json 绝对不得被自动覆盖'
    )
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '3.json'), 'utf8')).name, '原始渡口')
  }, { hooks })
})

test('B05-4 真实浏览器入口：恢复 v1 为脏草稿后保存得到 v3，失败保存不更新已保存标记且列表失败不重复提交', async () => {
  const control = { failNextWrite: false, failNextList: false }
  const hooks = {
    async beforeWriteTemp({ kind, rev }) {
      if (control.failNextWrite && kind === 'version' && rev === 2) {
        control.failNextWrite = false
        throw new Error('simulated disk write failure')
      }
    },
    async beforeListProjects() {
      if (control.failNextList) {
        control.failNextList = false
        throw new Error('simulated list refresh error')
      }
    }
  }

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    const [proj] = await (await fetch(url + '/projects')).json()
    const id = proj.id

    // 1) 写失败时，界面不得显示“已保存”
    await p.fill('#name', '渡口二版')
    control.failNextWrite = true
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('读写失败'))
    assert.equal((await p.textContent('#status')).includes('已保存'), false)
    assert.deepEqual(fs.readdirSync(path.join(root, id)), ['1.json'])

    // 2) 保存成功但列表刷新失败：已提交 v2，状态明确提示列表失败，不重复提交 v3
    control.failNextList = true
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('列表刷新失败'))
    assert.deepEqual(fs.readdirSync(path.join(root, id)).sort(), ['1.json', '2.json'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '2.json'), 'utf8')).name, '渡口二版')

    // 3) 从真实界面下拉框选择版本 1 并点击 #restore -> 成为草稿（未写 3.json）
    await p.selectOption('#history', '1')
    await p.click('#restore')
    await p.waitForFunction(() => document.querySelector('#name').value === '苇岸渡口')
    const afterRestoreStatus = await p.textContent('#status')
    assert.equal(afterRestoreStatus.includes('已保存'), false, '恢复历史必须先成为脏草稿')
    assert.equal(fs.existsSync(path.join(root, id, '3.json')), false)

    // 4) 点击 #save 保存恢复的 v1 -> 得到 v3，v2 保留原内容
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))
    assert.deepEqual(fs.readdirSync(path.join(root, id)).sort(), ['1.json', '2.json', '3.json'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '2.json'), 'utf8')).name, '渡口二版')
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '3.json'), 'utf8')).name, '苇岸渡口')

    // 5) 刷新重开确认落盘一致
    await p.reload()
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))
    assert.equal(await p.inputValue('#name'), '苇岸渡口')
    const historyValues = await p.locator('#history option').evaluateAll(opts => opts.map(o => o.value))
    assert.deepEqual(historyValues, ['3', '2', '1'])
  }, { serverOptions: { hooks } })
})

test('B05-5 找不到指定版本必须返回明确错误，不能悄悄返回最新，且不污染真实 projects 目录', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  await withTempServer(async ({ url }) => {
    const created = await postJson(url, { rev: 0, data: create('版本边界测试', true) })
    const id = created.body.id
    const v2 = await postJson(url, { id, rev: 1, data: create('版本二', true) })
    assert.equal(v2.status, 200)

    // 显式请求不存在的版本 99 和 3 -> 404 VERSION_NOT_FOUND，绝不能返回 v2
    for (const missingRev of [3, 99]) {
      const res = await postJson(url, { id, read: missingRev })
      assert.equal(res.status, 404)
      assert.equal(res.body.code, 'VERSION_NOT_FOUND')
      assert.equal(res.body.headRev, 2)
      assert.equal(res.body.requestedRev, missingRev)
      assert.equal(res.body.data, undefined)
    }

    // 非法版本号 0、-1、字符串 -> 400 INVALID_REVISION
    for (const invalidRev of [0, -1, 1.5, '1']) {
      const res = await postJson(url, { id, read: invalidRev })
      assert.equal(res.status, 400)
      assert.equal(res.body.code, 'INVALID_REVISION')
    }

    // 不存在的合法 UUID 工程 -> 404 PROJECT_NOT_FOUND
    const missingProject = await postJson(url, {
      id: '00000000-0000-0000-0000-000000000000',
      read: true
    })
    assert.equal(missingProject.status, 404)
    assert.equal(missingProject.body.code, 'PROJECT_NOT_FOUND')

    // 非法 JSON 请求体 -> 400 INVALID_JSON
    const badJsonRes = await fetch(url + '/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json'
    })
    assert.equal(badJsonRes.status, 400)
    assert.equal((await badJsonRes.json()).code, 'INVALID_JSON')
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})

test('B05-6 数据完整性：缺少引用素材二进制文件的 v2 工程必须拒绝创建/保存，磁盘缺件时列表与读回须明确告警', async () => {
  const { migrateV1 } = await import('../../src/core/migrate.js')
  const migrated = migrateV1(create('缺图集验证', true))
  assert.equal(migrated.ok, true)
  assert.equal(migrated.document.assets.length, 2)

  await withTempServer(async ({ url, root }) => {
    // 1) 未上传两份图集直接创建 v2 工程 -> 必须 422 MISSING_REFERENCED_OBJECTS，且不得创建半个工程
    const rejected = await postJson(url, { rev: 0, data: migrated.document })
    assert.equal(rejected.status, 422)
    assert.equal(rejected.body.code, 'MISSING_REFERENCED_OBJECTS')
    assert.equal(rejected.body.missingObjects.length, 2)
    assert.equal(rejected.body.issues.length, 2)
    assert.deepEqual(await (await fetch(url + '/projects')).json(), [], '缺件创建失败不得留下空工程或半个工程')
    assert.deepEqual(fs.readdirSync(root), [])

    // 2) 正常流程：先建空 v2 工程，上传两份图集，再保存 v2 -> 成功
    const initV2 = createEmptyDocumentV2('完整图集工程')
    const created = await postJson(url, { rev: 0, data: initV2 })
    assert.equal(created.status, 200)
    const id = created.body.id

    // 只上传其中 1 份时保存仍须拒绝（报缺 1 份）
    const entries = [...migrated.objects.entries()]
    const [hash0, bytes0] = entries[0]
    const [hash1, bytes1] = entries[1]
    const put0 = await fetch(url + `/projects/${id}/objects/${hash0}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: bytes0
    })
    assert.equal(put0.status, 200)

    const partialReject = await postJson(url, { id, rev: 1, data: migrated.document })
    assert.equal(partialReject.status, 422)
    assert.equal(partialReject.body.code, 'MISSING_REFERENCED_OBJECTS')
    assert.equal(partialReject.body.missingObjects.length, 1)
    assert.equal(fs.existsSync(path.join(root, id, '2.json')), false)

    // 上传第 2 份后再保存 -> 200 成功
    const put1 = await fetch(url + `/projects/${id}/objects/${hash1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: bytes1
    })
    assert.equal(put1.status, 200)
    const saved = await postJson(url, { id, rev: 1, data: migrated.document })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.rev, 2)
    assert.equal(saved.body.incomplete, false)
    assert.deepEqual(saved.body.missingObjects, [])

    // 3) 若落盘后磁盘上的两份素材对象意外丢失 -> 列表与读回必须明确标出缺件与告警，且拒绝继续覆盖保存
    fs.unlinkSync(path.join(root, id, 'objects', hash0))
    fs.unlinkSync(path.join(root, id, 'objects', hash1))

    const listAfterLoss = await (await fetch(url + '/projects')).json()
    assert.equal(listAfterLoss.length, 1)
    assert.equal(listAfterLoss[0].incomplete, true)
    assert.equal(listAfterLoss[0].missingObjects.length, 2)
    assert.match(listAfterLoss[0].warning, /缺少 2 份素材/)
    assert.match(listAfterLoss[0].name, /缺 2 份素材/)

    const readAfterLoss = await postJson(url, { id, read: true })
    assert.equal(readAfterLoss.status, 200)
    assert.equal(readAfterLoss.body.incomplete, true)
    assert.equal(readAfterLoss.body.missingObjects.length, 2)
    assert.match(readAfterLoss.body.warning, /缺少 2 份素材/)

    const saveAfterLoss = await postJson(url, { id, rev: 2, data: migrated.document })
    assert.equal(saveAfterLoss.status, 422)
    assert.equal(saveAfterLoss.body.code, 'MISSING_REFERENCED_OBJECTS')
  })
})

