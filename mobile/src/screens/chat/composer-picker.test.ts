import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Bot, CapabilityItem, Room } from '../../connection.ts'
import {
  activeComposerTrigger,
  applyTriggerText,
  buildMentionItems,
  buildSlashItems,
  estimateCaretAfterEdit,
  parseLocalSlashSubmit,
} from './composer-picker.ts'

const BOTS: Bot[] = [
  { id: 'bot-a', name: 'Nova', role: 'Lead engineer', capabilities: ['review', 'deploy'] },
  { id: 'bot-b', name: 'Mina', role: 'Designer', capabilities: ['design-audit'] },
  { id: 'bot-c', name: 'Atlas', role: 'QA', hidden: true },
]

const ROOM: Room = {
  id: 'room-1',
  name: 'Team Room',
  members: ['bot-a', 'bot-b'],
}

const CAPS: CapabilityItem[] = [
  { name: 'review', kind: 'skill', description: 'Review pull requests', approved: true },
  { name: 'deploy', kind: 'skill', description: 'Deploy release', approved: false },
  { name: 'design-audit', kind: 'skill', description: 'Audit UI spacing', approved: true },
  { name: 'github-mcp', kind: 'mcp', description: 'GitHub server', approved: true },
]

const LABELS = {
  sideLabel: 'Side chat',
  sideDesc: 'Ask without interrupting',
  scheduleLabel: 'Scheduled task',
  scheduleDesc: 'Open the scheduled tasks of this chat',
  detailsLabel: 'Details',
  detailsDesc: 'View conversation details',
  memoryLabel: 'Memory',
  memoryDesc: 'View and edit saved memories',
  skillBadge: 'Skill',
}

test('activeComposerTrigger detects leading / and whitespace-bounded @ without false positives', () => {
  assert.deepEqual(activeComposerTrigger('/'), { kind: 'command', start: 0, end: 1, query: '' })
  assert.deepEqual(activeComposerTrigger('/si'), { kind: 'command', start: 0, end: 3, query: 'si' })
  assert.equal(activeComposerTrigger('/side hello'), null)
  assert.equal(activeComposerTrigger('check /side'), null)

  assert.deepEqual(activeComposerTrigger('@'), { kind: 'mention', start: 0, end: 1, query: '' })
  assert.deepEqual(activeComposerTrigger('hi @No'), { kind: 'mention', start: 3, end: 6, query: 'No' })
  assert.deepEqual(activeComposerTrigger('hi @No world', 6), { kind: 'mention', start: 3, end: 6, query: 'No' })
  assert.deepEqual(activeComposerTrigger('hi @Nova world', 6), { kind: 'mention', start: 3, end: 8, query: 'No' })

  assert.equal(activeComposerTrigger('user@example.com'), null)
  assert.equal(activeComposerTrigger('https://medium.com/@Nova'), null)
  assert.equal(activeComposerTrigger('hi @Nova '), null)
  assert.equal(activeComposerTrigger('hi @@Nova'), null)
})

test('applyTriggerText replaces trigger range, collapses duplicate space, and returns next caret', () => {
  const trigger = activeComposerTrigger('hi @No', 6)!
  assert.deepEqual(applyTriggerText('hi @No', trigger, '@Nova '), { text: 'hi @Nova ', caret: 9 })

  const mid = activeComposerTrigger('hi @No there', 6)!
  assert.deepEqual(applyTriggerText('hi @No there', mid, '@Nova '), { text: 'hi @Nova there', caret: 9 })

  const cmd = activeComposerTrigger('/sc', 3)!
  assert.deepEqual(applyTriggerText('/sc', cmd, '/scheduled-task '), { text: '/scheduled-task ', caret: 16 })
})

test('estimateCaretAfterEdit tracks typing and mid-string edits synchronously', () => {
  assert.equal(estimateCaretAfterEdit('', '@', 0), 1)
  assert.equal(estimateCaretAfterEdit('hi ', 'hi @', 3), 4)
  assert.equal(estimateCaretAfterEdit('hi  there', 'hi @ there', 3), 4)
  assert.equal(estimateCaretAfterEdit('hi @N', 'hi @', 5), 4)
})

test('buildMentionItems lists room members + Everyone in group chats and filters live', () => {
  const all = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: '',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(all.map(i => i.insertText), ['@Nova ', '@Mina ', '@Everyone '])
  assert.equal(all[2].description, '2 members')

  const filtered = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: 'mi',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(filtered.map(i => i.insertText), ['@Mina '])

  const zhAll = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: '所',
    everyoneLabel: '所有人',
    membersLabel: n => `${n} 位成员`,
  })
  assert.deepEqual(zhAll.map(i => i.insertText), ['@所有人 '])
})

test('buildMentionItems lists other visible bots in a Bot private chat without Everyone', () => {
  const items = buildMentionItems({
    chatKind: 'bot',
    bot: BOTS[0],
    bots: BOTS,
    query: '',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(items.map(i => i.insertText), ['@Mina '])
})

test('buildSlashItems lists mobile-safe commands and approved skills and filters live', () => {
  const botCommands = buildSlashItems({
    chatKind: 'bot',
    bot: BOTS[0],
    capabilities: CAPS,
    canSide: true,
    canSchedules: true,
    canDetails: true,
    canMemory: true,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(
    botCommands.map(i => i.command),
    ['/side', '/scheduled-task', '/details', '/memory', '/review'],
  )

  const roomCommands = buildSlashItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: true,
    canMemory: true,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(
    roomCommands.map(i => i.command),
    ['/details', '/memory', '/review', '/design-audit'],
  )

  const filtered = buildSlashItems({
    chatKind: 'bot',
    bot: BOTS[0],
    capabilities: CAPS,
    canSide: true,
    canSchedules: true,
    canDetails: true,
    canMemory: true,
    query: 'rev',
    labels: LABELS,
  })
  assert.deepEqual(filtered.map(i => i.command), ['/review'])

  const packCaps: CapabilityItem[] = [
    ...CAPS,
    { name: 'eng-pack', kind: 'pack', items: ['review', 'design-audit'], approved: true },
  ]
  const packBot: Bot = { id: 'bot-p', name: 'PackBot', capabilities: ['eng-pack'] }
  const packCommands = buildSlashItems({
    chatKind: 'bot',
    bot: packBot,
    capabilities: packCaps,
    canSide: false,
    canSchedules: false,
    canDetails: false,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(packCommands.map(i => i.command), ['/review', '/design-audit'])

  const agentCommands = buildSlashItems({
    chatKind: 'agent',
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: false,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(agentCommands, [])
})

test('parseLocalSlashSubmit intercepts local slash commands and validates /side', () => {
  const errors = {
    sidePrivateOnly: 'private only',
    sideNoAttachments: 'no attachments',
    sideNeedsQuestion: 'needs question',
  }
  assert.deepEqual(
    parseLocalSlashSubmit('/side quick check', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'side', text: 'quick check' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/side', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'side-error', message: 'needs question' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/side hi', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'side-error', message: 'private only' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/details', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'details' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/scheduled-task', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'schedules' },
  )
  assert.equal(
    parseLocalSlashSubmit('/review src/app.ts', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    null,
  )
})
