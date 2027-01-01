import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { create } from '../../model.js'
import { migrateV1 } from '../../src/core/migrate.js'
import { serve } from '../../server.js'
import { withTempServer, withBrowserSession, launchBrowser } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixturesDir = path.join(projectRoot, 'tests', 'fixtures')

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

// Pure-Node CRC32 & raw ZIP builder (so tests can craft exact duplicate, symlink, traversal & collision CD entries)
const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  crcTable[n] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function buildRawZip(entries) {
  const localParts = []
  const cdParts = []
  let offset = 0

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8')
    const rawData = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data ?? '', 'utf8')
    const method = ent.compress ? 8 : 0
    const compData = ent.compress ? zlib.deflateRawSync(rawData) : rawData
    const crc = crc32(rawData)
    const declaredUncomp = ent.fakeUncompressedSize ?? rawData.length
    const extAttr = (ent.extAttr ?? 0) >>> 0
    const versionMadeBy = ent.versionMadeBy ?? (3 << 8) | 20

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0x0800, 6) // UTF-8
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(compData.length, 18)
    lfh.writeUInt32LE(declaredUncomp, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localParts.push(lfh, nameBuf, compData)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(versionMadeBy, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0x0800, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt32LE(crc, 16)
    cdh.writeUInt32LE(compData.length, 20)
    cdh.writeUInt32LE(declaredUncomp, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(extAttr, 38)
    cdh.writeUInt32LE(offset, 42)

    cdParts.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + compData.length
  }

  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

async function captureCanvasHash(url) {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(15000)
    await page.goto(url)
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'))
    // The saved status can precede asynchronous decoding of the visible tile images.
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true')
    const dataUrl = await page.evaluate(() => document.querySelector('#map').toDataURL('image/png'))
    const name = await page.inputValue('#name')
    const notice = await page.textContent('#v2Notice')
    return { canvasHash: sha256(Buffer.from(dataUrl, 'utf8')), name, notice }
  } finally {
    await browser.close()
  }
}

test('B07-1 临时目录 A 备份后彻底删除 A，在干净目录 B 恢复：文件哈希与真实渲染一致；再次恢复得到独立副本', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b07-a-'))
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b07-b-'))

  try {
    const grassABytes = fs.readFileSync(path.join(fixturesDir, 'F1_assets', 'dir_a', '草地.png'))
    const grassBBytes = fs.readFileSync(path.join(fixturesDir, 'F1_assets', 'dir_b', '草地.png'))
    const grassAHash = sha256(grassABytes)
    const grassBHash = sha256(grassBBytes)
    const sourceTextBuf = Buffer.from('第一章：苇岸渡口风雨夜。\n', 'utf8')
    const sourceHash = sha256(sourceTextBuf)

    const migrated = migrateV1(create('苇岸备份源', true))
    assert.equal(migrated.ok, true)
    const docV2 = structuredClone(migrated.document)
    docV2.assets.push(
      {
        id: 'asset_f1_grass_a',
        name: '草地',
        kind: 'tile',
        source: 'F1_assets/dir_a/草地.png',
        sourceHash: grassAHash,
        currentHash: grassAHash,
        width: 16,
        height: 16,
        tags: ['f1'],
        frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }]
      },
      {
        id: 'asset_f1_grass_b',
        name: '草地',
        kind: 'tile',
        source: 'F1_assets/dir_b/草地.png',
        sourceHash: grassBHash,
        currentHash: grassBHash,
        width: 16,
        height: 16,
        tags: ['f1'],
        frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }]
      }
    )
    docV2.sources.push({
      id: 'src_chapter_1',
      revision: 1,
      hash: sourceHash,
      title: '第一章',
      encoding: 'utf-8'
    })

    // Step 1: 在临时目录 A 中创建包含多版本历史与全部二进制素材的 v2 工程
    let origId
    let backupWithHistoryBuf
    let backupNoHistoryBuf
    let renderA
    const hashesA = new Map()

    const serverA = serve(rootA, 0)
    await new Promise(resolve => serverA.once('listening', resolve))
    try {
      const urlA = 'http://127.0.0.1:' + serverA.address().port
      const seed = await postJson(urlA, {
        rev: 0,
        data: {
          format: 2,
          name: '苇岸初稿',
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
      origId = seed.body.id

      for (const [h, bytes] of [...migrated.objects.entries(), [grassAHash, grassABytes], [grassBHash, grassBBytes], [sourceHash, sourceTextBuf]]) {
        const up = await fetch(`${urlA}/projects/${origId}/objects/${h}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes
        })
        assert.equal(up.status, 200)
        hashesA.set(h, sha256(bytes))
      }

      const saveV2 = await postJson(urlA, { id: origId, rev: 1, data: docV2 })
      assert.equal(saveV2.status, 200)
      assert.equal(saveV2.body.rev, 2)

      renderA = await captureCanvasHash(urlA)

      // 导出含历史备份与不含历史备份
      const resHist = await fetch(`${urlA}/projects/${origId}/backup?history=1`)
      assert.equal(resHist.status, 200)
      assert.equal(resHist.headers.get('x-backup-format'), 'packforge-backup/1')
      assert.equal(resHist.headers.get('x-backup-source-rev'), '2')
      backupWithHistoryBuf = Buffer.from(await resHist.arrayBuffer())

      const resNoHist = await fetch(`${urlA}/projects/${origId}/backup?history=0`)
      assert.equal(resNoHist.status, 200)
      backupNoHistoryBuf = Buffer.from(await resNoHist.arrayBuffer())
    } finally {
      serverA.closeAllConnections?.()
      await new Promise(resolve => serverA.close(() => resolve()))
    }

    // Step 2: 彻底删除临时目录 A，证明恢复不依赖原目录任何残留
    fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    assert.equal(fs.existsSync(rootA), false)

    // Step 3: 在干净的临时目录 B 中校验并恢复
    const serverB = serve(rootB, 0)
    await new Promise(resolve => serverB.once('listening', resolve))
    try {
      const urlB = 'http://127.0.0.1:' + serverB.address().port

      // 先校验摘要信息
      const inspectRes = await fetch(`${urlB}/projects/backup/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: backupWithHistoryBuf
      })
      assert.equal(inspectRes.status, 200)
      const inspected = await inspectRes.json()
      assert.equal(inspected.canRestore, true)
      assert.equal(inspected.summary.sourceRev, 2)
      assert.equal(inspected.summary.missingCount, 0)
      assert.equal(inspected.summary.historyCount, 2)
      assert.equal(inspected.summary.objectCount, hashesA.size)
      assert.equal(inspected.summary.sourceCount, 1)
      assert.equal(inspected.summary.zipBytes, backupWithHistoryBuf.length)
      assert.ok(inspected.summary.totalBytes > 0)

      // 首次恢复：分配全新工程 ID，所有对象文件哈希与渲染完全一致
      const restore1Res = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: backupWithHistoryBuf
      })
      assert.equal(restore1Res.status, 200)
      const copy1 = await restore1Res.json()
      assert.notEqual(copy1.id, origId, '恢复工程必须分配全新工程 ID')
      assert.equal(copy1.rev, 2)
      assert.deepEqual(copy1.versions, [2, 1])
      assert.deepEqual(copy1.data, docV2, '内部实体 ID、素材引用与源文件清单必须完全保持')

      // 逐个核对磁盘上的二进制对象哈希
      for (const [h, expectedHash] of hashesA.entries()) {
        const diskBytes = fs.readFileSync(path.join(rootB, copy1.id, 'objects', h))
        assert.equal(sha256(diskBytes), expectedHash, `对象 ${h} 恢复后哈希不一致`)
      }

      // 真实浏览器渲染一致性比对
      const renderB = await captureCanvasHash(urlB)
      assert.equal(renderB.canvasHash, renderA.canvasHash, 'B 恢复后的真实画布渲染像素必须与 A 完全相同')
      assert.equal(renderB.name, renderA.name)

      // 再次恢复同一份备份 -> 必须产生第二份独立副本（不同工程 ID，互不干扰）
      const restore2Res = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: backupWithHistoryBuf
      })
      assert.equal(restore2Res.status, 200)
      const copy2 = await restore2Res.json()
      assert.notEqual(copy2.id, origId)
      assert.notEqual(copy2.id, copy1.id, '再次恢复必须产生独立副本 ID')
      assert.deepEqual(copy2.data, docV2)

      // 修改副本 1，不得影响副本 2
      const mutated1 = structuredClone(copy1.data)
      mutated1.name = '副本一独立改动'
      const saveMut1 = await postJson(urlB, { id: copy1.id, rev: 2, data: mutated1 })
      assert.equal(saveMut1.status, 200)
      const readCopy2 = await postJson(urlB, { id: copy2.id, read: true })
      assert.equal(readCopy2.body.data.name, '苇岸备份源')

      // 验证不含历史的备份包可恢复为干净的 v1 副本
      const restoreNoHist = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: backupNoHistoryBuf
      })
      assert.equal(restoreNoHist.status, 200)
      const copy3 = await restoreNoHist.json()
      assert.deepEqual(copy3.versions, [1])
      assert.deepEqual(copy3.data, docV2)
    } finally {
      serverB.closeAllConnections?.()
      await new Promise(resolve => serverB.close(() => resolve()))
    }
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    fs.rmSync(rootB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('B07-2 真实浏览器入口：点击导出备份 ZIP、上传预览来源版本/缺件/数量/大小并确认恢复，同时拒绝发行 ZIP', async () => {
  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))
    const origId = await p.inputValue('#projects')

    // 改名并保存 v2，构造真实历史版本
    await p.fill('#name', '界面备份世界')
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    const origCanvasHash = sha256(Buffer.from(await p.evaluate(() => document.querySelector('#map').toDataURL('image/png'))))

    // 1) 验证服务端响应头不含 Content-Disposition: attachment（防止外部下载器拦截为 204）
    const directRes = await fetch(`${url}/projects/${origId}/backup?history=1`)
    assert.equal(directRes.status, 200)
    assert.equal(directRes.headers.get('content-disposition'), null, 'fetch 备份接口禁止返回 Content-Disposition 附件头')
    const directBuf = Buffer.from(await directRes.arrayBuffer())
    assert.ok(directBuf.length > 0)
    assert.equal(Number(directRes.headers.get('x-backup-bytes')), directBuf.length)

    // 点击真实按钮 #backupBtn 下载独立工程备份 ZIP（无需任何外部 hook）
    assert.match(await p.textContent('#backupBtn'), /v2/)
    const waitBackupResp = p.waitForResponse(r => r.url().includes(`/projects/${origId}/backup`))
    const waitBackup = p.waitForEvent('download')
    await p.click('#backupBtn')
    const [backupResp, backupDownload] = await Promise.all([waitBackupResp, waitBackup])
    assert.equal(backupResp.status(), 200, '浏览器端备份请求必须返回 200')
    assert.equal(backupResp.headers()['content-disposition'], undefined, '浏览器端备份响应不得带 Content-Disposition')
    const expectedBackupBytes = Number(backupResp.headers()['x-backup-bytes'])
    const backupBytes = fs.readFileSync(await backupDownload.path())
    assert.ok(backupBytes.length > 0, '浏览器下载的 ZIP 不得为 0 字节')
    assert.equal(backupBytes.length, expectedBackupBytes, '浏览器下载的 ZIP 字节长度必须与该次服务端响应完全一致')
    const parsedDownloadZip = await JSZip.loadAsync(backupBytes)
    const parsedBackupJson = JSON.parse(await parsedDownloadZip.file('backup.json').async('string'))
    assert.equal(parsedBackupJson.format, 'packforge-backup/1')
    assert.equal(parsedBackupJson.sourceRev, 2)
    assert.equal(parsedBackupJson.name, '界面备份世界')

    // 2) 通过真实入口 #backupFile 上传备份 ZIP -> 预览弹窗必须展示来源版本、缺件、数量和大小
    await p.setInputFiles('#backupFile', {
      name: 'project-backup.zip',
      mimeType: 'application/zip',
      buffer: backupBytes
    })
    await p.waitForSelector('#backupRestoreDialog[open]')
    const summaryText = await p.textContent('#backupSummary')
    assert.match(summaryText, /界面备份世界/)
    assert.match(summaryText, /v2/)
    assert.match(summaryText, /缺件 0 份/)
    assert.match(summaryText, /历史 2 个版本/)
    assert.match(summaryText, /B/)
    assert.equal(await p.locator('#confirmBackupRestore').isDisabled(), false)

    // 点击确认恢复 -> 打开全新工程 ID 的独立副本
    await p.click('#confirmBackupRestore')
    await p.waitForFunction(
      oldId => document.querySelectorAll('#projects option').length === 2 && document.querySelector('#projects').value !== oldId,
      origId
    )
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    assert.equal(await p.inputValue('#name'), '界面备份世界')
    const restoredCanvasHash = sha256(Buffer.from(await p.evaluate(() => document.querySelector('#map').toDataURL('image/png'))))
    assert.equal(restoredCanvasHash, origCanvasHash)

    // 3) 导出发行资源包 ZIP (#bundle) 后尝试从恢复备份入口导入 -> 必须明确拒绝且不新增工程
    const waitRelease = p.waitForEvent('download')
    await p.click('#bundle')
    const releaseDownload = await waitRelease
    const releaseBytes = fs.readFileSync(await releaseDownload.path())

    await p.setInputFiles('#backupFile', {
      name: 'packforge-release.zip',
      mimeType: 'application/zip',
      buffer: releaseBytes
    })
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('禁止将发行资源包'))
    assert.equal(await p.locator('#backupRestoreDialog').evaluate(el => el.open), false)
    assert.equal(await p.locator('#projects option').count(), 2)
    assert.equal(fs.readdirSync(root).length, 2)
  })
})

test('B07-3 禁止把发行 ZIP（packforge-resource/1 与 F8 packforge-resource/2）当作可恢复工程导入', async () => {
  await withTempServer(async ({ url, root }) => {
    // 构造 F8 minimal_valid_pack 发行 ZIP (packforge-resource/2)
    const f8Dir = path.join(fixturesDir, 'F8_pack', 'minimal_valid_pack')
    const f8Manifest = JSON.parse(fs.readFileSync(path.join(f8Dir, 'manifest.json'), 'utf8'))
    const zipV2 = new JSZip()
    zipV2.file('manifest.json', fs.readFileSync(path.join(f8Dir, 'manifest.json')))
    for (const f of f8Manifest.files) {
      zipV2.file(f.path, fs.readFileSync(path.join(f8Dir, f.path)))
    }
    const f8ReleaseZip = await zipV2.generateAsync({ type: 'nodebuffer' })

    // 构造 packforge-resource/1 发行 ZIP
    const zipV1 = new JSZip()
    zipV1.file('manifest.json', JSON.stringify({ format: 'packforge-resource/1', name: '旧发行包' }))
    zipV1.file('map.json', JSON.stringify({ width: 20, height: 14, tiles: [] }))
    const v1ReleaseZip = await zipV1.generateAsync({ type: 'nodebuffer' })

    for (const [label, buf] of [['packforge-resource/2', f8ReleaseZip], ['packforge-resource/1', v1ReleaseZip]]) {
      const inspectRes = await fetch(`${url}/projects/backup/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: buf
      })
      assert.equal(inspectRes.status, 422, `${label} inspect 必须拒绝`)
      assert.equal((await inspectRes.json()).code, 'RELEASE_PACK_NOT_RESTORABLE')

      const restoreRes = await fetch(`${url}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: buf
      })
      assert.equal(restoreRes.status, 422, `${label} restore 必须拒绝`)
      assert.equal((await restoreRes.json()).code, 'RELEASE_PACK_NOT_RESTORABLE')
    }

    assert.deepEqual(fs.readdirSync(root), [], '拒绝发行包后不得产生任何工程目录')
  })
})

test('B07-4 破损包、篡改哈希、缺件包、多余文件与提交前故障均不产生半个工程或残留暂存目录', async () => {
  // 1) 构造一份缺失引用对象但清单自洽的备份包、一份哈希篡改包、一份带未登记额外文件的包
  const migrated = migrateV1(create('缺件测试世界', true))
  assert.equal(migrated.ok, true)
  const docJson = Buffer.from(JSON.stringify(migrated.document, null, 2) + '\n', 'utf8')

  const makeZipFromFiles = async filesMap => {
    const zip = new JSZip()
    for (const [k, v] of Object.entries(filesMap)) zip.file(k, v, { binary: true })
    return zip.generateAsync({ type: 'nodebuffer' })
  }

  // 缺件包：project.json 引用了 2 份内置图集，但 objects/ 里只放了 0 份
  const missingObjectsBackup = await makeZipFromFiles({
    'project.json': docJson,
    'backup.json': Buffer.from(
      JSON.stringify({
        format: 'packforge-backup/1',
        sourceProjectId: '11111111-1111-1111-1111-111111111111',
        sourceRev: 1,
        sourceFormat: 2,
        name: migrated.document.name,
        includeHistory: false,
        historyRevs: [],
        objectCount: 0,
        sourceCount: 0,
        files: [{ path: 'project.json', size: docJson.length, sha256: sha256(docJson) }]
      }),
      'utf8'
    )
  })

  // 哈希篡改包：声明摘要与实际字节不一致
  const tamperedDoc = Buffer.from(JSON.stringify(create('被篡改世界', true)), 'utf8')
  const tamperedBackup = await makeZipFromFiles({
    'project.json': tamperedDoc,
    'backup.json': Buffer.from(
      JSON.stringify({
        format: 'packforge-backup/1',
        sourceProjectId: '11111111-1111-1111-1111-111111111111',
        sourceRev: 1,
        sourceFormat: 1,
        name: '被篡改世界',
        includeHistory: false,
        historyRevs: [],
        objectCount: 0,
        sourceCount: 0,
        files: [{ path: 'project.json', size: tamperedDoc.length, sha256: '0'.repeat(64) }]
      }),
      'utf8'
    )
  })

  // 额外未登记文件包
  const cleanV1 = Buffer.from(JSON.stringify(create('正常世界', true)), 'utf8')
  const extraFileBackup = await makeZipFromFiles({
    'project.json': cleanV1,
    'sneaky.txt': Buffer.from('extra', 'utf8'),
    'backup.json': Buffer.from(
      JSON.stringify({
        format: 'packforge-backup/1',
        sourceProjectId: '11111111-1111-1111-1111-111111111111',
        sourceRev: 1,
        sourceFormat: 1,
        name: '正常世界',
        includeHistory: false,
        historyRevs: [],
        objectCount: 0,
        sourceCount: 0,
        files: [{ path: 'project.json', size: cleanV1.length, sha256: sha256(cleanV1) }]
      }),
      'utf8'
    )
  })

  await withTempServer(async ({ url, root }) => {
    // 截断损坏 ZIP
    const truncRes = await fetch(`${url}/projects/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: tamperedBackup.subarray(0, Math.floor(tamperedBackup.length / 2))
    })
    assert.equal(truncRes.status, 422)
    assert.equal((await truncRes.json()).code, 'INVALID_ZIP')

    // 篡改哈希
    const tamperRes = await fetch(`${url}/projects/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: tamperedBackup
    })
    assert.equal(tamperRes.status, 422)
    assert.equal((await tamperRes.json()).code, 'BACKUP_HASH_MISMATCH')

    // 缺件包：inspect 必须标明 canRestore=false 且 missingCount=2，restore 必须拒绝
    const inspectMissing = await fetch(`${url}/projects/backup/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: missingObjectsBackup
    })
    assert.equal(inspectMissing.status, 200)
    const missingBody = await inspectMissing.json()
    assert.equal(missingBody.canRestore, false)
    assert.equal(missingBody.summary.missingCount, 2)

    const restoreMissing = await fetch(`${url}/projects/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: missingObjectsBackup
    })
    assert.equal(restoreMissing.status, 422)
    assert.equal((await restoreMissing.json()).code, 'MISSING_REFERENCED_OBJECTS')

    // 额外未登记文件
    const extraRes = await fetch(`${url}/projects/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: extraFileBackup
    })
    assert.equal(extraRes.status, 422)
    assert.equal((await extraRes.json()).code, 'BACKUP_EXTRA_FILE')

    assert.deepEqual(fs.readdirSync(root), [], '所有失败恢复不得留下任何工程或暂存目录')
  })

  // 提交阶段故障注入：验证 .staging-* 必须被清理干净且列表为空
  const validV1Backup = await makeZipFromFiles({
    'project.json': cleanV1,
    'backup.json': Buffer.from(
      JSON.stringify({
        format: 'packforge-backup/1',
        sourceProjectId: '11111111-1111-1111-1111-111111111111',
        sourceRev: 1,
        sourceFormat: 1,
        name: '正常世界',
        includeHistory: false,
        historyRevs: [],
        objectCount: 0,
        sourceCount: 0,
        files: [{ path: 'project.json', size: cleanV1.length, sha256: sha256(cleanV1) }]
      }),
      'utf8'
    )
  })

  await withTempServer(
    async ({ url, root }) => {
      const res = await fetch(`${url}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: validV1Backup
      })
      assert.equal(res.status, 500)
      assert.equal((await res.json()).code, 'RESTORE_FAILED')
      assert.deepEqual(fs.readdirSync(root), [], '提交前故障必须清理暂存目录，不产生半个工程')
      const list = await (await fetch(`${url}/projects`)).json()
      assert.deepEqual(list, [])
    },
    {
      hooks: {
        async beforeCommitRestore({ stagingDir }) {
          assert.equal(fs.existsSync(stagingDir), true, '故障前应位于隔离暂存目录')
          throw new Error('simulated disk error before atomic commit')
        }
      }
    }
  )
})

test('B07-5 原始 ZIP 中央目录安全校验：拒绝越权路径、反斜杠、盘符、空段、重复条目、大小写/NFC 重名、符号链接与超限解压', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  const attackCases = [
    {
      label: '路径穿越 ..',
      expectedStatus: 422,
      expectedCode: 'ZIP_INVALID_PATH',
      zip: buildRawZip([{ name: '../evil.json', data: '{}' }])
    },
    {
      label: '绝对路径 /',
      expectedStatus: 422,
      expectedCode: 'ZIP_INVALID_PATH',
      zip: buildRawZip([{ name: '/etc/passwd', data: 'x' }])
    },
    {
      label: 'Windows 盘符 C:/',
      expectedStatus: 422,
      expectedCode: 'ZIP_INVALID_PATH',
      zip: buildRawZip([{ name: 'C:/backup.json', data: '{}' }])
    },
    {
      label: '反斜杠路径',
      expectedStatus: 422,
      expectedCode: 'ZIP_INVALID_PATH',
      zip: buildRawZip([{ name: 'objects\\abc', data: 'x' }])
    },
    {
      label: '空路径段 //',
      expectedStatus: 422,
      expectedCode: 'ZIP_INVALID_PATH',
      zip: buildRawZip([{ name: 'objects//abc', data: 'x' }])
    },
    {
      label: '中央目录精确重复条目（在解析库折叠前拦截）',
      expectedStatus: 422,
      expectedCode: 'ZIP_DUPLICATE_ENTRY',
      zip: buildRawZip([
        { name: 'project.json', data: '{"a":1}' },
        { name: 'project.json', data: '{"a":2}' }
      ])
    },
    {
      label: '大小写重名冲突',
      expectedStatus: 422,
      expectedCode: 'ZIP_PATH_COLLISION',
      zip: buildRawZip([
        { name: 'objects/abcdef', data: '1' },
        { name: 'objects/ABCDEF', data: '2' }
      ])
    },
    {
      label: 'Unicode NFC/NFD 规范化重名冲突',
      expectedStatus: 422,
      expectedCode: 'ZIP_PATH_COLLISION',
      zip: buildRawZip([
        { name: 'cafe\u0301.json', data: '1' },
        { name: 'caf\u00e9.json', data: '2' }
      ])
    },
    {
      label: 'Unix 符号链接条目',
      expectedStatus: 422,
      expectedCode: 'ZIP_SYMLINK_FORBIDDEN',
      zip: buildRawZip([{ name: 'link_to_secret', data: '/etc/passwd', extAttr: (0o120777 << 16) >>> 0 }])
    },
    {
      label: '解压后超限（高压缩比炸弹防线）',
      expectedStatus: 413,
      expectedCode: 'ZIP_UNCOMPRESSED_TOO_LARGE',
      zip: buildRawZip([{ name: 'project.json', data: Buffer.alloc(64 * 1024, 0x41), compress: true }])
    }
  ]

  await withTempServer(
    async ({ url, root }) => {
      for (const tc of attackCases) {
        const res = await fetch(`${url}/projects/backup/restore`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: tc.zip
        })
        const body = await res.json()
        assert.equal(res.status, tc.expectedStatus, `${tc.label}: 期望状态 ${tc.expectedStatus}，实际 ${res.status} (${JSON.stringify(body)})`)
        assert.equal(body.code, tc.expectedCode, `${tc.label}: 期望错误码 ${tc.expectedCode}，实际 ${body.code}`)
      }
      assert.deepEqual(fs.readdirSync(root), [], '所有 ZIP 攻击样本不得在根目录产生任何文件或工程')
    },
    { maxBackupUncompressedBytes: 32 * 1024 }
  )

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})

test('B07-6 阻止导出零字节文件：模拟 HTTP 204 拦截、0 字节体、长度不符与损坏 ZIP 均须明确失败且不产生下载', async () => {
  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    let downloadsCount = 0
    p.on('download', () => { downloadsCount++ })

    // 场景 1：模拟外部下载工具/扩展接管导致 fetch 收到 HTTP 204 空体
    await p.route('**/projects/*/backup*', route => route.fulfill({ status: 204, body: '' }))
    await p.click('#backupBtn')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('204'))
    await p.waitForTimeout(200)
    assert.equal(downloadsCount, 0, 'HTTP 204 绝不能触发空文件下载')
    assert.equal((await p.textContent('#hint')).includes('已导出'), false, '失败时不得显示成功提示')
    await p.unroute('**/projects/*/backup*')

    // 场景 2：HTTP 200 但响应体为 0 字节
    await p.route('**/projects/*/backup*', route =>
      route.fulfill({ status: 200, headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(0) })
    )
    await p.click('#backupBtn')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('0 字节'))
    await p.waitForTimeout(150)
    assert.equal(downloadsCount, 0, '0 字节响应绝不能触发下载')
    await p.unroute('**/projects/*/backup*')

    // 场景 3：声明长度与实际字节长度不符
    await p.route('**/projects/*/backup*', route =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Backup-Bytes': '9999' },
        body: Buffer.from('PK\x03\x04short', 'binary')
      })
    )
    await p.click('#backupBtn')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('长度不符'))
    await p.waitForTimeout(150)
    assert.equal(downloadsCount, 0, '长度不符绝不能触发下载')
    await p.unroute('**/projects/*/backup*')

    // 场景 4：返回 200 但内容不是可读 ZIP
    const garbage = Buffer.from('NOT_A_ZIP_FILE_AT_ALL_1234567890', 'utf8')
    await p.route('**/projects/*/backup*', route =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Backup-Bytes': String(garbage.length) },
        body: garbage
      })
    )
    await p.click('#backupBtn')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('备份导出失败'))
    await p.waitForTimeout(150)
    assert.equal(downloadsCount, 0, '不可读 ZIP 绝不能触发下载')
    await p.unroute('**/projects/*/backup*')
  })
})

test('B07-7 文字源文件完整性：原文缺失拦截、仅旧版本缺失拦截、同一对象复用、显式外链区分与恢复后逐字节读回', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b07-src-a-'))
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b07-src-b-'))

  try {
    const srcV1Bytes = Buffer.from('第一版原文：渡口微风 ⛴️\r\n第二行保持 CRLF。\r\n', 'utf8')
    const srcV1Hash = sha256(srcV1Bytes)
    const srcV2Bytes = Buffer.from('第二版原文：北镇药师林舟 🌿\r\n逐字节保真校验。\r\n', 'utf8')
    const srcV2Hash = sha256(srcV2Bytes)

    const baseV2 = (name, sources) => ({
      format: 2,
      name,
      assets: [],
      maps: [],
      characters: [],
      events: [],
      sources,
      activities: [],
      extensions: {}
    })

    const serverA = serve(rootA, 0)
    await new Promise(resolve => serverA.once('listening', resolve))
    let reuseBackupBuf
    let onlyV2BackupBuf
    let projectId
    try {
      const urlA = 'http://127.0.0.1:' + serverA.address().port

      // 1) 未上传原文对象时，仓储直接拒绝保存带非外链 sources[].hash 的文档
      const rejectMissingCreate = await postJson(urlA, {
        rev: 0,
        data: baseV2('缺原文工程', [{ id: 'src_missing', revision: 1, hash: srcV1Hash, title: '失踪正文', encoding: 'utf-8' }])
      })
      assert.equal(rejectMissingCreate.status, 422)
      assert.equal(rejectMissingCreate.body.code, 'MISSING_REFERENCED_OBJECTS')
      assert.equal(rejectMissingCreate.body.missingObjects[0].kind, 'source')
      assert.deepEqual(fs.readdirSync(rootA), [])

      // 2) 创建空骨架 -> 上传两份原文对象 -> v2 挂 src_v1（及复用同 hash 的 src_v1_alias） -> v3 换挂 src_v2 与一条显式外链引用
      const seed = await postJson(urlA, { rev: 0, data: baseV2('原文测试世界', []) })
      assert.equal(seed.status, 200)
      projectId = seed.body.id

      for (const [h, bytes] of [[srcV1Hash, srcV1Bytes], [srcV2Hash, srcV2Bytes]]) {
        const up = await fetch(`${urlA}/projects/${projectId}/objects/${h}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: bytes
        })
        assert.equal(up.status, 200)
      }

      // v2：两条来源记录复用同一个对象哈希 srcV1Hash
      const saveV2 = await postJson(urlA, {
        id: projectId,
        rev: 1,
        data: baseV2('原文测试世界-v2', [
          { id: 'src_v1_main', revision: 1, hash: srcV1Hash, title: '旧版手稿', encoding: 'utf-8' },
          { id: 'src_v1_copy', revision: 1, hash: srcV1Hash, title: '旧版手稿副本', encoding: 'utf-8' }
        ])
      })
      assert.equal(saveV2.status, 200)

      // v3：两条来源复用 srcV2Hash + 一条显式外链引用（不要求本地 objects 文件）
      const saveV3 = await postJson(urlA, {
        id: projectId,
        rev: 2,
        data: baseV2('原文测试世界-v3', [
          { id: 'src_v2_main', revision: 2, hash: srcV2Hash, title: '新版正文', encoding: 'utf-8' },
          { id: 'src_v2_dup', revision: 2, hash: srcV2Hash, title: '新版正文引用', encoding: 'utf-8' },
          { id: 'src_ext_only', revision: 1, hash: 'e'.repeat(64), title: '外部参考链接', encoding: 'utf-8', storage: 'external' }
        ])
      })
      assert.equal(saveV3.status, 200)

      // 3) 正常导出含历史备份：同一对象复用应去重为 2 个独立对象（srcV1Hash 与 srcV2Hash）
      const okExportRes = await fetch(`${urlA}/projects/${projectId}/backup?history=1`)
      assert.equal(okExportRes.status, 200)
      reuseBackupBuf = Buffer.from(await okExportRes.arrayBuffer())
      const okZip = await JSZip.loadAsync(reuseBackupBuf)
      const okMeta = JSON.parse(await okZip.file('backup.json').async('string'))
      assert.equal(okMeta.objectCount, 2, '同一对象被多来源/多版本复用时应去重保存 2 份唯一对象')
      assert.equal(okMeta.bundledSourceCount, 2)
      assert.equal(okMeta.externalSourceCount, 1)

      // 4) 模拟仅旧版本（v2）原文离线（改名磁盘上的 objects/<srcV1Hash>），当前 v3 的 srcV2Hash 仍完好
      const objV1Path = path.join(rootA, projectId, 'objects', srcV1Hash)
      const objV1Offline = objV1Path + '.offline'
      fs.renameSync(objV1Path, objV1Offline)

      // 导出含历史备份 -> 必须明确拒绝并报告版本 v2 与来源名，绝不静默丢失
      const failHistExport = await fetch(`${urlA}/projects/${projectId}/backup?history=1`)
      assert.equal(failHistExport.status, 422)
      const failHistBody = await failHistExport.json()
      assert.equal(failHistBody.code, 'MISSING_REFERENCED_OBJECTS')
      assert.match(failHistBody.message, /v2/)
      assert.match(failHistBody.message, /旧版手稿/)
      assert.ok(failHistBody.missingObjects.some(m => m.rev === 2 && m.kind === 'source' && m.sourceId === 'src_v1_main'))

      // 仅导出当前 v3（history=0，不包含 v2）-> 允许成功
      const okNoHistRes = await fetch(`${urlA}/projects/${projectId}/backup?history=0`)
      assert.equal(okNoHistRes.status, 200)
      onlyV2BackupBuf = Buffer.from(await okNoHistRes.arrayBuffer())

      // 5) 模拟当前版本（v3）原文也离线（改名 objects/<srcV2Hash>）-> 无论是否含历史均必须拒绝导出
      const objV2Path = path.join(rootA, projectId, 'objects', srcV2Hash)
      const objV2Offline = objV2Path + '.offline'
      fs.renameSync(objV2Path, objV2Offline)

      const failCurrentExport = await fetch(`${urlA}/projects/${projectId}/backup?history=0`)
      assert.equal(failCurrentExport.status, 422)
      const failCurBody = await failCurrentExport.json()
      assert.equal(failCurBody.code, 'MISSING_REFERENCED_OBJECTS')
      assert.match(failCurBody.message, /v3/)
      assert.match(failCurBody.message, /新版正文/)
      assert.ok(failCurBody.missingObjects.some(m => m.rev === 3 && m.kind === 'source' && m.sourceId === 'src_v2_main'))

      // 恢复文件名便于清理
      fs.renameSync(objV1Offline, objV1Path)
      fs.renameSync(objV2Offline, objV2Path)
    } finally {
      serverA.closeAllConnections?.()
      await new Promise(resolve => serverA.close(() => resolve()))
    }

    // 删除目录 A 后，在干净目录 B 恢复并逐字节读回验证
    fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })

    const serverB = serve(rootB, 0)
    await new Promise(resolve => serverB.once('listening', resolve))
    try {
      const urlB = 'http://127.0.0.1:' + serverB.address().port

      // 6) 构造“仅旧历史版本缺原文”的备份包 -> inspect 须报 canRestore=false 并指出 v2 来源，restore 须拒绝且零残留
      const origZip = await JSZip.loadAsync(reuseBackupBuf)
      const tamperedZip = new JSZip()
      const tamperedFiles = []
      for (const [name, entry] of Object.entries(origZip.files)) {
        if (entry.dir || name === 'backup.json' || name === `objects/${srcV1Hash}`) continue
        const bytes = await entry.async('nodebuffer')
        tamperedZip.file(name, bytes, { binary: true })
        tamperedFiles.push({ path: name, size: bytes.length, sha256: sha256(bytes) })
      }
      tamperedFiles.sort((a, b) => (a.path < b.path ? -1 : 1))
      const oldMeta = JSON.parse(await origZip.file('backup.json').async('string'))
      tamperedZip.file(
        'backup.json',
        Buffer.from(JSON.stringify({ ...oldMeta, objectCount: 1, files: tamperedFiles }, null, 2) + '\n', 'utf8'),
        { binary: true }
      )
      const missingOldHistZipBuf = await tamperedZip.generateAsync({ type: 'nodebuffer' })

      const inspectMissingOld = await fetch(`${urlB}/projects/backup/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: missingOldHistZipBuf
      })
      assert.equal(inspectMissingOld.status, 200)
      const inspectMissingBody = await inspectMissingOld.json()
      assert.equal(inspectMissingBody.canRestore, false)
      assert.ok(inspectMissingBody.missingObjects.some(m => m.rev === 2 && m.kind === 'source' && m.sourceId === 'src_v1_main'))

      const restoreMissingOld = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: missingOldHistZipBuf
      })
      assert.equal(restoreMissingOld.status, 422)
      const restoreMissingBody = await restoreMissingOld.json()
      assert.equal(restoreMissingBody.code, 'MISSING_REFERENCED_OBJECTS')
      assert.match(restoreMissingBody.message, /v2/)
      assert.match(restoreMissingBody.message, /旧版手稿/)
      assert.deepEqual(fs.readdirSync(rootB), [], '旧版本缺件拒绝恢复后不得留下半个工程')

      // 7) 恢复完整含历史备份包 -> 逐字节读回 v2 与 v3 原文文件（磁盘 + HTTP GET 接口）
      const restoreOk = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: reuseBackupBuf
      })
      assert.equal(restoreOk.status, 200)
      const restored = await restoreOk.json()
      assert.notEqual(restored.id, projectId)
      assert.deepEqual(restored.versions, [3, 2, 1])

      for (const [h, expectedBytes] of [[srcV1Hash, srcV1Bytes], [srcV2Hash, srcV2Bytes]]) {
        const diskBytes = fs.readFileSync(path.join(rootB, restored.id, 'objects', h))
        assert.equal(Buffer.compare(diskBytes, expectedBytes), 0, `磁盘恢复原文 ${h} 必须逐字节一致`)
        const httpRes = await fetch(`${urlB}/projects/${restored.id}/objects/${h}`)
        assert.equal(httpRes.status, 200)
        const httpBytes = Buffer.from(await httpRes.arrayBuffer())
        assert.equal(Buffer.compare(httpBytes, expectedBytes), 0, `HTTP 读回原文 ${h} 必须逐字节一致`)
      }

      // 8) 恢复仅当前 v3 备份包 -> 外链引用保持元数据且无需本地二进制，v3 正文逐字节一致
      const restoreNoHist = await fetch(`${urlB}/projects/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: onlyV2BackupBuf
      })
      assert.equal(restoreNoHist.status, 200)
      const restoredV3 = await restoreNoHist.json()
      assert.deepEqual(restoredV3.versions, [1])
      assert.equal(restoredV3.data.sources.length, 3)
      const v3Disk = fs.readFileSync(path.join(rootB, restoredV3.id, 'objects', srcV2Hash))
      assert.equal(Buffer.compare(v3Disk, srcV2Bytes), 0)
    } finally {
      serverB.closeAllConnections?.()
      await new Promise(resolve => serverB.close(() => resolve()))
    }
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    fs.rmSync(rootB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('B07-8 区分已保存版本与未保存草稿：改名、绘制、保存中继续编辑、保存冲突与写失败均不误导导出旧版', async () => {
  // Part A：改名未保存（取消 / 明确选旧版 / 保存并备份新版）、绘制未保存、保存冲突 409 与断网写失败
  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))
    const id = await p.inputValue('#projects')
    assert.match(await p.textContent('#backupBtn'), /v1/)

    let unexpectedDownloads = 0
    let expectDownload = false
    p.on('download', () => {
      if (!expectDownload) unexpectedDownloads++
    })

    // 1) 改名未保存 -> 点备份弹出草稿选择对话框，点取消不下载
    await p.fill('#name', '验收草稿-未保存')
    assert.match(await p.textContent('#backupBtn'), /草稿未保存/)
    assert.match(await p.textContent('#backupBtn'), /v1/)
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    assert.match(await p.textContent('#backupDraftMsg'), /v1/)
    assert.match(await p.textContent('#backupDraftOld'), /v1/)
    await p.click('#backupDraftCancel')
    await p.waitForFunction(() => !document.querySelector('#backupDraftDialog').open)
    await p.waitForTimeout(150)
    assert.equal(unexpectedDownloads, 0, '取消备份不得产生下载')

    // 2) 明确选择“仅备份已保存旧版 v1” -> 解包为旧版“苇岸渡口”且界面明示不含草稿
    expectDownload = true
    const waitOld = p.waitForEvent('download')
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftOld')
    const oldBuf = fs.readFileSync(await (await waitOld).path())
    expectDownload = false
    const oldZip = await JSZip.loadAsync(oldBuf)
    const oldDoc = JSON.parse(await oldZip.file('project.json').async('string'))
    const oldMeta = JSON.parse(await oldZip.file('backup.json').async('string'))
    assert.equal(oldMeta.sourceRev, 1)
    assert.equal(oldDoc.name, '苇岸渡口')
    assert.match(await p.textContent('#hint'), /旧版 v1/)
    assert.match(await p.textContent('#hint'), /不含未保存草稿/)

    // 3) 选择“保存并备份新版” -> 先保存 v2 再导出，解包为“验收草稿-未保存”且 sourceRev=2
    expectDownload = true
    const waitNew = p.waitForEvent('download')
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    const newBuf = fs.readFileSync(await (await waitNew).path())
    expectDownload = false
    const newZip = await JSZip.loadAsync(newBuf)
    const newDoc = JSON.parse(await newZip.file('project.json').async('string'))
    const newMeta = JSON.parse(await newZip.file('backup.json').async('string'))
    assert.equal(newMeta.sourceRev, 2)
    assert.equal(newDoc.name, '验收草稿-未保存')
    assert.match(await p.textContent('#backupBtn'), /v2/)

    // 4) 绘制未保存 -> 在画布第 (0, 0) 格落笔小径（当前默认工具 1，原首格为松树 3），选保存并备份 -> 导出 v3 含绘制结果
    const box = await p.locator('#map').boundingBox()
    await p.mouse.click(box.x + 8, box.y + 8)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('未保存'))
    expectDownload = true
    const waitPaint = p.waitForEvent('download')
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    const paintBuf = fs.readFileSync(await (await waitPaint).path())
    expectDownload = false
    const paintZip = await JSZip.loadAsync(paintBuf)
    const paintDoc = JSON.parse(await paintZip.file('project.json').async('string'))
    const paintMeta = JSON.parse(await paintZip.file('backup.json').async('string'))
    assert.equal(paintMeta.sourceRev, 3)
    assert.equal(paintDoc.cells[0], 1, '绘制后保存并备份必须包含最新画布格子改动')

    // 5) 写失败（网络中断）-> 选择“保存并备份新版”必须中止，绝不得继续导出旧版 v3
    await p.fill('#name', '断网草稿-不该导出旧版')
    await p.route('**/projects', route => {
      if (route.request().method() === 'POST') return route.abort('failed')
      return route.continue()
    })
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('未保存'))
    await p.waitForTimeout(200)
    assert.equal(unexpectedDownloads, 0, '写失败时绝不得回退导出旧版')
    await p.unroute('**/projects')

    // 6) 保存冲突（409）-> 外部先写入 v4，再点“保存并备份新版”必须中止，绝不得继续导出旧版 v3
    const serverDoc = (await postJson(url, { id, read: true })).body.data
    const bump = await postJson(url, { id, rev: 3, data: { ...serverDoc, name: '外部窗口抢先保存' } })
    assert.equal(bump.status, 200)
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('其他窗口已保存更新'))
    await p.waitForTimeout(200)
    assert.equal(unexpectedDownloads, 0, '409 冲突时绝不得回退导出旧版')
  })

  // Part B：保存中继续编辑（进行中保存等待后继续保存最新草稿；保存备份期间再次编辑则中止导出）
  let holdRev = 2
  let enteredResolve
  let entered = new Promise(resolve => { enteredResolve = resolve })
  let releaseGate
  let gate = new Promise(resolve => { releaseGate = resolve })

  const hooks = {
    async beforeWriteTemp({ kind, rev }) {
      if (kind === 'version' && rev === holdRev) {
        holdRev = -1
        enteredResolve()
        await gate
      }
    }
  }

  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 1) 编辑“一改”点保存（挂起 v2）-> 保存中继续编辑“二改” -> 点备份选保存并备份 -> 放行 v2 -> 自动落盘 v3 并导出“二改”
    await p.fill('#name', '保存中一改')
    await p.click('#save')
    await entered
    await p.fill('#name', '保存中二改')

    const waitLatest = p.waitForEvent('download')
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    releaseGate()

    const latestBuf = fs.readFileSync(await (await waitLatest).path())
    const latestZip = await JSZip.loadAsync(latestBuf)
    const latestDoc = JSON.parse(await latestZip.file('project.json').async('string'))
    const latestMeta = JSON.parse(await latestZip.file('backup.json').async('string'))
    assert.equal(latestMeta.sourceRev, 3)
    assert.equal(latestDoc.name, '保存中二改', '保存中继续编辑后备份必须包含最新二改，不得导出旧版一改')

    // 2) 点“保存并备份新版”触发保存 v4 期间再次编辑“三改” -> 必须中止导出旧版 v4
    let strayDownloads = 0
    p.on('download', () => { strayDownloads++ })
    holdRev = 4
    entered = new Promise(resolve => { enteredResolve = resolve })
    gate = new Promise(resolve => { releaseGate = resolve })

    await p.fill('#name', '三改前草稿')
    await p.click('#backupBtn')
    await p.waitForSelector('#backupDraftDialog[open]')
    await p.click('#backupDraftSave')
    await entered
    await p.fill('#name', '保存期间又产生的新草稿')
    releaseGate()

    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('保存期间产生了新修改，已中止备份'))
    await p.waitForTimeout(200)
    assert.equal(strayDownloads, 0, '保存期间再次产生未保存修改时不得静默导出落后版本 v4')
  }, { serverOptions: { hooks } })
})

