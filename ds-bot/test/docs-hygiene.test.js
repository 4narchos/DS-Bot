// Executable tests for docs hygiene, EN/ZH doc pair parity, plans index, and skill frontmatter.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  checkDocs,
  checkEnZhPairs,
  checkMarkdownLinks,
  checkPlansIndex,
  checkSkillFrontmatter,
} from '../../scripts/check-docs.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

test('repo markdown files have zero broken relative links or heading anchors', () => {
  const { checkedFiles, errors } = checkMarkdownLinks(REPO_ROOT)
  assert.ok(checkedFiles > 0, 'expected markdown files in repo')
  assert.deepEqual(errors, [])
})

test('EN/ZH doc pairs keep matching heading structure and current package version', () => {
  assert.deepEqual(checkEnZhPairs(REPO_ROOT), [])
})

test('every docs/plans/*.md document is indexed in docs/plans/README.md', () => {
  assert.deepEqual(checkPlansIndex(REPO_ROOT), [])
})

test('all present .agents/skills/*/SKILL.md files have valid frontmatter', () => {
  assert.deepEqual(checkSkillFrontmatter(REPO_ROOT), [])
})

test('checkDocs catches broken links, broken anchors, EN/ZH drift, unindexed plans, and missing skill frontmatter', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-docs-hygiene-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, 'ds-bot'), { recursive: true })
  mkdirSync(join(dir, 'docs', 'plans'), { recursive: true })
  mkdirSync(join(dir, '.agents', 'skills', 'demo'), { recursive: true })

  writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ version: '1.2.3' }))
  writeFileSync(join(dir, 'README.md'), '# App\n\nVersion v1.2.3\n\n## Install\nSee [Missing](missing.md) and [Bad](#nope).\n')
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n版本 v1.2.3\n')
  writeFileSync(join(dir, 'CONTRIBUTING.md'), '# Contribute\n')
  writeFileSync(join(dir, 'CONTRIBUTING.zh.md'), '# 参与\n')
  writeFileSync(join(dir, 'docs', 'known-issues.md'), '# Known\n')
  writeFileSync(join(dir, 'docs', 'known-issues.zh.md'), '# 已知\n')
  writeFileSync(join(dir, 'docs', 'vision.md'), '# Vision\n')
  writeFileSync(join(dir, 'docs', 'vision.zh.md'), '# 愿景\n')
  writeFileSync(join(dir, 'docs', 'plans', 'README.md'), '# Plans\n')
  writeFileSync(join(dir, 'docs', 'plans', '2026-12-01-orphan.md'), '# Orphan\n')
  writeFileSync(join(dir, '.agents', 'skills', 'demo', 'SKILL.md'), '# No frontmatter\n')

  const { errors } = checkDocs(dir)
  assert.ok(errors.some(e => e.includes('broken relative link "missing.md"')), `expected broken link error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('broken heading anchor "#nope"')), `expected broken anchor error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('EN/ZH heading drift: README.md')), `expected EN/ZH drift error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('docs/plans/2026-12-01-orphan.md')), `expected unindexed plan error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('.agents/skills/demo/SKILL.md missing YAML frontmatter')), `expected frontmatter error, got: ${errors}`)
})
