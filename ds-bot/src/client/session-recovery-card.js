// Offline recovery guidance card for quarantined corrupt v4 session logs (#3093).
// Composes strictly from canonical `DeepView` / `DeepViewCode` / `DeepViewActions`
// inside `RequestTail` (both DSH Desktop/Web plugin mode and standalone Desktop app).
import { createElement as h, useEffect, useRef, useState } from 'react'
import {
  OFFLINE_REPAIR_DOCS_URL,
  buildSessionRecoveryCommands,
  isCorruptSessionError,
} from '../shared/session-corruption.js'
import { t } from './i18n.js'
import { CheckIcon, CopyIcon } from './icons.js'
import { DeepView, DeepViewActions, DeepViewCode } from './ui/deep-view.js'

const defaultCopyText = (text) => {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard.writeText(text).then(() => true, () => false)
  }
  return Promise.resolve(false)
}

export const SESSION_RECOVERY_CSS = `
.bt-sr-card .bt-sr-body{display:flex;flex-direction:column;gap:10px;padding:0 var(--bt-q-px,14px) 10px}
.bt-sr-card .dsb-tool-sec{margin:0}
.bt-sr-steps{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12.5px;line-height:1.45;color:var(--bt-ink-2)}
.bt-sr-path{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:1.4;color:var(--bt-ink-2)}
.bt-sr-path-label{flex:none;font-weight:500;color:var(--bt-ink-3)}
.bt-sr-path-val{flex:1;min-width:0;font-family:var(--bt-mono);word-break:break-all;user-select:all;color:var(--bt-ink)}
.bt-sr-note{margin:0;font-size:12px;line-height:1.45;color:var(--bt-ink-3)}
.bt-sr-link{font-size:12px;color:var(--bt-accent);text-decoration:none}
.bt-sr-link:hover{text-decoration:underline}
`

const FALLBACK_SHELL_PLATFORM = () => {
  const nav = typeof navigator !== 'undefined' ? (navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? '') : ''
  return /win/i.test(String(nav)) ? 'win32' : 'posix'
}

function shellDisplayName(shell) {
  return shell === 'powershell' ? 'PowerShell' : t('Terminal')
}

function fallbackRecordFor(sessionId, openError) {
  const commands = buildSessionRecoveryCommands(undefined, { platform: FALLBACK_SHELL_PLATFORM() })
  return {
    sessionId,
    status: 'unknown',
    repairable: false,
    violationCount: 0,
    violationSummary: 'none',
    shell: commands.shell,
    hasPath: false,
    checkCommand: commands.checkCommand,
    repairCommand: commands.repairCommand,
    recoveryCommand: commands.recoveryCommand,
    docsUrl: commands.docsUrl,
    reason: typeof openError?.message === 'string' && openError.message.trim() !== '' ? openError.message.trim() : undefined,
  }
}

export function SessionRecoveryCard({ record, loading = false, copyText = defaultCopyText }) {
  const [copied, setCopied] = useState('')
  const timerRef = useRef(null)

  useEffect(() => {
    setCopied('')
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [record?.sessionId])

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
  }, [])

  if (!record) return null

  const status = record.status || 'unknown'
  const repairable = record.repairable === true
  const shell = record.shell === 'powershell' ? 'powershell' : 'posix'
  const shellLabel = shellDisplayName(shell)
  const checkCommand = record.checkCommand || buildSessionRecoveryCommands(record.logPath, { platform: shell === 'powershell' ? 'win32' : 'posix' }).checkCommand
  const repairCommand = record.repairCommand || record.recoveryCommand || checkCommand
  const primaryCommand = repairable ? repairCommand : checkCommand
  const docsUrl = typeof record.docsUrl === 'string' && /^https:\/\//i.test(record.docsUrl)
    ? record.docsUrl
    : OFFLINE_REPAIR_DOCS_URL
  const hasViolations = typeof record.violationSummary === 'string' && record.violationSummary !== '' && record.violationSummary !== 'none'

  const copy = (key, text) => {
    if (!text) return
    void Promise.resolve(copyText(text)).then((ok) => {
      if (ok === false) return
      setCopied(key)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setCopied('')
      }, 1500)
    })
  }

  const title = repairable
    ? t('Session log needs offline repair')
    : status === 'unverified'
      ? t('Session log needs strict offline check')
      : t('Session log could not be read')

  const badgeText = repairable
    ? t('Repairable')
    : status === 'unverified'
      ? t('Needs check')
      : t('Quarantined')

  const detail = loading
    ? t('Inspecting the session log read-only without modifying the original file…')
    : hasViolations
      ? t('Quarantined read-only so the original file is not modified ({summary}).', { summary: record.violationSummary })
      : t('Quarantined read-only so the original file is not modified.')

  const actions = [
    ...(repairable
      ? [{
          key: 'check',
          label: copied === 'check' ? t('Copied') : t('Copy check command'),
          variant: 'secondary',
          onClick: () => copy('check', checkCommand),
        }]
      : []),
    {
      key: 'primary',
      label: copied === 'primary'
        ? t('Copied')
        : (repairable ? t('Copy repair command') : t('Copy check command')),
      variant: 'primary',
      onClick: () => copy('primary', primaryCommand),
    },
  ]

  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      role: 'alert',
      className: 'bt-sr-card',
      dotTone: repairable ? 'warn' : 'danger',
      busy: loading,
      title,
      detail,
      badge: h('span', { className: 'bt-q-badge' }, badgeText),
      dataAttrs: {
        'data-session-recovery': '',
        'data-status': status,
        'data-repairable': repairable ? 'true' : 'false',
      },
      footer: h(DeepViewActions, {
        start: h('a', {
          className: 'bt-sr-link',
          href: docsUrl,
          target: '_blank',
          rel: 'noreferrer',
        }, t('Recovery guide')),
        actions,
      }),
    },
    h('div', { className: 'bt-sr-body' },
      h('ol', { className: 'bt-sr-steps' },
        h('li', null, t('Quit DS Bot and any DeepSeek Harness window using this data folder.')),
        h('li', null, repairable
          ? t('Open {shell} in an empty folder and run the command below. It saves a verified .bak backup before replacing the log.', { shell: shellLabel })
          : t('Open {shell} in an empty folder and run the check command below to inspect all format errors.', { shell: shellLabel })),
        repairable
          ? h('li', null, t('Move aside any cached projection for this session in storages/session_projcache/sessions/, then reopen DS Bot.'))
          : null),
      h(DeepViewCode, {
        label: repairable
          ? t('Repair command ({shell})', { shell: shellLabel })
          : t('Check command ({shell})', { shell: shellLabel }),
        text: primaryCommand,
        foldLines: 6,
        foldChars: 2000,
        onCopy: text => copyText(text),
      }),
      record.logPath
        ? h('div', { className: 'bt-sr-path' },
            h('span', { className: 'bt-sr-path-label' }, t('Log file')),
            h('code', { className: 'bt-sr-path-val' }, record.logPath),
            h('button', {
              type: 'button',
              className: 'bt-mini dsb-tool-copy',
              'aria-label': copied === 'path' ? t('Copied') : t('Copy log path'),
              title: copied === 'path' ? t('Copied') : t('Copy log path'),
              onClick: () => copy('path', record.logPath),
            }, copied === 'path' ? h(CheckIcon) : h(CopyIcon)))
        : null,
      !repairable && record.reason
        ? h('p', { className: 'bt-sr-note' }, record.reason)
        : null)))
}

export function SessionRecoveryTail({ ctx }) {
  const sessionId = ctx?.sessionId
  const rosterRecord = ctx.use.roster(r => (sessionId ? (r?.corruptSessions?.[sessionId] ?? null) : null))
  const openError = ctx.use.session?.(s => (s?.openState === 'error' ? (s.openError ?? null) : null)) ?? null
  const openCorrupt = isCorruptSessionError(openError)
  const openErrorKey = openCorrupt ? `${openError?.code ?? ''}\0${openError?.message ?? String(openError ?? '')}` : ''
  const probeKey = sessionId && openCorrupt ? `${sessionId}\0${openErrorKey}` : null
  const [probe, setProbe] = useState({ key: null, status: 'idle', record: null })

  useEffect(() => {
    if (probeKey === null || rosterRecord !== null) return undefined
    if (typeof ctx.actions?.inspectSessionRecovery !== 'function') return undefined
    let cancelled = false
    setProbe({ key: probeKey, status: 'loading', record: null })
    void Promise.resolve(ctx.actions.inspectSessionRecovery(sessionId))
      .then((res) => {
        if (cancelled) return
        setProbe({ key: probeKey, status: 'done', record: res?.record ?? null })
      })
      .catch(() => {
        if (!cancelled) setProbe({ key: probeKey, status: 'done', record: null })
      })
    return () => {
      cancelled = true
      setProbe(prev => (prev.key === probeKey && prev.status === 'loading'
        ? { key: null, status: 'idle', record: null }
        : prev))
    }
  }, [probeKey, sessionId, rosterRecord, ctx.actions])

  const activeProbe = probeKey !== null && probe.key === probeKey ? probe : null
  const record = rosterRecord ?? (openCorrupt ? (activeProbe?.record ?? fallbackRecordFor(sessionId, openError)) : null)
  if (record === null) return null
  return h(SessionRecoveryCard, {
    record,
    loading: rosterRecord === null && activeProbe?.status === 'loading',
  })
}
