import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { encodeRgbaToPng } from '../../src/pixel/document.js'
import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import {
  collectAssetReferences,
  previewAssetReplacement,
  applyAssetReplacement,
  listTrashedAssets,
  moveAssetToTrash,
  restoreAssetFromTrash,
  findUnusedSpriteSheets
} from '../../src/core/references.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { withBrowserSession } from '../helpers/browser.js'

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

function makePng(w, h, [r, g, b, a]) {
  const px = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    px[i * 4] = r
    px[i * 4 + 1] = g
    px[i * 4 + 2] = b
    px[i * 4 + 3] = a
  }
  const bytes = encodeRgbaToPng(w, h, px)
  return { bytes, hash: sha256(bytes), width: w, height: h }
}

function makeSlicedAsset(id, name, png, cols, rows, cellW, cellH) {
  const frames = []
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const idx = row * cols + col
      frames.push({
        id: `f_${idx}`,
        x: col * cellW,
        y: row * cellH,
        w: cellW,
        h: cellH,
        anchorX: 0,
        anchorY: 0,
        durationMs: 0,
        col,
        row,
        transparent: false
      })
    }
  }
  return {
    id,
    name,
    kind: 'tileset',
    sourceHash: png.hash,
    currentHash: png.hash,
    width: png.width,
    height: png.height,
    hasAlpha: true,
    alphaMode: 'rgba',
    byteSize: png.bytes.length,
    tags: [],
    sliceConfig: {
      cellW,
      cellH,
      marginLeft: 0,
      marginRight: 0,
      marginTop: 0,
      marginBottom: 0,
      spacingX: 0,
      spacingY: 0,
      cols,
      rows
    },
    frames
  }
}

function buildSyntheticReferencedDoc(name, assets, sharedAssetId) {
  const doc = createEmptyDocumentV2(name)
  doc.assets = assets
  doc.maps = [
    {
      id: 'm1',
      name: '合成渡口',
      width: 2,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      collision: [0, 0, 0, 0],
      layers: [
        {
          id: 'ground',
          name: '地面层',
          visible: true,
          locked: false,
          cells: [
            { assetId: sharedAssetId, frameId: 'f_0', h: false, v: false, d: false },
            { assetId: sharedAssetId, frameId: 'f_1', h: false, v: false, d: false },
            null,
            null
          ]
        }
      ],
      objects: [
        {
          id: 'obj_chest',
          kind: 'prop',
          x: 1,
          y: 1,
          spriteAssetId: sharedAssetId,
          spriteFrameId: 'f_1'
        }
      ]
    }
  ]
  doc.characters = [
    {
      id: 'hero',
      name: '船夫',
      portraitId: sharedAssetId,
      spriteId: sharedAssetId,
      lines: ['测试引用追踪']
    }
  ]
  doc.extensions = {
    baselines: [
      {
        id: 'base_1',
        name: '初始基准',
        assetIds: [sharedAssetId],
        maps: [
          {
            id: 'm1',
            name: '合成渡口',
            width: 2,
            height: 1,
            layers: [
              {
                id: 'ground',
                name: '地面层',
                cells: [{ assetId: sharedAssetId, frameId: 'f_0' }, null]
              }
            ],
            objects: []
          }
        ],
        characters: [
          {
            id: 'hero',
            name: '船夫',
            spriteId: sharedAssetId
          }
        ]
      }
    ]
  }
  return doc
}

test('P07-1 纯模块与存储引擎：统一引用追踪、逐一解绑移入回收站、替换布局帧数预览、历史/重查/扫描不全关闭永久清理', async () => {
  const pngShared = makePng(32, 16, [40, 170, 90, 255])
  const pngCompat = makePng(32, 16, [60, 120, 210, 255])
  const pngIncompat = makePng(16, 16, [220, 90, 60, 255])
  const pngOrphan = makePng(16, 16, [180, 180, 40, 255])

  const assetShared = makeSlicedAsset('asset_shared', '草地原件.png', pngShared, 2, 1, 16, 16)
  const assetCompat = makeSlicedAsset('asset_compat', '石板替换.png', pngCompat, 2, 1, 16, 16)
  const assetIncompat = makeSlicedAsset('asset_incompat', '单格不兼容.png', pngIncompat, 1, 1, 16, 16)

  let doc = buildSyntheticReferencedDoc('P07纯模块工程', [assetShared, assetCompat, assetIncompat], 'asset_shared')

  // 1) 同一张图被合成地图（图层+对象）、角色（立绘+精灵）与基准同时引用，须全部标明来源路径
  const refsAll = collectAssetReferences(doc, 'asset_shared')
  assert.equal(refsAll.byCategory.map, 2)
  assert.equal(refsAll.byCategory.character, 2)
  assert.equal(refsAll.byCategory.baseline, 3)
  assert.equal(refsAll.totalCount, 7)
  const paths = refsAll.references.map(r => r.path)
  assert.ok(paths.includes('maps/m1/layers/ground/cells'))
  assert.ok(paths.includes('maps/m1/objects/obj_chest'))
  assert.ok(paths.includes('characters/hero/portraitId'))
  assert.ok(paths.includes('characters/hero/spriteId'))
  assert.ok(paths.includes('extensions/baselines/base_1/assetIds/asset_shared'))
  assert.ok(paths.includes('extensions/baselines/base_1/maps/m1/layers/ground/cells'))
  assert.ok(paths.includes('extensions/baselines/base_1/characters/hero/spriteId'))

  // 2) 替换前比较布局与帧数：不兼容目标（缺少 f_1）必须拦截，不得静默断链
  const badPreview = previewAssetReplacement(doc, 'asset_shared', 'asset_incompat')
  assert.equal(badPreview.ok, true)
  assert.equal(badPreview.dimensionsMatch, false)
  assert.equal(badPreview.sliceLayoutMatch, false)
  assert.equal(badPreview.frameCountMatch, false)
  assert.equal(badPreview.canApply, false)
  assert.deepEqual(badPreview.unmappedFrameIds, ['f_1'])
  const badApply = applyAssetReplacement(doc, 'asset_shared', 'asset_incompat')
  assert.equal(badApply.ok, false)
  assert.equal(badApply.code, 'UNMAPPED_FRAMES')

  // 3) 兼容目标预览并应用（默认不改写基准），再检查剩余引用
  const goodPreview = previewAssetReplacement(doc, 'asset_shared', 'asset_compat')
  assert.equal(goodPreview.ok, true)
  assert.equal(goodPreview.canApply, true)
  assert.equal(goodPreview.dimensionsMatch, true)
  assert.equal(goodPreview.sliceLayoutMatch, true)
  assert.equal(goodPreview.frameCountMatch, true)
  assert.equal(goodPreview.totalAffectedRefs, 4)
  assert.equal(goodPreview.skippedBaselineRefs.length, 3)

  const reboundNoBase = applyAssetReplacement(doc, 'asset_shared', 'asset_compat', { includeBaselines: false })
  assert.equal(reboundNoBase.ok, true)
  assert.equal(reboundNoBase.replacedCells, 2)
  assert.equal(reboundNoBase.replacedObjects, 1)
  assert.equal(reboundNoBase.replacedCharacters, 2)
  assert.equal(reboundNoBase.replacedBaselines, 0)
  assert.equal(reboundNoBase.doc.maps[0].layers[0].cells[0].assetId, 'asset_compat')
  assert.equal(reboundNoBase.doc.characters[0].spriteId, 'asset_compat')
  // 基准仍引用 asset_shared -> 此时移入回收站仍必须被阻断
  const blockedByBaseline = moveAssetToTrash(reboundNoBase.doc, 'asset_shared')
  assert.equal(blockedByBaseline.ok, false)
  assert.equal(blockedByBaseline.code, 'ASSET_STILL_REFERENCED')
  assert.equal(blockedByBaseline.references.length, 3)

  // 4) 从原始文档逐一移除地图 -> 角色 -> 基准引用，验证每一步移除回收站都受阻，直到全部解绑后才可移入可还原回收站
  let stepDoc = structuredClone(doc)
  assert.equal(moveAssetToTrash(stepDoc, 'asset_shared').ok, false)

  // 移除地图引用（图层 + 对象）
  stepDoc.maps[0].layers[0].cells = [null, null, null, null]
  stepDoc.maps[0].objects = []
  assert.equal(collectAssetReferences(stepDoc, 'asset_shared').byCategory.map, 0)
  assert.equal(moveAssetToTrash(stepDoc, 'asset_shared').ok, false)

  // 移除角色引用（立绘 + 精灵）
  stepDoc.characters[0].portraitId = null
  stepDoc.characters[0].spriteId = null
  assert.equal(collectAssetReferences(stepDoc, 'asset_shared').byCategory.character, 0)
  assert.equal(moveAssetToTrash(stepDoc, 'asset_shared').ok, false)

  // 移除基准引用
  stepDoc.extensions.baselines = []
  assert.equal(collectAssetReferences(stepDoc, 'asset_shared').totalCount, 0)

  // 全部解绑后移入可还原回收站（不会永久删字节）
  const trashed = moveAssetToTrash(stepDoc, 'asset_shared')
  assert.equal(trashed.ok, true)
  assert.equal(trashed.doc.assets.some(a => a.id === 'asset_shared'), false)
  assert.equal(listTrashedAssets(trashed.doc).length, 1)
  assert.equal(listTrashedAssets(trashed.doc)[0].sourceHash, pngShared.hash)

  // 从回收站一键还原
  const restored = restoreAssetFromTrash(trashed.doc, 'asset_shared')
  assert.equal(restored.ok, true)
  assert.equal(restored.doc.assets.some(a => a.id === 'asset_shared'), true)
  assert.equal(listTrashedAssets(restored.doc).length, 0)

  // 5) 存储层保留扫描、历史版本可恢复、扫描后新增引用导致重查失败、扫描不全关闭永久清理
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p07-repo-'))
  try {
    const repo = createProjectRepository(tmpRoot)
    const v1 = await repo.saveVersion({
      rev: 0,
      data: doc,
      objects: [
        { sha256: pngShared.hash, bytes: pngShared.bytes, contentType: 'image/png' },
        { sha256: pngCompat.hash, bytes: pngCompat.bytes, contentType: 'image/png' },
        { sha256: pngIncompat.hash, bytes: pngIncompat.bytes, contentType: 'image/png' }
      ]
    })

    // v2 移除 asset_shared 且清空回收站（令 pngShared 仅由历史版本 v1 持有）
    const v2Doc = structuredClone(trashed.doc)
    v2Doc.extensions.trash = []
    const v2 = await repo.saveVersion({ id: v1.id, rev: 1, data: v2Doc })
    assert.equal(v2.rev, 2)

    // 写入一个无任何版本引用的孤立对象 pngOrphan
    await repo.putObject(v1.id, pngOrphan.hash, pngOrphan.bytes, 'image/png')

    // 完整扫描：pngShared 仍被历史 v1 持有，不可出现在 unusedHashes；仅 pngOrphan 未被引用
    const scan1 = await repo.scanProjectObjectRetention(v1.id, {
      draftDoc: v2Doc,
      draftChecked: true,
      activeExportHashes: [],
      scopeComplete: true
    })
    assert.equal(scan1.scanComplete, true)
    assert.equal(scan1.permanentCleanupEnabled, true)
    assert.equal(scan1.unusedHashes.includes(pngShared.hash), false)
    assert.deepEqual(scan1.unusedHashes, [pngOrphan.hash])
    assert.ok(scan1.heldByHash[pngShared.hash].some(e => e.scope === 'history' && e.rev === 1))

    // 尝试强制清理仅由历史 v1 持有的 pngShared -> 必须拒绝（409 OBJECT_STILL_HELD）
    await assert.rejects(
      () => repo.purgeUnusedObjects(v1.id, {
        hashes: [pngShared.hash],
        scanToken: scan1.scanToken,
        draftDoc: v2Doc,
        draftChecked: true
      }),
      err => err.status === 409 && err.code === 'OBJECT_STILL_HELD'
    )
    // 历史 v1 仍能完整读取且原件字节完整无损
    const histV1 = await repo.readVersion(v1.id, 1)
    assert.equal(histV1.missingObjects.length, 0)
    assert.equal(sha256((await repo.getObject(v1.id, pngShared.hash)).bytes), pngShared.hash)

    // 扫描后新增引用（草稿中新增引用 pngOrphan）-> 用旧 scanToken 执行清理必须重查失败并中止
    const draftWithOrphan = structuredClone(v2Doc)
    draftWithOrphan.assets.push(makeSlicedAsset('asset_orphan_new', '新草稿.png', pngOrphan, 1, 1, 16, 16))
    await assert.rejects(
      () => repo.purgeUnusedObjects(v1.id, {
        hashes: [pngOrphan.hash],
        scanToken: scan1.scanToken,
        draftDoc: draftWithOrphan,
        draftChecked: true
      }),
      err => err.status === 409 && err.code === 'OBJECT_STILL_HELD'
    )
    // 扫描后导出任务持有 pngOrphan -> 同样必须重查失败并中止
    await assert.rejects(
      () => repo.purgeUnusedObjects(v1.id, {
        hashes: [pngOrphan.hash],
        scanToken: scan1.scanToken,
        draftDoc: v2Doc,
        draftChecked: true,
        activeExportHashes: [{ sha256: pngOrphan.hash, jobId: 'export-1' }]
      }),
      err => err.status === 409 && err.code === 'OBJECT_STILL_HELD'
    )
    // 确认 pngOrphan 仍安然存在于磁盘
    assert.equal(sha256((await repo.getObject(v1.id, pngOrphan.hash)).bytes), pngOrphan.hash)

    // 扫描范围不全情形 A：未提供草稿确认
    const scanNoDraft = await repo.scanProjectObjectRetention(v1.id, {})
    assert.equal(scanNoDraft.scanComplete, false)
    assert.equal(scanNoDraft.permanentCleanupEnabled, false)
    await assert.rejects(
      () => repo.purgeUnusedObjects(v1.id, {
        hashes: [pngOrphan.hash],
        scanToken: scan1.scanToken
      }),
      err => err.status === 409 && err.code === 'PERMANENT_CLEANUP_DISABLED'
    )

    // 扫描范围不全情形 B：scopeComplete === false
    const scanIncompleteFlag = await repo.scanProjectObjectRetention(v1.id, {
      draftDoc: v2Doc,
      draftChecked: true,
      scopeComplete: false
    })
    assert.equal(scanIncompleteFlag.permanentCleanupEnabled, false)

    // 扫描范围不全情形 C：存在损坏历史版本文件 3.json
    const corruptPath = path.join(tmpRoot, v1.id, '3.json')
    fs.writeFileSync(corruptPath, '{BROKEN_JSON', 'utf8')
    const scanDamaged = await repo.scanProjectObjectRetention(v1.id, {
      draftDoc: v2Doc,
      draftChecked: true,
      scopeComplete: true
    })
    assert.deepEqual(scanDamaged.damagedVersions, [3])
    assert.equal(scanDamaged.scanComplete, false)
    assert.equal(scanDamaged.permanentCleanupEnabled, false)
    await assert.rejects(
      () => repo.purgeUnusedObjects(v1.id, {
        hashes: [pngOrphan.hash],
        scanToken: scan1.scanToken,
        draftDoc: v2Doc,
        draftChecked: true,
        scopeComplete: true
      }),
      err => err.status === 409 && err.code === 'PERMANENT_CLEANUP_DISABLED'
    )
    fs.unlinkSync(corruptPath)

    // 恢复正常后重新扫描 -> 仅清理真正未被任何作用域引用的 pngOrphan，历史 pngShared 完好
    const scanClean = await repo.scanProjectObjectRetention(v1.id, {
      draftDoc: v2Doc,
      draftChecked: true,
      scopeComplete: true
    })
    assert.equal(scanClean.permanentCleanupEnabled, true)
    const purged = await repo.purgeUnusedObjects(v1.id, {
      hashes: [pngOrphan.hash],
      scanToken: scanClean.scanToken,
      draftDoc: v2Doc,
      draftChecked: true,
      scopeComplete: true
    })
    assert.equal(purged.ok, true)
    assert.deepEqual(purged.deletedHashes, [pngOrphan.hash])
    assert.equal(sha256((await repo.getObject(v1.id, pngShared.hash)).bytes), pngShared.hash)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }

  // 纯函数 findUnusedSpriteSheets 边界校验
  const pureReport = findUnusedSpriteSheets({
    diskHashes: [pngShared.hash, pngOrphan.hash],
    historyDocs: [{ rev: 1, doc }],
    draftDoc: null,
    activeExportHashes: [{ sha256: pngOrphan.hash, jobId: 'job-x' }],
    scanComplete: true
  })
  assert.deepEqual(pureReport.unusedHashes, [])
})

test('P07-2 真实浏览器端到端：查询地图/角色/基准引用、比较布局帧数并重绑替换、移入可还原回收站并刷新与历史恢复', async () => {
  await withBrowserSession(async ({ page, server, url }) => {
    const pngShared = makePng(32, 16, [55, 165, 95, 255])
    const pngCompat = makePng(32, 16, [75, 125, 225, 255])
    const pngIncompat = makePng(16, 16, [210, 75, 75, 255])

    const assetShared = makeSlicedAsset('asset_shared', '草地原件.png', pngShared, 2, 1, 16, 16)
    const assetCompat = makeSlicedAsset('asset_compat', '石板替换.png', pngCompat, 2, 1, 16, 16)
    const assetIncompat = makeSlicedAsset('asset_incompat', '单格小图.png', pngIncompat, 1, 1, 16, 16)
    const seededDoc = buildSyntheticReferencedDoc('P07端到端工程', [assetShared, assetCompat, assetIncompat], 'asset_shared')

    const savedV1 = await server.repo.saveVersion({
      rev: 0,
      data: seededDoc,
      objects: [
        { sha256: pngShared.hash, bytes: pngShared.bytes, contentType: 'image/png' },
        { sha256: pngCompat.hash, bytes: pngCompat.bytes, contentType: 'image/png' },
        { sha256: pngIncompat.hash, bytes: pngIncompat.bytes, contentType: 'image/png' }
      ]
    })

    // 打开页面让浏览器加载到工程列表并选中 P07 工程
    await page.goto(url)
    await page.waitForFunction(
      pid => Array.from(document.querySelectorAll('#projects option')).some(o => o.value === pid),
      savedV1.id
    )
    await page.selectOption('#projects', savedV1.id)
    await page.waitForFunction(() => document.querySelector('#name')?.value === 'P07端到端工程')
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 3)

    // 选中 asset_shared
    await page.click('#assetList .asset-item[data-asset-id="asset_shared"]')
    await page.waitForSelector('#assetInspector:not([hidden])')
    const metaText = await page.textContent('#assetMetaInfo')
    assert.match(metaText, /地图 2/)
    assert.match(metaText, /角色 2/)
    assert.match(metaText, /基准 3/)

    // 1) 有引用时点击「移入回收站」必须被阻断并列出引用路径
    await page.click('#assetRemoveBtn')
    const reportText = await page.textContent('#libReport')
    assert.match(reportText, /仍被 7 处引用/)
    assert.match(reportText, /maps\/m1\/layers\/ground\/cells/)
    assert.equal(await page.locator('#assetList .asset-item').count(), 3)

    // 2) 打开「引用/替换」弹窗，验证地图/角色/基准三条路径全部展示
    await page.click('#assetRefsBtn')
    await page.waitForFunction(() => document.getElementById('assetRefDialog')?.open === true)
    const refPaths = await page.locator('#refList .ref-item').evaluateAll(els => els.map(el => el.dataset.refPath))
    assert.ok(refPaths.includes('maps/m1/layers/ground/cells'))
    assert.ok(refPaths.includes('characters/hero/spriteId'))
    assert.ok(refPaths.includes('extensions/baselines/base_1/assetIds/asset_shared'))

    // 3) 选择不兼容目标 -> 预览提示布局/帧数不匹配并禁用应用按钮
    await page.selectOption('#refReplaceTarget', 'asset_incompat')
    const incompatText = await page.textContent('#refReplacePreview')
    assert.match(incompatText, /切片布局.*不同/)
    assert.match(incompatText, /阻断.*未映射帧/)
    assert.equal(await page.isDisabled('#refReplaceApplyBtn'), true)

    // 4) 选择兼容目标（默认不改写基准）-> 预览通过并应用替换
    await page.selectOption('#refReplaceTarget', 'asset_compat')
    const compatText = await page.textContent('#refReplacePreview')
    assert.match(compatText, /尺寸比较.*一致/)
    assert.match(compatText, /切片布局.*一致/)
    assert.match(compatText, /帧数比较.*一致/)
    assert.equal(await page.isDisabled('#refReplaceApplyBtn'), false)
    await page.click('#refReplaceApplyBtn')

    // 替换后地图与角色已重绑，但基准仍引用 asset_shared -> 移入回收站仍应被阻断
    const afterRebindPaths = await page.locator('#refList .ref-item').evaluateAll(els => els.map(el => el.dataset.refPath))
    assert.equal(afterRebindPaths.some(p => p.startsWith('maps/')), false)
    assert.equal(afterRebindPaths.some(p => p.startsWith('characters/')), false)
    assert.equal(afterRebindPaths.some(p => p.startsWith('extensions/baselines/')), true)
    await page.click('#refMoveTrashBtn')
    assert.match(await page.textContent('#refSummary'), /仍被 3 处引用/)

    // 5) 勾选「同时重绑基准引用」并应用替换 -> 活动引用归零，移入可还原回收站
    await page.check('#refReplaceIncludeBaselines')
    await page.selectOption('#refReplaceTarget', 'asset_compat')
    await page.click('#refReplaceApplyBtn')
    assert.equal(await page.locator('#refList .ref-item').count(), 0)
    await page.click('#refMoveTrashBtn')
    await page.waitForFunction(() => !document.getElementById('assetRefDialog')?.open)
    assert.equal(await page.locator('#assetList .asset-item').count(), 2)
    assert.match(await page.textContent('#libTrashBtn'), /回收站 \(1\)/)

    // 6) 打开回收站还原一次，确认素材可完整还原；随后再移入回收站并保存 v2
    await page.click('#libTrashBtn')
    await page.waitForFunction(() => document.getElementById('assetTrashDialog')?.open === true)
    assert.equal(await page.locator('#trashList .trash-item').count(), 1)
    await page.click('#trashList .trash-restore-btn')
    assert.equal(await page.locator('#trashList .trash-item').count(), 0)
    assert.equal(await page.locator('#assetList .asset-item').count(), 3)
    await page.click('#trashCloseBtn')
    await page.waitForFunction(() => !document.getElementById('assetTrashDialog')?.open)

    // 再次移入回收站并保存为 v2
    await page.click('#assetList .asset-item[data-asset-id="asset_shared"]')
    await page.click('#assetRemoveBtn')
    assert.equal(await page.locator('#assetList .asset-item').count(), 2)
    assert.match(await page.textContent('#libTrashBtn'), /回收站 \(1\)/)
    await page.click('#save')
    await page.waitForFunction(() => (document.querySelector('#status')?.textContent || '').includes('v2'))

    // 刷新并重新载入工程：回收站持久保留，且历史 v1 仍可恢复原图
    await page.reload()
    await page.waitForFunction(
      pid => Array.from(document.querySelectorAll('#projects option')).some(o => o.value === pid),
      savedV1.id
    )
    await page.selectOption('#projects', savedV1.id)
    await page.waitForFunction(() => document.querySelector('#name')?.value === 'P07端到端工程')
    assert.match(await page.textContent('#libTrashBtn'), /回收站 \(1\)/)

    await page.selectOption('#history', '1')
    await page.click('#restore')
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 3)
    const imgOk = await page.locator('#assetList .asset-item[data-asset-id="asset_shared"] img').evaluate(
      img => img.complete && img.naturalWidth === 32
    )
    assert.equal(imgOk, true)
  })
})

test('P07-3 真实浏览器与服务端 GC：历史字节不可清理、扫描后新增引用重查失败中止、损坏版本时关闭永久清理', async () => {
  await withBrowserSession(async ({ page, server, url, root }) => {
    const pngHist = makePng(16, 16, [40, 120, 200, 255])
    const pngKeep = makePng(16, 16, [80, 190, 100, 255])
    const pngOrphan = makePng(16, 16, [230, 170, 40, 255])

    const assetHist = makeSlicedAsset('asset_hist', '历史旧图.png', pngHist, 1, 1, 16, 16)
    const assetKeep = makeSlicedAsset('asset_keep', '保留现图.png', pngKeep, 1, 1, 16, 16)

    const docV1 = createEmptyDocumentV2('P07清理安全工程')
    docV1.assets = [assetHist, assetKeep]
    const v1 = await server.repo.saveVersion({
      rev: 0,
      data: docV1,
      objects: [
        { sha256: pngHist.hash, bytes: pngHist.bytes, contentType: 'image/png' },
        { sha256: pngKeep.hash, bytes: pngKeep.bytes, contentType: 'image/png' }
      ]
    })

    // v2 仅保留 assetKeep（assetHist 仅存在于历史 v1）
    const docV2 = createEmptyDocumentV2('P07清理安全工程')
    docV2.assets = [assetKeep]
    await server.repo.saveVersion({ id: v1.id, rev: 1, data: docV2 })

    // 通过 HTTP 上传一个未被引用的孤立对象 pngOrphan
    const putRes = await fetch(`${url}/projects/${v1.id}/objects/${pngOrphan.hash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: pngOrphan.bytes
    })
    assert.equal(putRes.status, 200)

    // 1) 在浏览器打开该工程与回收站弹窗，执行扫描
    await page.goto(url)
    await page.waitForFunction(
      pid => Array.from(document.querySelectorAll('#projects option')).some(o => o.value === pid),
      v1.id
    )
    await page.selectOption('#projects', v1.id)
    await page.waitForFunction(() => document.querySelector('#name')?.value === 'P07清理安全工程')

    await page.click('#libTrashBtn')
    await page.waitForFunction(() => document.getElementById('assetTrashDialog')?.open === true)
    await page.click('#gcScanBtn')
    await page.waitForFunction(() => (document.querySelector('#gcScanReport')?.textContent || '').includes('磁盘对象总数：3'))

    const scanReportText = await page.textContent('#gcScanReport')
    assert.match(scanReportText, /仍被持有：2/)
    assert.match(scanReportText, /未被任何范围引用：1/)
    assert.equal(await page.locator('#gcUnusedList .gc-hash-row').count(), 1)
    assert.match(await page.textContent('#gcUnusedList'), new RegExp(pngOrphan.hash))
    assert.equal(await page.isDisabled('#gcPurgeBtn'), false)

    // 2) 通过真实 HTTP 验证：先扫描得到 scanToken，随后草稿新增对 pngOrphan 的引用，再用旧 scanToken 请求清理 -> 409 中止且文件完好
    const httpScan = await fetch(`${url}/projects/${v1.id}/gc/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftDoc: docV2, draftChecked: true, activeExportHashes: [], scopeComplete: true })
    }).then(r => r.json())
    assert.equal(httpScan.permanentCleanupEnabled, true)
    assert.deepEqual(httpScan.unusedHashes, [pngOrphan.hash])

    const draftAddedRef = structuredClone(docV2)
    draftAddedRef.assets.push(makeSlicedAsset('asset_orphan_ref', '新增引用.png', pngOrphan, 1, 1, 16, 16))
    const recheckPurgeRes = await fetch(`${url}/projects/${v1.id}/gc/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hashes: [pngOrphan.hash],
        scanToken: httpScan.scanToken,
        draftDoc: draftAddedRef,
        draftChecked: true,
        scopeComplete: true
      })
    })
    assert.equal(recheckPurgeRes.status, 409)
    const recheckBody = await recheckPurgeRes.json()
    assert.equal(recheckBody.code, 'OBJECT_STILL_HELD')
    const orphanStillThere = await fetch(`${url}/projects/${v1.id}/objects/${pngOrphan.hash}`)
    assert.equal(orphanStillThere.status, 200)

    // 3) 在磁盘注入损坏历史版本 3.json -> 浏览器重新扫描，确认永久清理按钮被强制关闭！
    const corruptVersionPath = path.join(root, v1.id, '3.json')
    fs.writeFileSync(corruptVersionPath, '{corrupt', 'utf8')
    await page.click('#gcScanBtn')
    await page.waitForFunction(() => (document.querySelector('#gcScanReport')?.textContent || '').includes('已关闭永久清理'))
    assert.match(await page.textContent('#gcScanReport'), /损坏版本：v3/)
    assert.equal(await page.isDisabled('#gcPurgeBtn'), true)

    // 移除损坏文件后重新扫描 -> 执行清理，仅删除孤立 pngOrphan，历史 pngHist 依然完好可恢复
    fs.unlinkSync(corruptVersionPath)
    await page.click('#gcScanBtn')
    await page.waitForFunction(() => !document.getElementById('gcPurgeBtn')?.disabled)
    await page.click('#gcPurgeBtn')
    await page.waitForFunction(() => (document.querySelector('#gcScanReport')?.textContent || '').includes('未被任何范围引用：0'))

    const orphanGone = await fetch(`${url}/projects/${v1.id}/objects/${pngOrphan.hash}`)
    assert.equal(orphanGone.status, 404)
    const histIntact = await fetch(`${url}/projects/${v1.id}/objects/${pngHist.hash}`)
    assert.equal(histIntact.status, 200)
    const histBytes = new Uint8Array(await histIntact.arrayBuffer())
    assert.equal(sha256(histBytes), pngHist.hash)
  })
})
