// Host-only IM text formatter for Deep View cards. Kept separate from core-lite
// so Web/Desktop/mobile client bundles stay untouched and under eager JS budgets.
import {
  ANSWER_TYPES,
  INPUT_TYPES,
  asText,
  choiceValue,
  inputDefault,
  normalizeView,
  resolve,
  viewScope,
} from './core/index.js'
import { resolveViewInput } from './reply.js'

export const IM_VIEW_TEXT_BUDGET = 6000
const IM_OMISSION_RESERVE = 120

const INTERACTIVE = ANSWER_TYPES
const INPUTS = new Set(INPUT_TYPES)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const choiceLabel = (node, value) => (Array.isArray(node.options) ? node.options : []).find(option => choiceValue(option) === value)?.label ?? asText(value)

function choiceText(node, value) {
  return node.multi === true
    ? (Array.isArray(value) && value.length > 0 ? value.map(item => choiceLabel(node, item)).join(', ') : 'None')
    : choiceLabel(node, value)
}

function progressPercent(node, lookup) {
  if (node.percent !== undefined) return Number(resolve(node.percent, lookup, 0))
  const max = Number(resolve(node.max, lookup, 0))
  return max > 0 ? (Number(resolve(node.value, lookup, 0)) / max) * 100 : 0
}

const imLineValue = value => {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(imLineValue).join(', ')
  if (isRecord(value)) {
    if (value.type === 'badge') return imLineValue(value.text)
    const json = JSON.stringify(value)
    return json === undefined ? '' : json
  }
  return asText(value)
}

const imTableValue = value => imLineValue(value).replace(/\r?\n/g, ' / ').replaceAll('|', '\\|')

class ImTextWriter {
  constructor(budget) {
    this.budget = Math.max(0, Number.isFinite(budget) ? Math.floor(budget) : IM_VIEW_TEXT_BUDGET)
    this.lines = []
    this.used = 0
    this.rowsOmitted = 0
    this.itemsOmitted = 0
  }

  limit() {
    return Math.max(0, this.budget - IM_OMISSION_RESERVE)
  }

  cost(line) {
    return line.length + (this.lines.length === 0 ? 0 : 1)
  }

  mark() {
    return { length: this.lines.length, used: this.used }
  }

  rollback(mark) {
    this.lines.length = mark.length
    this.used = mark.used
  }

  add(line) {
    const cost = this.cost(line)
    if (this.used + cost > this.limit()) return false
    this.lines.push(line)
    this.used += cost
    return true
  }

  addBlock(lines) {
    const mark = this.mark()
    for (const line of lines) {
      if (!this.add(line)) {
        this.rollback(mark)
        return false
      }
    }
    return true
  }

  omitRows(count) {
    if (count > 0) this.rowsOmitted += count
  }

  omitItems(count) {
    if (count > 0) this.itemsOmitted += count
  }

  finish() {
    if (this.rowsOmitted > 0 || this.itemsOmitted > 0) {
      const parts = []
      if (this.rowsOmitted > 0) parts.push(`${this.rowsOmitted} ${this.rowsOmitted === 1 ? 'row' : 'rows'}`)
      if (this.itemsOmitted > 0) parts.push(`${this.itemsOmitted} ${this.itemsOmitted === 1 ? 'item' : 'items'}`)
      const note = `… omitted ${parts.join(' and ')} because the view is too long for IM`
      const cost = this.cost(note)
      if (this.used + cost <= this.budget) {
        this.lines.push(note)
        this.used += cost
      }
    }
    return this.lines.join('\n')
  }
}

function imResolved(node, key, lookup) {
  return resolve(node[key], lookup, undefined)
}

function imDetail(lines, label, value) {
  if (value !== undefined && value !== '') lines.push(`  ${label}: ${imLineValue(value)}`)
}

function imDetailLines(writer, label, value) {
  if (value === undefined) return
  if (!writer.add(`  ${label}: ${imLineValue(value)}`)) writer.omitItems(1)
}

function renderImMetric(node, writer, lookup) {
  const value = imLineValue(resolve(node.value, lookup, ''))
  const unit = imResolved(node, 'unit', lookup)
  const lines = [`Metric: ${node.label} = ${value}${unit ? ` ${unit}` : ''}`]
  imDetail(lines, 'Caption', imResolved(node, 'caption', lookup))
  const delta = imResolved(node, 'delta', lookup)
  if (delta !== undefined) {
    const deltaLabel = imResolved(node, 'deltaLabel', lookup)
    lines.push(`  Delta: ${imLineValue(delta)}${deltaLabel ? ` (${imLineValue(deltaLabel)})` : ''}`)
  }
  imDetail(lines, 'Target', imResolved(node, 'target', lookup))
  if (Array.isArray(node.trend)) lines.push(`  Trend: ${node.trend.map(imLineValue).join(', ')}`)
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImTextLike(node, writer, lookup) {
  const text = String(resolve(node.text, lookup, '') ?? '')
  const prefix = node.type === 'text' ? '' : node.type === 'callout' ? 'Note: ' : 'Badge: '
  const lines = text.split('\n').map((line, index) => `${index === 0 ? prefix : ''}${line}`)
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImProgress(node, writer, lookup) {
  const lines = []
  if (Array.isArray(node.segments)) {
    lines.push(`Progress:${node.label ? ` ${node.label}` : ''}`)
    for (const segment of node.segments) {
      const label = segment.label === undefined ? '' : `${segment.label}: `
      lines.push(`  - ${label}${imLineValue(resolve(segment.value, lookup, ''))}`)
    }
  } else {
    const percent = Math.round(progressPercent(node, lookup) * 10) / 10
    const value = imResolved(node, 'value', lookup)
    const max = imResolved(node, 'max', lookup)
    const fraction = value !== undefined && max !== undefined ? ` (${imLineValue(value)}/${imLineValue(max)})` : ''
    const valueLabel = imResolved(node, 'valueLabel', lookup)
    lines.push(`Progress:${node.label ? ` ${node.label}` : ''} ${percent}%${fraction}${valueLabel ? ` — ${imLineValue(valueLabel)}` : ''}`)
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImTable(node, writer, lookup) {
  const rows = Array.isArray(node.rows) ? node.rows : []
  const width = Math.max((node.columns ?? []).length, ...rows.map(row => Array.isArray(row) ? row.length : 0), 0)
  if (width === 0) return
  const labels = Array.from({ length: width }, (_, index) => {
    const column = node.columns?.[index]
    return imTableValue(column?.label ?? column?.key ?? `Column ${index + 1}`)
  })
  const head = []
  head.push(`Table:${node.caption ? ` ${imLineValue(resolve(node.caption, lookup, node.caption))}` : ''}`)
  head.push(`| ${labels.join(' | ')} |`)
  head.push(`| ${labels.map(() => '---').join(' | ')} |`)
  if (!writer.addBlock(head)) {
    writer.omitItems(1)
    writer.omitRows(rows.length)
    return
  }
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : []
    const cells = Array.from({ length: width }, (_, columnIndex) => {
      const cell = resolve(row[columnIndex], lookup, '')
      if (isRecord(cell) && cell.type === 'badge') return imTableValue(resolve(cell.text, lookup, ''))
      return imTableValue(cell)
    })
    if (!writer.add(`| ${cells.join(' | ')} |`)) {
      writer.omitRows(rows.length - rowIndex)
      break
    }
  }
}

function renderImChart(node, writer, lookup) {
  const caption = node.caption ? ` — ${node.caption}` : ''
  const header = [`Chart: ${node.kind ?? 'bar'}${node.unit ? ` (${node.unit})` : ''}${caption}`]
  if (!writer.addBlock(header)) {
    writer.omitItems(1)
    if (node.kind === 'scatter') writer.omitItems((node.data ?? []).length)
    else writer.omitItems((node.categories ?? []).length)
    return
  }
  if (node.kind === 'scatter') {
    const rows = Array.isArray(node.data) ? node.data : []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      const parts = [`${node.xKey}=${imLineValue(row?.[node.xKey])}`, `${node.yKey}=${imLineValue(row?.[node.yKey])}`]
      if (node.colorKey !== undefined) parts.push(`${node.colorKey}=${imLineValue(row?.[node.colorKey])}`)
      if (!writer.add(`  - ${parts.join(', ')}`)) {
        writer.omitItems(rows.length - index)
        break
      }
    }
    return
  }
  imDetailLines(writer, 'Target', node.target)
  const series = (Array.isArray(node.series) ? node.series : []).map((entry, index) => ({
    name: entry?.name || `Series ${index + 1}`,
    type: entry?.type,
    values: Array.isArray(entry?.values) ? entry.values : [],
  }))
  const categories = Array.isArray(node.categories) ? node.categories : []
  for (let index = 0; index < categories.length; index += 1) {
    const values = series.map((entry) => {
      const value = imLineValue(resolve(entry.values[index], lookup, ''))
      const type = entry.type === undefined ? '' : ` ${entry.type}`
      return `${entry.name}${type}=${value}`
    }).join('; ')
    if (!writer.add(`  - ${imLineValue(categories[index])}: ${values}${node.unit ? ` ${node.unit}` : ''}`)) {
      writer.omitItems(categories.length - index)
      break
    }
  }
  for (const annotation of Array.isArray(node.annotations) ? node.annotations : []) {
    const at = annotation.category !== undefined ? ` at ${imLineValue(annotation.category)}` : ''
    const value = annotation.value !== undefined ? ` = ${imLineValue(annotation.value)}` : ''
    if (!writer.add(`  Annotation: ${annotation.label}${at}${value}`)) writer.omitItems(1)
  }
}

function renderImSteps(node, writer, lookup) {
  if (!writer.add('Steps:')) {
    writer.omitItems((node.items ?? []).length)
    return
  }
  const items = Array.isArray(node.items) ? node.items : []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const status = imLineValue(resolve(item.status, lookup, item.status ?? 'pending'))
    const detail = resolve(item.detail, lookup, undefined)
    const time = resolve(item.time, lookup, undefined)
    const suffix = [detail === undefined ? '' : ` — ${imLineValue(detail)}`, time === undefined ? '' : ` (${imLineValue(time)})`].join('')
    if (!writer.add(`  ${index + 1}. [${status}] ${item.label}${suffix}`)) {
      writer.omitItems(items.length - index)
      break
    }
  }
}

function renderImSources(node, writer) {
  if (!writer.add('Sources:')) {
    writer.omitItems((node.items ?? []).length)
    return
  }
  const items = Array.isArray(node.items) ? node.items : []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const marker = node.numbered === false ? '-' : `${index + 1}.`
    if (!writer.add(`  ${marker} [${item.label}](${item.url})`)) {
      writer.omitItems(items.length - index)
      break
    }
  }
}

function renderImImage(node, writer, lookup) {
  const alt = String(node.alt ?? '').replaceAll('\\', '\\\\').replaceAll(']', '\\]')
  const lines = [`![${alt}](${node.src})`]
  imDetail(lines, 'Caption', imResolved(node, 'caption', lookup))
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImInput(node, writer) {
  const label = node.label || node.id
  const lines = []
  if (node.type === 'slider' || node.type === 'number') {
    const details = []
    for (const key of ['min', 'max', 'step']) if (node[key] !== undefined) details.push(`${key} ${imLineValue(node[key])}`)
    if (node.unit !== undefined) details.push(`unit ${node.unit}`)
    lines.push(`${node.type === 'slider' ? 'Slider' : 'Number'}: ${label} = ${imLineValue(node.value)}${details.length > 0 ? ` (${details.join(', ')})` : ''}`)
  } else if (node.type === 'choice') {
    const selected = choiceText(node, inputDefault(node))
    const options = (node.options ?? []).map(option => option.label).join(' / ')
    lines.push(`Choice: ${label} = ${selected}; options: ${options}${node.allowCustom === true ? '; custom allowed' : ''}`)
  } else if (node.type === 'toggle') {
    lines.push(`Toggle: ${label} = ${node.value === true ? 'on' : 'off'}`)
  } else if (node.type === 'input') {
    const value = typeof node.value === 'string' && node.value !== '' ? ` = ${node.value}` : ''
    const details = [node.placeholder ? `placeholder: ${node.placeholder}` : '', node.multiline === true ? 'multiline' : '', node.readOnly === true ? 'read-only' : ''].filter(Boolean)
    lines.push(`Input: ${label}${value}${details.length > 0 ? ` (${details.join('; ')})` : ''}`)
  } else if (node.type === 'math') {
    lines.push(`Math: ${label}`)
    for (const point of node.mathPoints ?? []) lines.push(`  - ${point.label || point.id}: (${imLineValue(point.x)}, ${imLineValue(point.y)})`)
    for (const curve of node.curves ?? []) {
      const expression = curve.expression ?? (curve.parametric === undefined ? '' : `x=${curve.parametric.x}, y=${curve.parametric.y}`)
      lines.push(`  Curve${curve.label ? ` ${curve.label}` : ''}: ${expression}`)
    }
  } else if (node.type === 'flow') {
    lines.push(`Flow:${node.caption ? ` ${node.caption}` : ''}`)
    for (const item of node.nodes ?? []) lines.push(`  Node ${item.label}${item.detail ? `: ${item.detail}` : ''}`)
    for (const edge of node.edges ?? []) {
      const source = (node.nodes ?? []).find(item => item.id === edge.source)?.label ?? edge.source
      const target = (node.nodes ?? []).find(item => item.id === edge.target)?.label ?? edge.target
      lines.push(`  Edge ${source} → ${target}${edge.label ? `: ${edge.label}` : ''}`)
    }
  } else if (node.type === 'map') {
    lines.push(`Map:${node.caption ? ` ${node.caption}` : ''}`)
    for (const location of node.locations ?? []) {
      const coordinates = Array.isArray(location.coordinates) ? ` (${imLineValue(location.coordinates[0])}, ${imLineValue(location.coordinates[1])})` : ''
      lines.push(`  Location ${location.label}${coordinates}${location.detail ? `: ${location.detail}` : ''}`)
    }
    for (const route of node.routes ?? []) lines.push(`  Route${route.label ? ` ${route.label}` : ''}: ${(route.coordinates ?? []).length} points`)
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImAnswer(node, writer) {
  const lines = []
  if (node.type === 'options') {
    const options = (node.options ?? []).map(option => option.label).join(' / ')
    lines.push(`Options: ${options}${node.multi === true ? ' (choose one or more)' : ''}${node.allowCustom === true ? ' (custom allowed)' : ''}`)
  } else if (node.type === 'confirm') {
    lines.push(`Confirm: ${node.confirmLabel ?? 'Confirm'} / ${node.cancelLabel ?? 'Cancel'}`)
  } else if (node.type === 'form') {
    lines.push('Form:')
    for (const field of node.fields ?? []) {
      const details = [field.value !== undefined && field.value !== '' ? `default: ${field.value}` : '', field.placeholder ? `placeholder: ${field.placeholder}` : '', field.multiline === true ? 'multiline' : '', field.readOnly === true ? 'read-only' : ''].filter(Boolean)
      lines.push(`  - ${field.label || field.id}${details.length > 0 ? ` (${details.join('; ')})` : ''}`)
    }
    lines.push(`  Submit: ${node.submitLabel ?? 'Submit'}${node.cancelLabel === undefined ? '' : ` / ${node.cancelLabel}`}`)
  } else if (node.type === 'submit') {
    lines.push(`Submit: ${node.label ?? 'Submit'}`)
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImNode(node, writer, lookup) {
  if (!isRecord(node)) return
  if (node.type === 'stack' || node.type === 'row') {
    if (typeof node.label === 'string' && node.label.trim() !== '' && !writer.add(node.label)) writer.omitItems(1)
    for (const child of Array.isArray(node.children) ? node.children : []) renderImNode(child, writer, lookup)
    return
  }
  if (node.type === 'tabs') {
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const label = typeof child?.label === 'string' && child.label.trim() !== '' ? `Tab: ${child.label}` : 'Tab'
      if (!writer.add(label)) writer.omitItems(1)
      renderImNode(child, writer, lookup)
    }
    return
  }
  if (node.type === 'text' || node.type === 'callout' || node.type === 'badge') return renderImTextLike(node, writer, lookup)
  if (node.type === 'metric') return renderImMetric(node, writer, lookup)
  if (node.type === 'progress') return renderImProgress(node, writer, lookup)
  if (node.type === 'table') return renderImTable(node, writer, lookup)
  if (node.type === 'chart') return renderImChart(node, writer, lookup)
  if (node.type === 'steps') return renderImSteps(node, writer, lookup)
  if (node.type === 'sources') return renderImSources(node, writer)
  if (node.type === 'image') return renderImImage(node, writer, lookup)
  if (node.type === 'html') {
    if (!writer.add(`HTML: ${node.summary}`)) writer.omitItems(1)
    return
  }
  if (INPUTS.has(node.type)) return renderImInput(node, writer)
  if (INTERACTIVE.has(node.type)) return renderImAnswer(node, writer)
}

// A fuller text rendering for IM chats. Unlike viewSummary, which is a compact
// archive hint, this keeps tabular data and input values; the fixed budget is
// enforced by dropping only whole rows/items and saying how many were omitted.
export function viewImText(view, { budget = IM_VIEW_TEXT_BUDGET } = {}) {
  const normalized = normalizeView(view)
  if (!isRecord(normalized)) return ''
  const writer = new ImTextWriter(budget)
  renderImNode(normalized, writer, viewScope(normalized))
  return writer.finish()
}

export function viewCardImText(args, { budget = IM_VIEW_TEXT_BUDGET } = {}) {
  let card = args
  if (typeof card === 'string') {
    try { card = JSON.parse(card) } catch { return '' }
  }
  const resolved = resolveViewInput(card?.title, card?.view)
  if (resolved.error !== undefined) return ''
  const shown = resolved.shown
  if (!shown.interactive && card?.await_reply === true) return ''
  if (shown.interactive && card?.await_reply === false) return ''
  const head = shown.title === '' ? '[View card]' : `[View card] ${shown.title}`
  const bodyBudget = Math.max(0, budget - head.length - 1)
  const summary = viewImText(shown.view, { budget: bodyBudget })
  return summary === '' ? head : `${head}\n${summary}`
}
