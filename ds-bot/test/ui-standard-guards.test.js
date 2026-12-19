// Executable guards for prose rules previously living only in docs/design/ui-standard.md
// and .agents/skills/ui-interaction-audit/SKILL.md.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { SHELL_CSS } from '../src/client/styles.js'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const UI_SCAN_ROOTS = [
  { prefix: 'ds-bot/src/client', dir: join(PLUGIN, 'src', 'client'), exts: ['.js'] },
  { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src'), exts: ['.js', '.css'] },
]

// Frozen baseline of legacy off-scale font-weights (outside 400/500/600/normal/inherit).
// Ratchet-down only: introducing a new off-scale weight (e.g. 700, 800, bold, 450, 650) fails CI.
const LEGACY_OFF_SCALE_WEIGHTS = Object.freeze({
  'app/ui/src/app.css': { '650': 4, '700': 2 },
  'app/ui/src/message-parity.css': { '450': 1 },
  'ds-bot/src/client/model-menu.js': { '450': 2 },
  'ds-bot/src/client/side-app-styles.js': { '540': 1 },
  'ds-bot/src/client/styles.js': { '450': 5, '650': 3 },
})
const ALLOWED_WEIGHTS = new Set(['400', '500', '600', 'normal', 'inherit'])

export function findShortHoverDelays(file, source) {
  const hits = []
  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (!/\b(?:onMouseEnter|onPointerEnter)\b/.test(lines[i])) continue
    const block = lines.slice(i, i + 8).join(' ')
    const m = /setTimeout\s*\([^,]+,\s*(\d+)\s*\)/.exec(block)
    if (m && Number(m[1]) > 0 && Number(m[1]) < 250) {
      hits.push(`${file}:${i + 1} hardcoded ${m[1]}ms hover timeout (use HOVER_TIMING / useHoverIntent / HoverTip)`)
    }
  }
  return hits
}

export function findOffScaleFontWeights(file, source) {
  const counts = {}
  for (const m of source.matchAll(/font-weight\s*:\s*([a-z0-9]+)/gi)) {
    const val = m[1].toLowerCase()
    if (ALLOWED_WEIGHTS.has(val) || val === 'var') continue
    counts[val] = (counts[val] ?? 0) + 1
  }
  return counts
}

test('icons.js keeps canonical 20x20 viewBox and zero hardcoded hex/rgb colors', () => {
  const iconsSource = readFileSync(join(PLUGIN, 'src', 'client', 'icons.js'), 'utf8')
  const viewBoxes = [...iconsSource.matchAll(/viewBox\s*[:=]\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  assert.ok(viewBoxes.length > 0, 'expected SVG viewBox definitions in icons.js')
  assert.deepEqual([...new Set(viewBoxes)], ['0 0 20 20'])
  assert.deepEqual([...iconsSource.matchAll(/#[0-9a-f]{3,8}\b|\brgba?\(/gi)].map(m => m[0]), [])
})

test('client and desktop UI never hardcode short (<250ms) hover timeouts on enter handlers', () => {
  const violations = []
  for (const root of UI_SCAN_ROOTS) {
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!rel.endsWith('.js') || rel.startsWith('locales/')) continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findShortHoverDelays(`${root.prefix}/${rel}`, text))
    }
  }
  assert.deepEqual(violations, [])

  // Negative self-check: detector catches hardcoded short hover timeout.
  const synthetic = 'const el = h("div", { onMouseEnter: () => { timer = setTimeout(() => setOpen(true), 120) } })'
  assert.equal(findShortHoverDelays('synthetic.js', synthetic).length, 1)
})

test('CJK typography rules exempt code blocks from text-autospace/text-spacing-trim and prevent button wrapping', () => {
  assert.match(SHELL_CSS, /text-autospace:\s*normal/)
  assert.match(SHELL_CSS, /:is\(pre,code,kbd,samp\)[^}]*text-autospace:\s*no-autospace;\s*text-spacing-trim:\s*space-all/)
  assert.match(SHELL_CSS, /:is\(\.bt-mini,\.bt-q-submit,\.bt-q-btn,\.bt-ov-link,\.bt-more\)\{white-space:\s*nowrap\}/)
})

test('icon hover micro-motions stay gated by hover + reduced-motion + data-bt-effects and exclude dense bars/menus', () => {
  const hoverBlock = /@media \(hover:hover\) and \(prefers-reduced-motion:no-preference\)\{([\s\S]*?)\n\}/.exec(SHELL_CSS)
  assert.ok(hoverBlock, 'expected gated hover micro-motion media block in SHELL_CSS')
  const body = hoverBlock[1]
  assert.match(body, /body:not\(\[data-bt-effects=reduced\]\):not\(\[data-bt-effects=off\]\)/)
  assert.match(body, /:not\(\[data-spinning\]\):hover \.bt-ico-reset/)
  for (const forbidden of ['.bt-tools', '.bt-menu', '.bt-account-menu']) {
    assert.equal(body.includes(forbidden), false, `icon micro-motion must never target dense bar/menu ${forbidden}`)
  }
})

test('circular status dots and badges declare corner-shape: round against DSH superellipse', () => {
  const dotFiles = [
    join(PLUGIN, 'src', 'client', 'ui', 'deep-view.js'),
    join(PLUGIN, 'src', 'client', 'ui', 'island.js'),
    join(PLUGIN, 'src', 'client', 'feedback.js'),
  ]
  for (const file of dotFiles) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/\.[\w-]*dot[\w-]*[^{]*\{([^}]+)\}/g)) {
      if (/border-radius:\s*50%/.test(m[1])) {
        assert.match(m[1], /corner-shape:\s*round/, `${file}: circular dot rule must declare corner-shape:round`)
      }
    }
  }
})

test('font-weight scale (400/500/600) never regresses beyond frozen legacy counts', () => {
  const regressions = []
  for (const root of UI_SCAN_ROOTS) {
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!root.exts.some(ext => rel.endsWith(ext)) || rel.startsWith('locales/')) continue
      const file = `${root.prefix}/${rel}`
      const counts = findOffScaleFontWeights(file, readFileSync(join(root.dir, rel), 'utf8'))
      const allowed = LEGACY_OFF_SCALE_WEIGHTS[file] ?? {}
      for (const [weight, count] of Object.entries(counts)) {
        const cap = allowed[weight] ?? 0
        if (count > cap) regressions.push(`${file}: font-weight:${weight} count ${count} > frozen cap ${cap}`)
      }
    }
  }
  assert.deepEqual(regressions, [])
  assert.deepEqual(findOffScaleFontWeights('x.css', '.a{font-weight:700;font-weight:600}'), { '700': 1 })
})

test('global modals and settings surfaces stay wrapped in OverlayBoundary in plugin and desktop shells', () => {
  for (const rel of ['ds-bot/src/client/overlays.js', 'app/ui/src/overlays-lazy.js']) {
    const text = readFileSync(join(REPO, rel), 'utf8')
    assert.match(text, /import \{ OverlayBoundary \} from/, `${rel} must import OverlayBoundary`)
    for (const surface of ['settings', 'menu', 'palette', 'releaseNotesOpen']) {
      const re = new RegExp(`${surface}\\s*\\?\\s*h\\(OverlayBoundary\\b`)
      assert.match(text, re, `${rel}: ${surface} overlay must be wrapped in OverlayBoundary`)
    }
  }
})
