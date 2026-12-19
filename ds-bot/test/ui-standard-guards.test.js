// Executable guards for prose rules previously living only in docs/design/ui-standard.md
// and .agents/skills/ui-interaction-audit/SKILL.md.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as acorn from 'acorn'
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
    if (!existsSync(root.dir)) continue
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
  const hoverBlock = /@media \(hover:hover\) and \(prefers-reduced-motion:no-preference\)\{([\s\S]*?)\r?\n\}/.exec(SHELL_CSS)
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
    if (!existsSync(root.dir)) continue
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
    const abs = join(REPO, rel)
    if (!existsSync(abs)) continue
    const text = readFileSync(abs, 'utf8')
    assert.match(text, /import \{ OverlayBoundary \} from/, `${rel} must import OverlayBoundary`)
    for (const surface of ['settings', 'menu', 'palette', 'releaseNotesOpen']) {
      const re = new RegExp(`${surface}\\s*\\?\\s*h\\(OverlayBoundary\\b`)
      assert.match(text, re, `${rel}: ${surface} overlay must be wrapped in OverlayBoundary`)
    }
  }
})

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const [k, v] of Object.entries(node)) {
    if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    if (Array.isArray(v)) {
      for (const item of v) if (item && typeof item.type === 'string') walkAst(item, visit)
    } else if (v && typeof v.type === 'string') {
      walkAst(v, visit)
    }
  }
}

function propKeyName(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null
  if (prop.key.type === 'Identifier') return prop.key.name
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value
  return null
}

function staticString(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? ''
  }
  return null
}

function staticNumber(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')
    && node.argument?.type === 'Literal' && typeof node.argument.value === 'number') {
    return node.operator === '-' ? -node.argument.value : node.argument.value
  }
  return null
}

function parseJs(source) {
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
}

export function findBareNumericEscapePriority(file, source) {
  const hits = []
  walkAst(parseJs(source), (node) => {
    if (node.type !== 'Property' || propKeyName(node) !== 'escapePriority') return
    const num = staticNumber(node.value)
    if (num !== null) hits.push(`${file}: bare numeric escapePriority:${num} (use ESCAPE_PRIORITY.* constant)`)
  })
  return hits
}

export function findUnlayeredAlertDialogs(file, source) {
  const hits = []
  walkAst(parseJs(source), (node) => {
    if (node.type !== 'CallExpression' || node.arguments.length < 2) return
    const callee = node.callee?.type === 'Identifier' ? node.callee.name : ''
    if (callee !== 'h' && callee !== 'createElement') return
    if (node.arguments[0]?.type !== 'Identifier' || node.arguments[0].name !== 'Dialog') return
    const props = node.arguments[1]
    if (!props || props.type !== 'ObjectExpression') return
    const map = new Map()
    for (const p of props.properties) {
      const k = propKeyName(p)
      if (k) map.set(k, p.value)
    }
    if (staticString(map.get('role')) !== 'alertdialog') return
    const variant = staticString(map.get('variant'))
    if (variant === 'inline' || variant === 'confirm') return
    if (staticString(map.get('layer')) === 'ALERT') return
    hits.push(`${file}: modal alertdialog must use variant:'confirm' or explicit layer:'ALERT'`)
  })
  return hits
}

test('Dialog callers use named ESCAPE_PRIORITY constants and layer modal alertdialogs above settings', () => {
  const barePriority = []
  const unlayeredAlerts = []
  for (const root of UI_SCAN_ROOTS) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!rel.endsWith('.js') || rel.startsWith('locales/')) continue
      const file = `${root.prefix}/${rel}`
      const text = readFileSync(join(root.dir, rel), 'utf8')
      barePriority.push(...findBareNumericEscapePriority(file, text))
      unlayeredAlerts.push(...findUnlayeredAlertDialogs(file, text))
    }
  }
  assert.deepEqual(barePriority, [])
  assert.deepEqual(unlayeredAlerts, [])

  // Negative & positive self-checks (from ablation recurring failure modes).
  assert.equal(findBareNumericEscapePriority('x.js', 'h(Dialog, { escapePriority: 40 })').length, 1)
  assert.equal(findBareNumericEscapePriority('x.js', '// escapePriority: 40\nh(Dialog, { escapePriority: ESCAPE_PRIORITY.ALERT })').length, 0)
  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'modal', dataAttrs: { 'data-x': '1' }, role: 'alertdialog', title: 'Reset?' })").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'confirm', title: 'Reset?' })").length, 0)
  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'inline', role: 'alertdialog' })").length, 0)
})
