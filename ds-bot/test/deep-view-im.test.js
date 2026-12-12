import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as deepView from '../src/deep-view/core.js'
import { viewCardImText, viewImText } from '../src/deep-view/im-format.js'

const table = {
  type: 'table',
  caption: 'Deployment status',
  columns: [
    { key: 'service', label: 'Service' },
    { key: 'status', label: 'Status' },
    { key: 'count', label: 'Count', format: 'number' },
  ],
  rows: [
    ['api', 'Live', 3],
    ['worker', 'Deploying', 2],
  ],
}

test('the IM card formatter keeps table columns and every row', () => {
  assert.equal(typeof viewCardImText, 'function', 'viewCardImText exists')
  const text = viewCardImText({ title: 'Release board', view: table })
  assert.match(text, /^\[View card\] Release board\n/)
  assert.match(text, /Deployment status/)
  assert.match(text, /\| Service \| Status \| Count \|/)
  assert.match(text, /\| api \| Live \| 3 \|/)
  assert.match(text, /\| worker \| Deploying \| 2 \|/)
})

test('the IM card formatter resolves formulas instead of printing formula objects', () => {
  assert.equal(typeof viewImText, 'function', 'viewImText exists')
  const view = {
    type: 'stack',
    children: [
      { type: 'number', id: 'done', label: 'Done', value: 4 },
      { type: 'metric', label: 'Progress', value: { '=': 'done + 1' }, unit: 'tasks' },
      { ...table, rows: [['api', 'Live', { '=': 'done * 2' }]] },
    ],
  }
  const text = viewImText(view)
  assert.match(text, /Progress.*5 tasks/)
  assert.match(text, /\| api \| Live \| 8 \|/)
  assert.doesNotMatch(text, /\[object Object\]|\{"="/)
})

test('the IM card formatter has a bounded budget and says exactly what it omitted', () => {
  assert.equal(typeof viewCardImText, 'function', 'viewCardImText exists')
  const rows = Array.from({ length: 50 }, (_, index) => [`service-${index}`, 'x'.repeat(100), index])
  const text = viewCardImText({ title: 'Large table', view: { ...table, rows } })
  const omitted = /omitted (\d+) rows?/.exec(text)
  assert.ok(omitted, `expected an explicit row omission note in:\n${text}`)
  const shown = (text.match(/\| service-\d+ \|/g) ?? []).length
  assert.equal(shown + Number(omitted[1]), rows.length)
  assert.ok(text.length < 7000, `IM card text is bounded, got ${text.length}`)
})

test('the IM formatter is not limited to eight compact forty-character components', () => {
  const longCaption = 'a detailed caption that is deliberately much longer than forty characters'
  const view = {
    type: 'stack',
    children: Array.from({ length: 10 }, (_, index) => ({
      type: 'metric',
      label: `Metric ${index + 1}`,
      value: `value-${index + 1}`,
      caption: `${longCaption} ${index + 1}`,
    })),
  }
  const text = viewImText(view)
  assert.equal((text.match(/^Metric:/gm) ?? []).length, 10)
  assert.match(text, /a detailed caption that is deliberately much longer than forty characters 10/)
  assert.doesNotMatch(text, /omitted/)
})

test('the compact archive formatter stays compact and unchanged in shape', () => {
  const compact = deepView.viewCardText({ title: 'Release board', view: table })
  assert.equal(compact, '[View card] Release board\ntable: Service/Status/Count')
})
