import { validateDocument, MAX_NAME_LEN } from '../core/schema.js'
import { validateMapDimensions } from '../map/document.js'
import { createStableAssetId, inspectPngBytes } from '../assets/library.js'
import { analyzeTransparentFrames, computeSlicePlan } from '../assets/slice.js'
import { decodePngToRgba } from '../pixel/document.js'

const MAX_CELLS = 4_000_000
const MAX_JSON_BYTES = 32 * 1024 * 1024
const MAX_GID = 0x0fffffff
const decoder = new TextDecoder('utf-8', { fatal: true })

function check(ok, path, message) {
  if (!ok) throw new Error(path + ' · ' + message)
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function number(value, path, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, path, '整数超出允许范围')
  return value
}

function name(value, fallback, path) {
  const text = value || fallback
  check(typeof text === 'string' && text.trim() && text.length <= MAX_NAME_LEN, path, '名称无效或过长')
  return text
}

function metadata(value, omit) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !omit.includes(key)))
}

export function resolveTiledPath(from, relative) {
  check(typeof relative === 'string' && relative.trim() && !/^(?:[a-z]:|[/\\])|[:\0]/i.test(relative),
    from || '文件', '必须使用相对路径')
  const parts = from ? from.split('/').slice(0, -1) : []
  for (const part of relative.replaceAll('\\', '/').split('/')) {
    if (part === '.' || !part) continue
    if (part === '..') {
      check(parts.length, from, '路径超出所选目录')
      parts.pop()
    } else parts.push(part.normalize('NFC'))
  }
  check(parts.length, from, '文件路径为空')
  return parts.join('/')
}

export function indexTiledFiles(files) {
  const result = new Map()
  for (const file of files) {
    const path = resolveTiledPath('', file.webkitRelativePath || file.name)
    check(!result.has(path), path, '文件路径重复，请选择共同父目录')
    result.set(path, file)
  }
  return result
}

async function bytesAt(files, path, limit) {
  const file = files.get(path)
  check(file, path, '缺少文件')
  check((file.size ?? file.byteLength) <= limit, path, '文件过大')
  return file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer())
}

async function jsonAt(files, path) {
  const bytes = await bytesAt(files, path, MAX_JSON_BYTES)
  let value
  try {
    value = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new Error(path + ' · JSON 或 UTF-8 无效')
  }
  check(object(value) && Object.keys(value).length, path, '空对象或非 JSON 对象')
  return value
}

function property(item, key, path) {
  const properties = item.properties ?? []
  check(Array.isArray(properties) && properties.every(p => object(p) && typeof p.name === 'string'), path, '属性列表无效')
  const entry = properties.find(p => p.name === key)
  if (!entry) return undefined
  check(typeof entry.value === 'boolean', path, key + ' 必须为布尔值')
  return entry.value
}

async function readTileset(files, mapPath, ref, index, objects) {
  const path = 'tilesets[' + index + ']'
  check(object(ref), path, '图集描述无效')
  const firstgid = number(ref.firstgid, path + '.firstgid', 1, MAX_GID)
  const external = ref.source !== undefined
  const source = external ? resolveTiledPath(mapPath, ref.source) : mapPath
  if (external) check(/\.tsj$/i.test(source), source, '仅支持外部 TSJ')
  const set = external ? await jsonAt(files, source) : ref
  check(set.type === undefined || set.type === 'tileset', source, '图集类型错误')
  check(!set.tileoffset?.x && !set.tileoffset?.y && !set.transparentcolor,
    source, '不支持图集偏移或透明色等特殊设置')
  check(typeof set.image === 'string' && /\.png$/i.test(set.image), source, '需要单张 PNG 图集')
  const image = resolveTiledPath(source, set.image)
  const bytes = await bytesAt(files, image, 16 * 1024 * 1024)
  const info = inspectPngBytes(bytes)
  check(info.ok, image, info.reason)
  const { width, height, sha256 } = info
  check((set.imagewidth ?? width) === width && (set.imageheight ?? height) === height, image, '声明尺寸与 PNG 不符')
  const margin = number(set.margin ?? 0, source + '.margin')
  const spacing = number(set.spacing ?? 0, source + '.spacing')
  const plan = computeSlicePlan(width, height, {
    cellW: number(set.tilewidth, source + '.tilewidth', 1),
    cellH: number(set.tileheight, source + '.tileheight', 1),
    marginLeft: margin, marginRight: margin, marginTop: margin, marginBottom: margin,
    spacingX: spacing, spacingY: spacing
  })
  check(plan.ok, source, plan.reason)
  check(set.columns === plan.cols && set.tilecount === plan.totalFrames, source, '列数或瓦片总数与图集不符')
  check(firstgid + plan.totalFrames - 1 <= MAX_GID, source, '图集编号超出范围')
  let pixels
  try {
    pixels = (await decodePngToRgba(bytes)).pixels
  } catch (error) {
    throw new Error(image + ' · ' + error.message)
  }
  const { frames, transparentCount } = analyzeTransparentFrames(plan, pixels, width, height)
  const tiles = set.tiles ?? []
  check(Array.isArray(tiles), source, 'tiles 必须是数组')
  const ids = new Set()
  for (const item of tiles) {
    check(object(item) && !item.animation && !item.image && !item.objectgroup, source, '不支持动画、集合图集或瓦片对象组')
    const id = number(item.id, source + '.tiles.id', 0, frames.length - 1)
    check(!ids.has(id), source, '重复瓦片编号')
    ids.add(id)
    const solid = property(item, 'solid', source)
    if (solid !== undefined) frames[id].solid = solid
  }
  const asset = {
    id: createStableAssetId(), name: name(set.name, image.split('/').at(-1), source),
    kind: 'tileset', source: image, sourceHash: sha256, currentHash: sha256,
    width, height, tags: ['Tiled'], frames,
    sliceConfig: { ...plan.params, cols: plan.cols, rows: plan.rows, transparentCount, ignoreRemainder: plan.hasRemainder },
    extensions: { tiled: { firstgid, source: external ? source : null, descriptor: set } }
  }
  objects.set(sha256, bytes)
  return { firstgid, asset }
}

export function decodeGid(raw, sets, path = 'gid') {
  number(raw, path, 0, 0xffffffff)
  if (raw === 0) return null
  const gid = raw & MAX_GID
  const set = sets.findLast(s => s.firstgid <= gid)
  const frame = set?.asset.frames[gid - set.firstgid]
  check(frame, path, 'GID ' + gid + ' 未对应图集帧')
  return {
    assetId: set.asset.id, frameId: frame.id,
    h: Boolean(raw & 0x80000000), v: Boolean(raw & 0x40000000), d: Boolean(raw & 0x20000000)
  }
}

function readObject(item, path, map, layerId) {
  check(object(item) && Object.keys(item).length, path, '空对象')
  check(item.gid === undefined && !item.template && !item.rotation && !item.ellipse && !item.polygon &&
    !item.polyline && !item.text && !item.capsule, path, '仅支持点和无旋转矩形对象')
  const { x, y, width = 0, height = 0 } = item
  check([x, y, width, height].every(n => Number.isFinite(n) && n >= 0), path, '对象位置或大小无效')
  const { tileWidth: tw, tileHeight: th } = map
  check(x < map.width * tw && y < map.height * th &&
    x + width <= map.width * tw && y + height <= map.height * th, path, '对象超出地图')
  check((item.name === undefined || typeof item.name === 'string') &&
    (item.visible === undefined || typeof item.visible === 'boolean'), path, '对象名称或显隐无效')
  const type = item.class || item.type
  check(type === undefined || typeof type === 'string', path, '对象类型无效')
  const kind = ['spawn', 'anchor', 'hotspot'].includes(type) ? type : 'tiled'
  const obj = {
    id: 'tiled_object_' + number(item.id, path + '.id', 1), kind,
    x: Math.floor(x / tw), y: Math.floor(y / th),
    offsetX: x % tw, offsetY: y % th, label: item.name || type || '',
    extensions: { tiled: { layerId, object: item } }
  }
  if (kind === 'hotspot') {
    check(width > 0 && height > 0 && !obj.offsetX && !obj.offsetY && !(width % tw) && !(height % th),
      path, '热点须与格边界对齐')
    obj.width = width / tw
    obj.height = height / th
  }
  return obj
}

function preflight(input, path) {
  check(input.type === 'map' && input.orientation === 'orthogonal', path, '仅支持正交地图')
  check(input.infinite === undefined || input.infinite === false, path, '不支持无限块地图')
  check(input.renderorder === undefined || input.renderorder === 'right-down', path, '不支持该绘制顺序')
  const dims = validateMapDimensions(input.width, input.height, input.tilewidth, input.tileheight)
  check(dims.ok && [input.width, input.height, input.tilewidth, input.tileheight].every(Number.isInteger),
    path, dims.reason || '地图尺寸必须是整数')
  check(Array.isArray(input.layers) && input.layers.length, path, '缺少图层')
  check(Array.isArray(input.tilesets), path, '缺少 tilesets 数组')
  const layerIds = new Set()
  let cells = 0
  for (const [i, layer] of input.layers.entries()) {
    const where = 'layers[' + i + ']'
    check(object(layer), where, '无效图层')
    const id = number(layer.id, where + '.id', 1)
    check(!layerIds.has(id), where, '图层 ID 重复')
    layerIds.add(id)
    check(!layer.chunks && !layer.x && !layer.y && !layer.offsetx && !layer.offsety &&
      (layer.opacity ?? 1) === 1 && (layer.parallaxx ?? 1) === 1 && (layer.parallaxy ?? 1) === 1 &&
      !layer.tintcolor && (layer.blendmode ?? 'normal') === 'normal', where, '不支持块、偏移、透明度或特殊绘制')
    check(layer.visible === undefined || typeof layer.visible === 'boolean', where, '显隐值无效')
    if (layer.type === 'objectgroup') {
      check(Array.isArray(layer.objects), where, '缺少对象数组')
      continue
    }
    check(layer.type === 'tilelayer', where, '不支持该图层类型')
    check(!layer.compression && !layer.encoding && Array.isArray(layer.data), where, '仅支持未压缩的数字数组')
    check(layer.width === dims.width && layer.height === dims.height &&
      layer.data.length === dims.width * dims.height, where, '图层尺寸或数据长度不符')
    cells += layer.data.length
    check(cells <= MAX_CELLS, where, '瓦片层合计超过 400 万格')
  }
  check(cells, path, '缺少瓦片层')
  return dims
}

export async function readTiledMap(files, mapPath) {
  const input = await jsonAt(files, mapPath)
  const dims = preflight(input, mapPath)
  const objects = new Map()
  const sets = []
  for (const [index, ref] of input.tilesets.entries()) {
    const set = await readTileset(files, mapPath, ref, index, objects)
    const prior = sets.at(-1)
    check(!prior || set.firstgid >= prior.firstgid + prior.asset.frames.length, 'tilesets[' + index + ']', '图集编号重叠或未按升序排列')
    sets.push(set)
  }
  const map = {
    id: 'map_' + crypto.randomUUID(), name: name(input.name, mapPath.split('/').at(-1).replace(/\.(tmj|json)$/i, ''), mapPath),
    width: dims.width, height: dims.height, tileWidth: dims.tileWidth, tileHeight: dims.tileHeight,
    layers: [], collision: Array(dims.width * dims.height).fill(null), objects: [],
    extensions: { tiled: {
      source: mapPath, metadata: metadata(input, ['layers', 'tilesets']),
      tilesets: sets.map(({ firstgid, asset }) => ({ firstgid, assetId: asset.id })),
      layers: input.layers.map(layer => metadata(layer, ['data', 'objects']))
    } }
  }
  const collision = input.properties?.find(p => p.name === 'packforge.collision')
  if (collision) {
    let values
    try {
      values = JSON.parse(collision.value)
    } catch {
      throw new Error('碰撞数据不是有效 JSON')
    }
    check(Array.isArray(values) && values.length === map.collision.length &&
      values.every(value => value === 0 || value === 1), mapPath, '碰撞数据无效')
    map.collision = values
  }
  const warnings = new Set()
  let hasProperties = Boolean(input.properties?.length || sets.some(s => {
    const descriptor = s.asset.extensions.tiled.descriptor
    return descriptor.properties?.length || descriptor.tiles?.some(t => t.properties?.length)
  }))
  for (const [i, layer] of input.layers.entries()) {
    const where = 'layers[' + i + ']'
    hasProperties ||= Boolean(layer.properties?.length)
    if (layer.type === 'objectgroup') {
      for (const [j, item] of layer.objects.entries()) {
        const obj = readObject(item, where + '.objects[' + j + ']', map, layer.id)
        if (layer.visible === false || item.visible === false) obj.visible = false
        map.objects.push(obj)
        hasProperties ||= Boolean(item.properties?.length)
        if (obj.kind === 'tiled') warnings.add('未识别的对象类型保留为通用对象')
      }
      continue
    }
    const cells = layer.data.map((raw, j) => {
      const cell = decodeGid(raw, sets, where + '.data[' + j + ']')
      if (raw & 0x10000000) warnings.add('已清除正交地图的第 29 位旋转标记')
      return cell
    })
    map.layers.push({
      id: 'tiled_layer_' + layer.id, name: name(layer.name, '图层 ' + layer.id, where),
      visible: layer.visible !== false, locked: layer.locked === true,
      occludes: property(layer, 'occludes', where) ?? false, cells,
      extensions: { tiled: { layerId: layer.id } }
    })
  }
  if (hasProperties) warnings.add('保留自定义属性，识别 solid、occludes 和 PackForge 碰撞数据')
  if (sets.some(s => s.asset.frames[0].w !== dims.tileWidth || s.asset.frames[0].h !== dims.tileHeight)) {
    warnings.add('图集切片尺寸与地图格不同，预览按地图格缩放，保留原图与切片尺寸')
  }
  const assets = sets.map(s => s.asset)
  return { map, assets, objects, warnings: [...warnings] }
}

export function appendTiledMap(doc, plan) {
  const next = { ...doc, assets: [...doc.assets, ...plan.assets], maps: [...doc.maps, plan.map] }
  const checked = validateDocument(next)
  check(checked.ok, checked.issues[0]?.path, '转换后文档结构无效')
  return next
}