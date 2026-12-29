import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { create } from '../../model.js'
import { withTempServer } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

test('临时目录随机端口创建、保存、版本冲突 409 与历史读回', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  await withTempServer(async ({ url, root }) => {
    const emptyList = await (await fetch(url + '/projects')).json()
    assert.deepEqual(emptyList, [])

    const v1 = create('渡口存储测试', true)
    const created = await postJson(url, { rev: 0, data: v1 })
    assert.equal(created.status, 200)
    assert.equal(created.body.rev, 1)
    const id = created.body.id
    assert.equal(fs.existsSync(path.join(root, id, '1.json')), true)

    const v2 = structuredClone(v1)
    v2.name = '渡口第二版'
    const saved = await postJson(url, { id, rev: 1, data: v2 })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.rev, 2)
    assert.deepEqual(saved.body.versions, [2, 1])

    // 过期版本写入应返回 409 且不覆盖 2.json
    const conflict = await postJson(url, { id, rev: 1, data: create('过期提交', true) })
    assert.equal(conflict.status, 409)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, id, '2.json'), 'utf8')).name, '渡口第二版')

    // 读取历史版本 1 应返回 v1 数据与最新 rev=2
    const oldRead = await postJson(url, { id, read: 1 })
    assert.equal(oldRead.status, 200)
    assert.equal(oldRead.body.rev, 2)
    assert.equal(oldRead.body.data.name, '渡口存储测试')
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得创建或改动真实 projects 目录')
})

test('非法输入 422/400/404 与损坏最新版本列表容错', async () => {
  await withTempServer(async ({ url, root }) => {
    const badDoc = await postJson(url, { rev: 0, data: { format: 1, name: '' } })
    assert.equal(badDoc.status, 422)

    const badId = await postJson(url, { id: '../escape', read: true })
    assert.equal(badId.status, 400)

    const notFound = await fetch(url + '/nonexistent')
    assert.equal(notFound.status, 404)

    // 构造最新版本损坏，列表应返回提示而不崩溃
    const created = await postJson(url, { rev: 0, data: create('正常版', true) })
    const id = created.body.id
    fs.writeFileSync(path.join(root, id, '2.json'), '{broken json')
    const list = await (await fetch(url + '/projects')).json()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, id)
    assert.equal(list[0].rev, 2)
    assert.match(list[0].name, /损坏/)
  })
})
