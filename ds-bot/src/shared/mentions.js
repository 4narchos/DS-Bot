// "@Name" is read by one rule everywhere: the group host picks who answers with it,
// and the client draws the same mentions in the bubbles, so what the user sees called
// is what gets called. Pure, so both sides import it.

export const ALL_WORDS = ['all', 'everyone', '所有人', '全体']
// The speaker names a group log and a Bot's own chat give the user ("User: …",
// "You: …"). A Bot with one of them would read as the user.
export const USER_NAMES = ['user', 'you']
// The name a group log line goes by. A Bot named before such names were refused still
// never reads as the user.
export const speakerOf = line => (line.botId !== undefined && USER_NAMES.includes(String(line.who ?? '').trim().toLowerCase()) ? `Bot "${line.who}"` : line.who)
// A letter, digit, "_" or "-" after a name means a longer word ("@Mi" in "@MiniMax"),
// and "/", "\" or a "." that goes on into a word mean a path: DSH writes a file
// reference as "@docs/guide.md", which must not call a Bot named Docs. A letter,
// digit, "_", "." or "/" before "@" means an address ("a@b", "medium.com/@Writer").
const isWordAscii = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45
const isGoesOnAt = (text, pos) => {
  if (pos >= text.length) return false
  const c = text.charCodeAt(pos)
  if (isWordAscii(c) || c === 47 || c === 92) return true
  if (c === 46 && pos + 1 < text.length) return isWordAscii(text.charCodeAt(pos + 1))
  return false
}
const isAddressBefore = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 47
const FENCE_LEAD = /^ {0,3}(?:(?:> ?|(?:[-*+]|\d+[.)]) +) {0,3})*$/
// Code spans, fenced code blocks (``` / ~~~), and Markdown links ([...](...) / [...][ref])
// are literal text; exported so both host routing and mobile composer pickers use one rule.
export function literalSpans(text) {
  const value = String(text ?? '')
  if (value === '') return []
  const hasLink = value.indexOf('](') !== -1 || value.indexOf('][') !== -1
  if (value.indexOf('`') === -1 && value.indexOf('~') === -1 && !hasLink) return []
  const spans = []
  const len = value.length
  let i = 0
  while (i < len) {
    const ch = value.charCodeAt(i)
    if (ch === 96 /* ` */) {
      let run = 1
      while (i + run < len && value.charCodeAt(i + run) === 96) run += 1
      if (run >= 3) {
        let j = i + run
        let closeEnd = len
        while (j < len) {
          if (value.charCodeAt(j) === 96) {
            let closeRun = 1
            while (j + closeRun < len && value.charCodeAt(j + closeRun) === 96) closeRun += 1
            if (closeRun >= run) { closeEnd = j + closeRun; break }
            j += closeRun
          } else {
            j += 1
          }
        }
        spans.push({ start: i, end: closeEnd })
        i = closeEnd
        continue
      }
      let j = i + run
      let closeEnd = -1
      while (j < len) {
        const c = value.charCodeAt(j)
        if (c === 10 || c === 13) break
        if (c === 96) {
          let closeRun = 1
          while (j + closeRun < len && value.charCodeAt(j + closeRun) === 96) closeRun += 1
          if (closeRun === run) { closeEnd = j + closeRun; break }
          j += closeRun
        } else {
          j += 1
        }
      }
      if (closeEnd !== -1) {
        spans.push({ start: i, end: closeEnd })
        i = closeEnd
      } else {
        i += run
      }
      continue
    }
    if (ch === 126 /* ~ */) {
      let run = 1
      while (i + run < len && value.charCodeAt(i + run) === 126) run += 1
      if (run >= 3) {
        let lineStart = i
        while (lineStart > 0 && value.charCodeAt(lineStart - 1) !== 10 && value.charCodeAt(lineStart - 1) !== 13) lineStart -= 1
        const lead = value.slice(lineStart, i)
        if (FENCE_LEAD.test(lead)) {
          let openQuotes = 0
          let afterLastQuote = 0
          for (let q = 0; q < lead.length; q += 1) {
            if (lead.charCodeAt(q) === 62 /* > */) {
              openQuotes += 1
              afterLastQuote = q + 1
            }
          }
          const tailLead = lead.slice(afterLastQuote)
          const hasListMarker = /[-*+]|\d+[.)]/.test(tailLead)
          const maxCloseSpaces = hasListMarker ? tailLead.length + 3 : 3
          let j = i + run
          while (j < len && value.charCodeAt(j) !== 10) j += 1
          let closeEnd = len
          while (j < len) {
            if (value.charCodeAt(j) === 10) j += 1
            let s = j
            let matchedQuotes = 0
            while (matchedQuotes < openQuotes) {
              let sp = 0
              while (s < len && value.charCodeAt(s) === 32 && sp < 3) { s += 1; sp += 1 }
              if (s < len && value.charCodeAt(s) === 62 /* > */) {
                s += 1
                if (s < len && value.charCodeAt(s) === 32) s += 1
                matchedQuotes += 1
              } else {
                break
              }
            }
            if (matchedQuotes === openQuotes) {
              let sp = 0
              while (s < len && value.charCodeAt(s) === 32 && sp < maxCloseSpaces) { s += 1; sp += 1 }
              let closeRun = 0
              while (s + closeRun < len && value.charCodeAt(s + closeRun) === 126) closeRun += 1
              if (closeRun >= run) {
                let k = s + closeRun
                while (k < len && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9 || value.charCodeAt(k) === 13)) k += 1
                if (k === len || value.charCodeAt(k) === 10) { closeEnd = k; break }
              }
            }
            while (j < len && value.charCodeAt(j) !== 10) j += 1
          }
          spans.push({ start: i, end: closeEnd })
          i = closeEnd
          continue
        }
      }
      i += run
      continue
    }
    if (ch === 91 /* [ */ && hasLink) {
      let depth = 1
      let j = i + 1
      while (j < len && depth > 0) {
        const c = value.charCodeAt(j)
        if (c === 10 || c === 13) break
        if (c === 92 && j + 1 < len) { j += 2; continue }
        if (c === 96) {
          let run = 1
          while (j + run < len && value.charCodeAt(j + run) === 96) run += 1
          let k = j + run
          let closed = -1
          while (k < len && value.charCodeAt(k) !== 10 && value.charCodeAt(k) !== 13) {
            if (value.charCodeAt(k) === 96) {
              let cr = 1
              while (k + cr < len && value.charCodeAt(k + cr) === 96) cr += 1
              if (cr === run) { closed = k + cr; break }
              k += cr
            } else {
              k += 1
            }
          }
          j = closed !== -1 ? closed : j + run
          continue
        }
        if (c === 91) depth += 1
        else if (c === 93) depth -= 1
        j += 1
      }
      if (depth === 0 && j < len) {
        const next = value.charCodeAt(j)
        if (next === 40 /* ( */) {
          let k = j + 1
          while (k < len && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
          let pDepth = 1
          let valid = true
          if (k < len && value.charCodeAt(k) === 60 /* < */) {
            k += 1
            while (k < len && value.charCodeAt(k) !== 62 /* > */) {
              const c = value.charCodeAt(k)
              if (c === 10 || c === 13 || c === 60) { valid = false; break }
              if (c === 92 && k + 1 < len) { k += 2; continue }
              k += 1
            }
            if (valid && k < len && value.charCodeAt(k) === 62) {
              k += 1
            } else {
              valid = false
            }
          }
          while (valid && k < len && pDepth > 0) {
            const c = value.charCodeAt(k)
            if (c === 10 || c === 13) { valid = false; break }
            if (c === 92 && k + 1 < len) { k += 2; continue }
            if (c === 32 || c === 9) {
              while (k < len && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
              if (k >= len) { valid = false; break }
              const q = value.charCodeAt(k)
              if (q === 41 && pDepth === 1) { pDepth = 0; k += 1; break }
              if (q === 34 || q === 39) {
                k += 1
                while (k < len && value.charCodeAt(k) !== q && value.charCodeAt(k) !== 10 && value.charCodeAt(k) !== 13) {
                  if (value.charCodeAt(k) === 92 && k + 1 < len) k += 2
                  else k += 1
                }
                if (k >= len || value.charCodeAt(k) !== q) { valid = false; break }
                k += 1
                while (k < len && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
                if (k < len && value.charCodeAt(k) === 41 && pDepth === 1) { pDepth = 0; k += 1; break }
                valid = false
                break
              }
              valid = false
              break
            }
            if (c === 40) pDepth += 1
            else if (c === 41) pDepth -= 1
            k += 1
          }
          if (valid && pDepth === 0) {
            spans.push({ start: i, end: k })
            i = k
            continue
          }
        } else if (next === 91 /* [ */) {
          let k = j + 1
          let valid = true
          while (k < len) {
            const c = value.charCodeAt(k)
            if (c === 10 || c === 13 || c === 91) { valid = false; break }
            if (c === 92 && k + 1 < len) { k += 2; continue }
            if (c === 93) break
            k += 1
          }
          if (valid && k < len && value.charCodeAt(k) === 93) {
            spans.push({ start: i, end: k + 1 })
            i = k + 1
            continue
          }
        }
      }
    }
    i += 1
  }
  return spans
}

const ALL_ENTRIES = ALL_WORDS.map(word => ({ word, lower: word.toLowerCase(), len: word.length, first: word.toLowerCase().charCodeAt(0) }))

const asciiLower = (c) => (c >= 65 && c <= 90 ? c + 32 : c)
const fitsAtLower = (text, at, lower, len, first) => {
  if (at + len > text.length) return false
  const c0 = text.charCodeAt(at)
  if (c0 < 128 && first < 128 && asciiLower(c0) !== first) return false
  if (isGoesOnAt(text, at + len)) return false
  return text.slice(at, at + len).toLowerCase() === lower
}
const overlaps = (spans, start, end) => spans.some(span => start < span.end && span.start < end)

const sortedBotsCache = new WeakMap()
function sortedBotEntries(bots) {
  if (!Array.isArray(bots) || bots.length === 0) return []
  const cached = sortedBotsCache.get(bots)
  if (cached !== undefined && cached.sourceLen === bots.length) {
    let valid = true
    const entries = cached.entries
    if (cached.validCount === bots.length) {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (bots[entry.index] !== entry.bot || entry.bot?.name !== entry.name) { valid = false; break }
      }
      if (valid) return entries
    }
  }
  const entries = []
  for (let i = 0; i < bots.length; i += 1) {
    const bot = bots[i]
    const name = bot?.name
    if (!name) continue
    const lower = name.toLowerCase()
    entries.push({ bot, name, lower, len: name.length, first: lower.charCodeAt(0), index: i })
  }
  entries.sort((a, b) => b.len - a.len)
  sortedBotsCache.set(bots, { sourceLen: bots.length, validCount: entries.length, entries })
  return entries
}

// What a Bot may be named: something "@" can call without a second reading.
export function nameProblem(name) {
  const text = String(name ?? '').trim()
  if (text === '') return 'A Bot needs a name'
  if (/[@`\r\n]/.test(text)) return 'A Bot name cannot contain @, ` or a line break'
  if (ALL_WORDS.includes(text.toLowerCase())) return `"${text}" calls everyone in a group, so it cannot be a Bot name`
  if (USER_NAMES.includes(text.toLowerCase())) return `"${text}" stands for the user in a chat, so it cannot be a Bot name`
  return undefined
}

// DSH writes each referenced conversation into the message once as "@label"; that one
// occurrence per listed label is a reference, not a call. Longest labels go first so
// "@K notes" is never read as the label "K".
export function referenceSpans(text, labels = []) {
  if (!labels || labels.length === 0 || text.indexOf('@') === -1) return []
  const spans = []
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const mention = `@${label}`
    for (let at = text.indexOf(mention); at !== -1; at = text.indexOf(mention, at + 1)) {
      const end = at + mention.length
      if ((at > 0 && isAddressBefore(text.charCodeAt(at - 1))) || isGoesOnAt(text, end) || overlaps(spans, at, end)) continue
      spans.push({ start: at, end, label })
      break
    }
  }
  return spans.sort((a, b) => a.start - b.start)
}

// Every "@Name" and "@all" outside code, links and references, in order. Longest names
// match first, so "@新 Bot 2" is never "@新 Bot"; a name may hold spaces.
export function mentionSpans(text, bots, { references = [] } = {}) {
  const value = String(text ?? '')
  let at = value.indexOf('@')
  if (at === -1) return []
  const skip = literalSpans(value)
  if (references.length > 0) {
    const refs = referenceSpans(value, references)
    for (let i = 0; i < refs.length; i += 1) skip.push(refs[i])
    if (skip.length > 1) skip.sort((a, b) => a.start - b.start)
  }
  const byLength = sortedBotEntries(bots)
  const spans = []
  let skipIdx = 0
  for (; at !== -1; at = value.indexOf('@', at + 1)) {
    if (at > 0 && isAddressBefore(value.charCodeAt(at - 1))) continue
    while (skipIdx < skip.length && skip[skipIdx].end <= at) skipIdx += 1
    if (skipIdx < skip.length && skip[skipIdx].start <= at) {
      at = skip[skipIdx].end - 1
      continue
    }
    let bot
    for (let i = 0; i < byLength.length; i += 1) {
      const c = byLength[i]
      if (fitsAtLower(value, at + 1, c.lower, c.len, c.first)) {
        bot = c.bot
        break
      }
    }
    let all
    if (!bot) {
      for (let i = 0; i < ALL_ENTRIES.length; i += 1) {
        const entry = ALL_ENTRIES[i]
        if (fitsAtLower(value, at + 1, entry.lower, entry.len, entry.first)) {
          all = entry.word
          break
        }
      }
    }
    if (!bot && !all) continue
    const end = at + 1 + (bot ? bot.name.length : all.length)
    spans.push(bot ? { start: at, end, bot } : { start: at, end, all: true })
    at = end - 1
  }
  return spans
}

// Resolve historical spelling against the Bot that held it when the message
// was written. The span still carries that Bot's stable id and current profile.
export function historicalMentionSpans(text, bots, time, options) {
  if (!Number.isFinite(time)) return mentionSpans(text, bots, options)
  const names = []
  for (const bot of bots) {
    if (!bot || (Number.isFinite(bot.createdAt) && bot.createdAt > time)) continue
    const prior = bot.mentionNames?.find(entry => time < entry.until)
    names.push(prior ? { name: prior.name, bot } : { name: bot.name, bot })
  }
  return mentionSpans(text, names, options).map(span => (span.bot ? { ...span, bot: span.bot.bot, renamed: span.bot.name !== span.bot.bot.name } : span))
}

export const captureMentionRefs = (text, bots, options) => mentionSpans(text, bots, options)
  .flatMap(({ start, end, bot }) => bot ? [{ start, end, botId: bot.id }] : [])

export const sliceMentionRefs = (refs, start, end) => refs?.flatMap(ref =>
  ref.start >= start && ref.end <= end ? [{ ...ref, start: ref.start - start, end: ref.end - start }] : [])

export function resolvedMentionSpans(text, bots, time, { references = [], refs } = {}) {
  if (refs === undefined) return historicalMentionSpans(text, bots, time, { references })
  const skip = referenceSpans(text, references)
  return refs.flatMap(({ start, end, botId }) => {
    if (end > text.length || text[start] !== '@' || overlaps(skip, start, end)) return []
    const bot = bots.find(item => item?.id === botId)
    return bot ? [{ start, end, bot, renamed: true }] : []
  })
}
