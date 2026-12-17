// Expandable `EventGroup` capsule and summary helper used by `ChatRows` and `GroupReplies`,
// re-exporting pure compaction helpers from `./transcript-compaction.js`.
import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { ChevronDownIcon } from './icons.js'
import { BotMark } from './mark.js'
export {
  compactChatRows,
  compactGroupReplies,
  compactSessionRows,
  groupFailureSignature,
  isFoldableChatEventRow,
  isFoldableRelay,
  turnErrorSignature,
} from './transcript-compaction.js'

const ROLE_PREFIX = { stopped: 'Stopped by', cancelled: 'Cancelled by', note: 'Note from', ask_back: 'Question from', answer: 'Answer from', reply: 'Reply from' }
const joinLabel = (p, n) => (!n ? p : /[:：]$/.test(p) ? `${p}${n}` : `${p} ${n}`)

export function summarizeEventGroup(items, { roster = null } = {}) {
  const bots = []
  const seen = new Set()
  let preview = ''
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    let bot = null
    if (item.kind === 'event') {
      if (item.role === 'report') preview = joinLabel(t('Replies from'), roster?.roomsById?.[item.roomId]?.name ?? t('a group chat'))
      else {
        bot = roster?.byId?.[item.botId] ?? { id: item.botId, name: item.name ?? t('a Bot'), color: 'gray' }
        preview = joinLabel(t(ROLE_PREFIX[item.role] ?? 'Message from'), bot.name)
      }
    } else if (item.reply) {
      const r = item.reply
      bot = roster?.byId?.[r.botId] ?? (r.name ? { id: r.botId, name: r.name, color: r.color ?? 'gray' } : null)
      if (r.kind === 'goal' || r.kind === 'folder') preview = r.text ? String(r.text) : t('Goal updated')
      else if (bot?.name) preview = bot.name
    }
    const key = bot?.id || bot?.name
    if (key && !seen.has(key)) { seen.add(key); bots.push(bot) }
  }
  return { bots: bots.slice(0, 3), preview }
}

export function EventGroup({ count, bots = [], preview = '', className = '', children }) {
  const [open, setOpen] = useState(false)
  const shown = Array.isArray(bots) ? bots.slice(0, 3) : []
  return h('div', { className: className ? `bt-event-group ${className}` : 'bt-event-group', 'data-open': open ? '' : undefined, 'data-event-count': String(count) },
    h('button', { type: 'button', className: 'bt-event-group-toggle', 'aria-expanded': open, onClick: () => setOpen(v => !v) },
      shown.length > 0 ? h('span', { className: 'bt-event-group-marks', 'aria-hidden': true }, shown.map((bot, i) => h('span', { key: bot.id ?? bot.name ?? i, className: 'bt-event-group-mark' }, h(BotMark, { bot, size: 15 })))) : null,
      h('span', { className: 'bt-event-group-label' }, t('{count} activity updates', { count })),
      preview ? h('span', { className: 'bt-event-group-sep', 'aria-hidden': true }, '·') : null,
      preview ? h('span', { className: 'bt-event-group-preview' }, preview) : null,
      h('span', { className: 'bt-event-group-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    open ? h('div', { className: 'bt-event-group-list' }, children) : null)
}
