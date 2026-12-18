export interface DraftSnapshot {
  text: string
  version: number
}

export type DraftListener = (snapshot: DraftSnapshot, expectedText?: string) => void

const drafts = new Map<string, string>()
const versions = new Map<string, number>()
const listeners = new Map<string, Set<DraftListener>>()

function bumpVersion(chatKey: string): number {
  const next = (versions.get(chatKey) ?? 0) + 1
  versions.set(chatKey, next)
  return next
}

function notify(chatKey: string, snapshot: DraftSnapshot, expectedText?: string): void {
  const set = listeners.get(chatKey)
  if (set === undefined) return
  for (const listener of [...set]) listener(snapshot, expectedText)
}

export function draftTextOf(chatKey: string): string {
  return drafts.get(chatKey) ?? ''
}

export function draftVersionOf(chatKey: string): number {
  return versions.get(chatKey) ?? 0
}

export function draftSnapshotOf(chatKey: string): DraftSnapshot {
  return { text: draftTextOf(chatKey), version: draftVersionOf(chatKey) }
}

export function keepDraftText(chatKey: string, text: string): number {
  if (text === draftTextOf(chatKey)) return draftVersionOf(chatKey)
  if (text === '') drafts.delete(chatKey)
  else drafts.set(chatKey, text)
  const version = bumpVersion(chatKey)
  notify(chatKey, { text, version })
  return version
}

export function clearDraftTextIfUnchanged(
  chatKey: string,
  expectedText: string,
  expectedVersion?: number,
): boolean {
  if (draftTextOf(chatKey) !== expectedText) return false
  if (expectedVersion !== undefined && draftVersionOf(chatKey) !== expectedVersion) return false
  drafts.delete(chatKey)
  const version = bumpVersion(chatKey)
  notify(chatKey, { text: '', version }, expectedText)
  return true
}

export function subscribeDraftText(chatKey: string, listener: DraftListener): () => void {
  let set = listeners.get(chatKey)
  if (set === undefined) {
    set = new Set()
    listeners.set(chatKey, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(chatKey)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(chatKey)
  }
}
