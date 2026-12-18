import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const appDir = fileURLToPath(new URL('..', import.meta.url))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))

const dir = mkdtempSync(join(tmpdir(), 'dsb-img-scroll-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })

const entryCode = `
  export { createElement, act } from 'react'
  export { createRoot } from 'react-dom/client'
  export { createImageSizeCache, imageSizeCache, isInlineImageUrl, previewImageCache, reservedImageStyle } from './ui/src/image-cache.js'
  export { DeliveredImage, UserImageThumb } from './ui/src/delivered-image.js'
  export { MarkdownImage, MarkdownImageSession } from './ui/src/markdown-image.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'image-scroll-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /ds-bot\/src\/client\/api\.js$/ }, () => ({ path: 'api.js', namespace: 'img-stub' }))
      bundler.onLoad({ filter: /^api\.js$/, namespace: 'img-stub' }, () => ({
        contents: 'export const call = (...args) => globalThis.__imgScrollCall(...args)\n',
        loader: 'js',
      }))
    },
  }],
})

const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const {
  createElement: h,
  act,
  createRoot,
  createImageSizeCache,
  imageSizeCache,
  isInlineImageUrl,
  previewImageCache,
  reservedImageStyle,
  DeliveredImage,
  UserImageThumb,
  MarkdownImage,
  MarkdownImageSession,
} = await import(pathToFileURL(bundlePath).href)

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='

const flush = async (ticks = 16) => {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

function mount(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(element))
  return {
    host,
    unmount() { act(() => root.unmount()); host.remove() },
  }
}

test('createImageSizeCache tracks bounded LRU dimensions and isInlineImageUrl detects data/blob URLs', () => {
  const sizes = createImageSizeCache({ maxEntries: 2 })
  assert.equal(sizes.set('bad', 0, 100), null)
  assert.equal(sizes.set('a', 800.4, 600.6)?.width, 800)
  assert.equal(sizes.peek('a')?.height, 601)
  sizes.set('b', 400, 300)
  assert.deepEqual(sizes.get('a'), { width: 800, height: 601 })
  sizes.set('c', 500, 500)
  assert.equal(sizes.peek('b'), null, 'LRU evicts least recently used entry')
  assert.deepEqual(sizes.peek('a'), { width: 800, height: 601 })
  assert.deepEqual(sizes.peek('c'), { width: 500, height: 500 })

  assert.equal(isInlineImageUrl('data:image/png;base64,AA=='), true)
  assert.equal(isInlineImageUrl('blob:http://127.0.0.1/abc'), true)
  assert.equal(isInlineImageUrl('https://example.com/a.png'), false)
  assert.equal(isInlineImageUrl(null), false)

  assert.equal(reservedImageStyle(null, '220px'), undefined)
  const style = reservedImageStyle({ width: 800, height: 600 }, 'min(460px, 60vh)')
  assert.equal(style?.aspectRatio, '800 / 600')
  assert.match(style?.width ?? '', /^min\(100%, 800px, calc\(\(min\(460px, 60vh\)\) \* 1\.333/)
})

test('DeliveredImage caches blob URLs and natural dimensions across virtual unmount/remount', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  let createdCount = 0
  const revoked = []
  URL.createObjectURL = () => `blob:test-delivered-${++createdCount}`
  URL.revokeObjectURL = (u) => revoked.push(u)
  let downloadCalls = 0
  globalThis.__imgScrollCall = async (endpoint) => {
    assert.equal(endpoint, 'file-download')
    downloadCalls += 1
    return { mime: 'image/png', size: 68, offset: 0, done: true, bytes: PNG_B64 }
  }
  try {
    const card = h('div', { className: 'dsb-deliverable' }, 'chart.png')
    const actionUrl = 'present://file?sessionId=s-deliv&seq=10&index=0'
    const first = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    assert.ok(first.host.querySelector('[data-bt-img-pending]'), 'pending attribute is present while image loads')
    await flush()
    const img1 = first.host.querySelector('img')
    assert.ok(img1, 'delivered image renders after fetch')
    assert.equal(downloadCalls, 1)
    Object.defineProperty(img1, 'naturalWidth', { value: 800, configurable: true })
    Object.defineProperty(img1, 'naturalHeight', { value: 600, configurable: true })
    act(() => { img1.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.equal(first.host.querySelector('[data-bt-img-pending]'), null, 'pending attribute clears once decoded')
    first.unmount()
    assert.equal(revoked.length, 0, 'unmounting a virtualized DeliveredImage must not revoke its cached blob URL')

    // Remounting the same image renders immediately on frame 1 with cached URL and saved width/height.
    const second = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    const img2 = second.host.querySelector('img')
    assert.ok(img2, 'remounted DeliveredImage renders synchronously from previewImageCache')
    assert.equal(img2.getAttribute('src'), 'blob:test-delivered-1')
    assert.equal(img2.getAttribute('width'), '800')
    assert.equal(img2.getAttribute('height'), '600')
    assert.equal(second.host.querySelector('[data-bt-img-pending]'), null)
    assert.equal(second.host.querySelector('.dsb-deliverable'), null, 'remounted cached image does not flash file card')
    await flush()
    assert.equal(downloadCalls, 1, 'remounting cached DeliveredImage issues zero duplicate file-download RPCs')
    second.unmount()

    // Failed download clears data-bt-img-pending so the row height is not frozen forever.
    globalThis.__imgScrollCall = async () => { throw new Error('missing file') }
    const failed = mount(h(DeliveredImage, {
      card,
      actionUrl: 'present://file?sessionId=s-deliv&seq=11&index=0',
      name: 'missing.png',
      description: '',
    }))
    await flush()
    assert.equal(failed.host.querySelector('[data-bt-img-pending]'), null, 'failed DeliveredImage clears pending marker')
    failed.unmount()
  } finally {
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('WorkspaceImage caches local Markdown images and dimensions across virtual unmount/remount', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  let calls = 0
  globalThis.__imgScrollCall = async (endpoint) => {
    assert.equal(endpoint, 'markdown-image')
    calls += 1
    return { mime: 'image/png', bytes: PNG_B64 }
  }
  try {
    const el = () => h(MarkdownImageSession.Provider, { value: { sessionId: 's-md', botId: 'b1' } },
      h(MarkdownImage, { src: 'plot.png', alt: 'Plot' }))
    const first = mount(el())
    assert.ok(first.host.querySelector('[data-bt-img-pending]'), 'loading fallback marks data-bt-img-pending')
    await flush()
    const img1 = first.host.querySelector('img')
    assert.equal(img1?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    assert.equal(calls, 1)
    Object.defineProperty(img1, 'naturalWidth', { value: 640, configurable: true })
    Object.defineProperty(img1, 'naturalHeight', { value: 480, configurable: true })
    act(() => { img1.dispatchEvent({ type: 'load', bubbles: false }) })
    first.unmount()

    const second = mount(el())
    const img2 = second.host.querySelector('img')
    assert.equal(img2?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'remount renders synchronously from cache')
    assert.equal(img2?.getAttribute('width'), '640')
    assert.equal(img2?.getAttribute('height'), '480')
    assert.equal(second.host.querySelector('.dsb-md-img-fallback'), null, 'remount does not flash loading fallback')
    await flush()
    assert.equal(calls, 1, 'remounting cached WorkspaceImage issues zero duplicate markdown-image RPCs')
    second.unmount()

    // When the host returns a revision (`rev`), remount paints cached bytes immediately
    // and revalidates in the background via `knownRev` so replaced files update in place.
    const PNG_B64_V2 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    const payloads = []
    let mode = 'v1'
    globalThis.__imgScrollCall = async (_endpoint, payload) => {
      payloads.push(payload)
      if (mode === 'v1') return { mime: 'image/png', bytes: PNG_B64, rev: 'rev-1' }
      if (mode === 'unchanged') return { mime: 'image/png', unchanged: true, rev: 'rev-1' }
      return { mime: 'image/gif', bytes: PNG_B64_V2, rev: 'rev-2' }
    }
    const revEl = () => h(MarkdownImageSession.Provider, { value: { sessionId: 's-md-rev', botId: 'b1' } },
      h(MarkdownImage, { src: 'chart.png', alt: 'Chart' }))
    const r1 = mount(revEl())
    await flush()
    assert.equal(r1.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    r1.unmount()

    mode = 'unchanged'
    const r2 = mount(revEl())
    assert.equal(r2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'frame 1 uses cached bytes')
    await flush()
    assert.equal(payloads.at(-1)?.knownRev, 'rev-1')
    assert.equal(r2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    r2.unmount()

    mode = 'v2'
    const r3 = mount(revEl())
    assert.equal(r3.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'frame 1 still paints cached bytes without fallback flash')
    assert.equal(r3.host.querySelector('.dsb-md-img-fallback'), null)
    await flush()
    assert.equal(payloads.at(-1)?.knownRev, 'rev-1')
    assert.equal(r3.host.querySelector('img')?.getAttribute('src'), `data:image/gif;base64,${PNG_B64_V2}`, 'replaced workspace image updates in place')
    r3.unmount()

    // Transient network error on revalidation keeps cached bytes; explicit host refusal
    // (bot/forbidden) evicts the cache and switches to the unavailable fallback.
    globalThis.__imgScrollCall = async () => {
      throw Object.assign(new Error('offline'), { code: 'NETWORK', transport: true })
    }
    const r4 = mount(revEl())
    await flush()
    assert.equal(r4.host.querySelector('img')?.getAttribute('src'), `data:image/gif;base64,${PNG_B64_V2}`, 'transient network error preserves cached image')
    r4.unmount()

    globalThis.__imgScrollCall = async () => {
      throw Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden', transport: false })
    }
    const r5 = mount(revEl())
    await flush()
    assert.equal(r5.host.querySelector('img'), null, 'bot/forbidden revokes cached image display')
    assert.ok(r5.host.querySelector('.dsb-md-img-fallback'), 'bot/forbidden degrades to unavailable fallback')
    assert.equal(previewImageCache.peek('md-img:s-md-rev:b1:chart.png'), null, 'bot/forbidden evicts previewImageCache entry')
    r5.unmount()
  } finally {
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('UserImageThumb clears data-bt-img-pending once retry budget is exhausted', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn) => { fn(); return 0 }
  globalThis.clearTimeout = () => {}
  try {
    const view = mount(h(UserImageThumb, {
      sessionId: 's-uimg',
      attachment: { attachmentId: 'att-miss', name: 'missing.png' },
      loadImage: async () => null,
    }))
    await flush(24)
    assert.equal(view.host.querySelector('[data-bt-img-pending]'), null, 'exhausted UserImageThumb clears pending marker')
    view.unmount()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('SessionTranscript and Transcript guard pending image measurements, pre-sync anchor drift, EarlierParts scrollHeight guard, and upward scrollbar drag', () => {
  const sessionChat = readFileSync(join(appDir, 'ui', 'src', 'session-chat.js'), 'utf8')
  const transcript = readFileSync(join(appDir, 'ui', 'src', 'chat-transcript.js'), 'utf8')
  const appCss = readFileSync(join(appDir, 'ui', 'src', 'app.css'), 'utf8')
  assert.match(sessionChat, /el\.querySelector\?\.\('\[data-bt-img-pending\]'\)\s*!==\s*null/)
  assert.match(sessionChat, /reconcileAnchorDrift\(\)/)
  assert.match(sessionChat, /pickInnerAnchor\(child, scrollerTop, scrollerBottom\)/)
  assert.match(sessionChat, /Math\.abs\(curScrollHeight - anchor\.scrollHeight\)\s*<=\s*1/)
  assert.match(transcript, /delta < -1 && end >= prevEnd - 1 && dist > 1/)
  assert.match(appCss, /\.md_markdown img\{max-width:100%;height:auto;border-radius:6px\}/)
})
