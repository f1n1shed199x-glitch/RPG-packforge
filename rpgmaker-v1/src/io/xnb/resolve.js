// A draft is kept outside playable maps until its sheet references are resolved.
export function savedDrafts(doc) {
  return Array.isArray(doc.extensions?.xnbDrafts) ? doc.extensions.xnbDrafts : []
}

function pathKey(value) {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\.(png|xnb)$/i, '')
}

function matchKey(value) {
  const parts = pathKey(value).normalize('NFC').toLowerCase().split('/')
  const name = parts.pop()
  const season = /^(spring|summer|fall|autumn|winter)(?:_|$)/
  return {
    name: name.replace(/^(spring|summer|fall|autumn|winter)_/, ''),
    season: name.match(season)?.[1] ?? parts.at(-1)?.match(season)?.[1] ?? ''
  }
}

function candidates(sheet, assets) {
  const path = pathKey(sheet.imageSource)
  const key = matchKey(path)
  const matches = []
  for (const asset of assets) {
    const source = typeof asset.source === 'string' && asset.source ? asset.source : asset.name
    const candidate = matchKey(source)
    if (!key.name || candidate.name !== key.name) continue
    matches.push({ asset, exact: path.includes('/') && pathKey(source) === path,
      seasonal: candidate.season !== key.season })
  }
  return matches.sort((a, b) => Number(b.exact) - Number(a.exact))
}

export function resolveSheets(map, assets, bindings = []) {
  const sheets = new Map(map.extensions.tbin.tileSheets.map(sheet => [sheet.id, sheet]))
  const locations = new Map()
  for (const layer of map.layers) {
    for (const tile of layer.extensions.tbin.tiles) {
      const frames = tile.kind === 'animated' ? tile.frames : [tile]
      for (const frame of frames) {
        const id = frame.sheetId
        if (!sheets.has(id)) sheets.set(id, { id, imageSource: id, missing: true })
        if (!locations.has(id)) locations.set(id, [])
        locations.get(id).push({ layer: layer.name, x: tile.x, y: tile.y, tileIndex: frame.tileIndex })
      }
    }
  }
  return Array.from(sheets.values(), sheet => {
    const saved = bindings.find(b => b.sheetId === sheet.id)
    const matches = candidates(sheet, assets)
    const exact = matches.filter(m => m.exact)
    const single = exact.length === 1 ? exact[0] :
      matches.length === 1 && !matches[0].seasonal ? matches[0] : null
    const asset = saved ? assets.find(a => a.id === saved.assetId) : sheet.missing ? null : single?.asset
    return {
      sheet, locations: locations.get(sheet.id) ?? [], candidates: matches.map(m => m.asset),
      asset, mode: saved?.mode ?? (single?.exact ? 'exact' : 'normalized'),
      status: asset ? 'bound' : saved || !matches.length ? 'missing' : 'choose'
    }
  })
}

export function saveBindings(doc, draft, resolved) {
  const bindings = resolved.filter(row => row.asset).map(row => ({
    sheetId: row.sheet.id, assetId: row.asset.id, mode: row.mode
  }))
  const saved = { ...draft, bindings }
  const others = savedDrafts(doc).filter(d => d.map.id !== draft.map.id)
  return { ...doc, extensions: { ...doc.extensions, xnbDrafts: [...others, saved] } }
}

export function assertResolvedSheets(doc) {
  for (const draft of savedDrafts(doc)) {
    const missing = resolveSheets(draft.map, doc.assets, draft.bindings).filter(row =>
      !row.asset || !draft.bindings.some(b => b.sheetId === row.sheet.id))
    if (missing.length) {
      const names = missing.map(row => row.sheet.imageSource || row.sheet.id)
      throw new Error('地图草稿尚未绑定图集 · ' + draft.map.name + ' · ' + names.join('、'))
    }
  }
}