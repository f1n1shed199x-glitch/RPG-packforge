import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { serve } from '../../server.js'

const require = createRequire(import.meta.url)

export function loadPlaywrightCore() {
  const override = process.env.PW_CORE?.trim()
  if (override) {
    const resolved = path.resolve(override)
    try {
      return require(resolved)
    } catch (err) {
      const wrapped = new Error(`[阻塞] PW_CORE 指定的 playwright-core 无法加载 (${resolved}): ${err.message}`)
      wrapped.code = 'ERR_PW_CORE_LOAD'
      wrapped.cause = err
      throw wrapped
    }
  }
  return require('playwright-core')
}

function defaultFallbackExecutables(chromium) {
  const candidates = []
  try {
    const bundled = chromium.executablePath?.()
    if (bundled) candidates.push(bundled)
  } catch {
    // ignore if executablePath is unavailable
  }
  if (process.platform === 'linux') {
    candidates.push(
      '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    )
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files'
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
    candidates.push(
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
    )
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  }
  return [...new Set(candidates.filter(Boolean))]
}

export async function launchBrowser(options = {}) {
  const { chromium } = loadPlaywrightCore()
  const explicitPath = options.executablePath ?? process.env.CHROME_PATH ?? process.env.PW_EXECUTABLE_PATH
  const launchBase = {
    headless: options.headless ?? true,
    ...(process.platform === 'linux' ? { chromiumSandbox: false } : {})
  }

  if (explicitPath !== undefined && String(explicitPath).trim() !== '') {
    const resolved = path.resolve(String(explicitPath).trim())
    if (!fs.existsSync(resolved)) {
      const err = new Error(`[阻塞] 未找到可用 Chrome/Chromium：显式路径不存在 (${resolved})。请安装 Chrome 或修正 CHROME_PATH。`)
      err.code = 'ERR_BROWSER_MISSING'
      throw err
    }
    return chromium.launch({ ...launchBase, executablePath: resolved })
  }

  const tried = []
  if (!options.disableChannelChrome) {
    try {
      return await chromium.launch({ ...launchBase, channel: 'chrome' })
    } catch (err) {
      tried.push(`channel=chrome (${err.message.split('\n')[0]})`)
    }
  }

  if (options.allowFallback !== false) {
    const fallbacks = options.fallbackPaths ?? defaultFallbackExecutables(chromium)
    for (const candidate of fallbacks) {
      if (fs.existsSync(candidate)) {
        return chromium.launch({ ...launchBase, executablePath: candidate })
      }
      tried.push(`path=${candidate} (不存在)`)
    }
  }

  const err = new Error(
    `[阻塞] 未找到可用 Chrome/Chromium 浏览器，无法执行浏览器测试。已检查: ${tried.join('; ') || '无候选路径'}。请安装 Chrome 或设置 CHROME_PATH 指向浏览器可执行文件。`
  )
  err.code = 'ERR_BROWSER_MISSING'
  throw err
}

export async function withTempServer(fn, serverOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-test-'))
  const server = serve(root, 0, serverOptions)
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const url = 'http://127.0.0.1:' + server.address().port
    return await fn({ server, url, root })
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

export async function withBrowserSession(fn, options = {}) {
  return withTempServer(async ({ server, url, root }) => {
    const browser = await launchBrowser(options.launchOptions)
    let page = null
    const pageErrors = []
    try {
      page = await browser.newPage()
      page.setDefaultTimeout(options.timeout ?? 15000)
      page.on('pageerror', err => pageErrors.push(err.message || String(err)))
      const result = await fn({ page, url, root, server, browser, pageErrors })
      if (!options.allowPageErrors) {
        assert.equal(pageErrors.length, 0, `检测到未捕获页面错误 (pageerror): ${pageErrors.join(' | ')}`)
      }
      return result
    } finally {
      if (page) {
        try { await page.close() } catch { /* ignore cleanup error */ }
      }
      try { await browser.close() } catch { /* ignore cleanup error */ }
    }
  }, options.serverOptions)
}

// Pure-Node PNG encoder for self-contained fixtures (RGBA8, non-interlaced)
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
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}

export function makeSyntheticPngBuffer(width, height, rgbaBytes) {
  assert.equal(rgbaBytes.length, width * height * 4, 'RGBA buffer size mismatch')
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4)
    raw[rowStart] = 0 // filter type None
    Buffer.from(rgbaBytes.buffer, rgbaBytes.byteOffset + y * width * 4, width * 4).copy(raw, rowStart + 1)
  }
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

export function readPngHeader(buf) {
  assert(buf.length >= 24, 'PNG buffer too short')
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'Invalid PNG signature')
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', 'Missing IHDR chunk')
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25]
  }
}

export function makeSyntheticTextureXnbBuffer(width = 16, height = 16, fillRgba = null) {
  const reader = 'Microsoft.Xna.Framework.Content.Texture2DReader'
  const pixelBytes = fillRgba ? Buffer.from(fillRgba) : Buffer.alloc(width * height * 4, 255)
  assert.equal(pixelBytes.length, width * height * 4, 'XNB texture pixel size mismatch')
  const meta = Buffer.from(new Uint32Array([0, width, height, 1, pixelBytes.length]).buffer)
  const bytes = Buffer.concat([
    Buffer.from('XNBw'),
    Buffer.from([5, 0, 0, 0, 0, 0, 1, reader.length]),
    Buffer.from(reader),
    Buffer.alloc(5),
    Buffer.from([1]),
    meta,
    pixelBytes
  ])
  bytes.writeUInt32LE(bytes.length, 6)
  return bytes
}
