// Executable AST-backed guards for AGENTS.md Hard Rules 1 (DSH boundary), 5 (test data isolation),
// Git/PR authorship & changelog hygiene, and issue-triage CLI invariants.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as acorn from 'acorn'
import {
  evaluatePrHygiene,
  validateBranchName,
  validateChangelogGuard,
  validateCommitAuthorship,
} from '../../scripts/check-pr-hygiene.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const FORBIDDEN_DSH_SPEC_RE = /^(?:@deepseek-ai\/[^/]+\/(?:src|dist|lib|internal)\/|.*node_modules\/@deepseek-ai\/|\.\.?\/.*deepseek-harness\/)/
const LIVE_FS_CALLS = new Set([
  'readFileSync', 'writeFileSync', 'rmSync', 'unlinkSync', 'mkdirSync',
  'openSync', 'appendFileSync', 'cpSync', 'renameSync',
  'readFile', 'writeFile', 'rm', 'unlink', 'mkdir', 'open', 'appendFile', 'cp', 'rename',
])
const LIVE_USER_DIR_RE = /^\.(?:dsh|ds-bot)(?:\/|$)|^~\/\.(?:dsh|ds-bot)(?:\/|$)|Agent\/dsbot/

function parseModule(source) {
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
}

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

function staticString(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? ''
  }
  return null
}

function calleeName(node) {
  if (!node) return ''
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return node.property.name
  }
  return ''
}

export function findForbiddenDshImports(file, source) {
  const ast = parseModule(source)
  const hits = []
  walkAst(ast, (node) => {
    let spec = null
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && node.source
    ) {
      spec = staticString(node.source)
    } else if (node.type === 'ImportExpression') {
      spec = staticString(node.source)
    } else if (node.type === 'CallExpression' && calleeName(node.callee) === 'require' && node.arguments.length >= 1) {
      spec = staticString(node.arguments[0])
    }
    if (spec && FORBIDDEN_DSH_SPEC_RE.test(spec)) {
      hits.push(`${file}: forbidden internal DSH import "${spec}"`)
    }
  })
  return hits
}

function exprReferencesLiveUserData(node) {
  let sawHomedir = false
  let sawUserDir = false
  walkAst(node, (n) => {
    const str = staticString(n)
    if (str && LIVE_USER_DIR_RE.test(str)) sawUserDir = true
    if (n.type === 'CallExpression' && calleeName(n.callee) === 'homedir') sawHomedir = true
  })
  return (sawHomedir && sawUserDir) || (staticString(node) !== null && LIVE_USER_DIR_RE.test(staticString(node)))
}

export function findLiveUserDataAccess(file, source) {
  const ast = parseModule(source)
  const hits = []
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return
    const fn = calleeName(node.callee)
    if (!LIVE_FS_CALLS.has(fn) || node.arguments.length === 0) return
    if (exprReferencesLiveUserData(node.arguments[0])) {
      hits.push(`${file}: ${fn}() directly targets live user DSH/DS Bot data`)
    }
  })
  return hits
}

test('Hard Rule 1: runtime code imports only documented @deepseek-ai/* entry points (no deep internal or deepseek-harness paths)', () => {
  const roots = [
    { prefix: 'ds-bot/src', dir: join(PLUGIN, 'src') },
    { prefix: 'app/src', dir: join(REPO, 'app', 'src') },
    { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src') },
    { prefix: 'app/engine', dir: join(REPO, 'app', 'engine') },
  ]
  const violations = []
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.[cm]?js$/.test(rel) || rel.includes('node_modules/')) continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findForbiddenDshImports(`${root.prefix}/${rel}`, text))
    }
  }
  for (const top of ['plugin.js', 'index.js', 'web-search.js', 'web-fetch.js', 'code-mode.js']) {
    violations.push(...findForbiddenDshImports(`ds-bot/${top}`, readFileSync(join(PLUGIN, top), 'utf8')))
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks.
  assert.equal(findForbiddenDshImports('a.js', "import x from '@deepseek-ai/dsh/src/internal.js'").length, 1)
  assert.equal(findForbiddenDshImports('b.js', "import y from '../../deepseek-harness/packages/dsh/index.js'").length, 1)
  assert.equal(findForbiddenDshImports('c.js', "import z from '@deepseek-ai/dsh/profile-boot'").length, 0)
  assert.equal(findForbiddenDshImports('d.js', "const s = '@deepseek-ai/dsh/src/internal.js'").length, 0)
})

test('Hard Rule 5: tests never perform direct filesystem operations on ~/.dsh, ~/.ds-bot, or ~/Agent/dsbot', () => {
  const testRoots = [
    { prefix: 'ds-bot/test', dir: join(PLUGIN, 'test') },
    { prefix: 'app/test', dir: join(REPO, 'app', 'test') },
  ]
  const violations = []
  for (const root of testRoots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.test\.[cm]?js$/.test(rel) || rel === 'repo-invariants.test.js') continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findLiveUserDataAccess(`${root.prefix}/${rel}`, text))
    }
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks (real call flagged; quoted test fixture ignored).
  assert.equal(findLiveUserDataAccess('bad.test.js', "writeFileSync(join(homedir(), '.dsh', 'state.json'), '{}')").length, 1)
  assert.equal(findLiveUserDataAccess('ok.test.js', 'const fixture = "readFileSync(join(homedir(), \'.dsh\'))"').length, 0)
})

test('PR hygiene validator enforces branch naming, human-only authorship, and non-release CHANGELOG protection', () => {
  assert.deepEqual(validateBranchName('fix/123-scroll'), [])
  assert.equal(validateBranchName('dev/oops').length, 1)

  assert.deepEqual(validateCommitAuthorship([
    {
      sha: 'abc1234',
      authorName: 'Claude Shannon',
      authorEmail: '12345+cshannon@users.noreply.github.com',
      committerName: 'Devin Smith',
      committerEmail: '67890+dsmith@users.noreply.github.com',
      body: 'Fix scroll\n\nFixes #42\nReported-by: @alice\nCo-authored-by: alice <67890+alice@users.noreply.github.com>\n',
    },
    {
      sha: 'bcd2345',
      authorName: 'dependabot[bot]',
      authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
      committerName: 'GitHub',
      committerEmail: 'noreply@github.com',
      body: 'Bump dependency\n',
    },
  ]), [])

  const aiErrors = validateCommitAuthorship([
    {
      sha: 'def5678',
      authorName: 'Claude',
      authorEmail: 'noreply@anthropic.com',
      committerName: 'devin-ai-integration[bot]',
      committerEmail: 'jane@example.com',
      body: 'Fix bug\n\nCo-authored-by: GitHub Copilot <copilot@github.com>\nCo-authored-by: Claude Opus <opus@example.com>\n',
    },
  ])
  assert.ok(aiErrors.length >= 5, `expected author + email + committer + co-author rejections, got: ${aiErrors}`)

  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', isReleasePr: false }).length, 1)
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'main', isReleasePr: true }), [])
  assert.equal(evaluatePrHygiene({ branch: 'feat/1-ok', baseBranch: 'dev', changedFiles: ['ds-bot/index.js'], commits: [] }).ok, true)
})

test('issue-triage snapshot helpers enforce case-sensitive single priority and completeness audits', async () => {
  const snapPath = join(REPO, '.agents', 'skills', 'issue-triage', 'scripts', 'snapshot.mjs')
  if (!existsSync(snapPath)) return
  const { computePriorityLabelEdit, auditOpenIssues } = await import(pathToFileURL(snapPath).href)

  assert.deepEqual(computePriorityLabelEdit(['bug', 'P3'], 'P1'), { add: ['P1'], remove: ['P3'] })
  assert.deepEqual(computePriorityLabelEdit(['bug', 'P2', 'P3'], 'P2'), { add: [], remove: ['P3'] })
  assert.throws(() => computePriorityLabelEdit(['bug'], 'p1'), /Invalid priority label/)

  const now = Date.parse('2026-12-19T00:00:00Z')
  const findings = auditOpenIssues([
    { number: 1, title: 'Clean', labels: [{ name: 'bug' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 2, title: 'Missing both', labels: [], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 3, title: 'Double P', labels: [{ name: 'bug' }, { name: 'P1' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 4, title: 'Stale', labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }], createdAt: '2026-11-01T00:00:00Z', author: { login: 'a' }, comments: [] },
  ], now)
  assert.deepEqual(findings.map(f => [f.number, f.problems]), [
    [2, ['no type', 'no priority']],
    [3, ['priorities P1+P2']],
    [4, ['needs-info, reporter silent 48d']],
  ])
})

test('MAIN_ONLY_TOOLS stays bound directly to BUILTIN_PACKS["team-admin"].tools (single source of truth)', () => {
  const toolsSource = readFileSync(join(PLUGIN, 'src', 'host', 'tools.js'), 'utf8')
  assert.match(
    toolsSource,
    /const\s+MAIN_ONLY_TOOLS\s*=\s*BUILTIN_PACKS\[['"]team-admin['"]\]\.tools\b/,
    'MAIN_ONLY_TOOLS must not diverge from BUILTIN_PACKS["team-admin"].tools; register new Main-Bot tools inside the team-admin pack',
  )
})
