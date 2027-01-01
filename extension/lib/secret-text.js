/**
 * What a password box holds, taken out of a text in every spelling a page or a
 * script gives it.
 *
 * One value has many spellings: as it stands, in HTML, in JSON (a slash as
 * `\/`, an accented letter as `\u00e4`), in JSON inside an attribute
 * (`\&quot;`), in an address (`%2F` or `%2f`, a space as `+`). Listing whole
 * spellings always misses a mix, so each CHARACTER of a value carries its own,
 * and a value matches a text that spells its characters one after another.
 *
 * Runs in the service worker, so it is written once for the HTML read and the
 * evaluated answer. It never logs and never throws on a value it cannot encode.
 */

export const HIDDEN = '[hidden: password box]'

/** pageEval's own mark on a text it cut short, which can end inside a value. */
export const CUT = '...[truncated]'

/** Under this many characters a value is hidden only where it is the whole answer, its own tag, or in quotes. */
const INSIDE_FROM = 4
/** Characters to one pattern: a long value is matched piece after piece, never as one huge pattern. */
const PIECE = 120

const NAMED = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos', '\u00a0': 'nbsp' }
const SHORT = { '\n': 'n', '\r': 'r', '\t': 't', '\b': 'b', '\f': 'f' }
/** The start of a spelling that a cut left unfinished. */
const UNFINISHED = String.raw`(?:(?:\\{1,4}u?[0-9a-fA-F]{0,4}){1,2}|(?:%[0-9a-fA-F]{0,2}){1,4}|&[#a-zA-Z0-9]{0,8})?`

const plain = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
const hex = (n, width) => n.toString(16).padStart(width, '0').replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`)
const percent = (bytes) => Array.from(bytes, (b) => `%(?:25)?${hex(b, 2)}`).join('')

/** A pattern for one character in any of its spellings, the longer ones first. */
function spellings(ch) {
  const code = ch.codePointAt(0)
  const forms = [Array.from({ length: ch.length }, (_, i) => `\\\\{1,4}u${hex(ch.charCodeAt(i), 4)}`).join('')]
  const entities = [`&(?:amp;)?#(?:0*${code}|[xX]0*${hex(code, 1)});`]
  if (NAMED[ch]) entities.push(`&(?:amp;)?${NAMED[ch]};`)
  forms.push(percent(new TextEncoder().encode(ch)))
  if (code > 127 && code < 256) forms.push(percent([code]))
  if (ch === ' ') forms.push('\\+')
  if (SHORT[ch]) forms.push(`\\\\{1,4}${SHORT[ch]}`)
  const whole = [...entities, plain(ch)]
  // JSON and scripts put a backslash before these.
  if ('"\'/`'.includes(ch)) return `(?:${forms.join('|')}|\\\\{0,4}(?:${whole.join('|')}))`
  return `(?:${forms.join('|')}|${whole.join('|')})`
}

/** One pattern a character; a run of backslashes is one, because JSON doubles each. */
function charactersOf(value) {
  const out = []
  for (const part of value.match(/\\+|[^\\]+/g) || []) {
    if (part[0] !== '\\') {
      for (const ch of part) out.push(spellings(ch))
      continue
    }
    const n = part.length
    const one = [`\\\\{1,4}u005[cC]`, `%(?:25)?5[cC]`, `&(?:amp;)?#(?:0*92|[xX]0*5[cC]);`]
    out.push(`(?:${one.map((form) => `(?:${form}){${n}}`).join('|')}|\\\\{${n},${4 * n}})`)
  }
  return out
}

/** The parts of one value: each a pattern for all of it, and one for its start where a text was cut. */
function partsOf(value) {
  const characters = charactersOf(value)
  const parts = []
  for (let i = 0; i < characters.length; i += PIECE) {
    const piece = characters.slice(i, i + PIECE)
    parts.push({
      whole: new RegExp(piece.join(''), 'y'),
      start: new RegExp(`${piece.join('(?:')}${')?'.repeat(piece.length - 1)}${UNFINISHED}$`, 'y'),
    })
  }
  return { parts, length: characters.length, lead: characters.slice(0, 3).join('') }
}

/** Where this value ends when one of its spellings begins at `at`, else -1. */
function endOf(text, at, { parts }) {
  let end = at
  for (const { whole } of parts) {
    whole.lastIndex = end
    if (!whole.test(text)) return -1
    end = whole.lastIndex
  }
  return end
}

/** True when the text, cut at its end, stops inside a spelling that begins at `at`. */
function stopsInside(text, at, { parts }) {
  let end = at
  for (const { whole, start } of parts) {
    start.lastIndex = end
    if (start.test(text)) return true
    whole.lastIndex = end
    if (!whole.test(text)) return false
    end = whole.lastIndex
    if (end >= text.length) return true
  }
  return false
}

/**
 * A function that takes the values out of a text.
 *
 * @param {Iterable<string>} values  what the password boxes hold
 * @param {{html?: boolean}} [how]   `html`: the text is a page's HTML, where an
 *   attribute of three equal digits (`width="739"`) is no code and the word in
 *   `type="password"` is no value
 */
export function secretHider(values, { html = false } = {}) {
  const held = [...new Set(values)]
  // The longest first, so one box's value inside another's leaves no tail behind.
  const inside = held.filter((v) => v.length >= INSIDE_FROM).sort((a, b) => b.length - a.length).map(partsOf)
  const lead = inside.length ? new RegExp(inside.map((v) => v.lead).join('|'), 'g') : null
  const three = held.filter((v) => v.length === 3).map((v) => [...v].map(spellings).join('')).join('|')
  const quoted = three ? new RegExp(`(${html ? '(?<!=)' : ''}\\\\{0,4}"|&quot;)(?:${three})(?=\\\\{0,4}"|&quot;)`, 'g') : null
  const reach = 14 * Math.max(0, ...inside.map((v) => v.length))

  const whole = (text) => {
    if (!lead) return text
    let out = ''
    let from = 0
    lead.lastIndex = 0
    for (let m = lead.exec(text); m; m = lead.exec(text)) {
      const at = m.index
      const ownType = html && /\stype="$/i.test(text.slice(Math.max(0, at - 7), at))
      const end = ownType ? -1 : inside.reduce((got, v) => (got > 0 ? got : endOf(text, at, v)), -1)
      if (end > at) {
        out += text.slice(from, at) + HIDDEN
        from = end
      }
      lead.lastIndex = end > at ? end : at + 1
    }
    return out + text.slice(from)
  }
  const cutShort = (text) => {
    if (!inside.length || !text.endsWith(CUT)) return text
    const body = text.slice(0, -CUT.length)
    // The earliest start that runs to the cut is the longest, over every value.
    for (let at = Math.max(0, body.length - reach); at < body.length; at += 1) {
      if (inside.some((v) => stopsInside(body, at, v))) return body.slice(0, at) + HIDDEN + CUT
    }
    return text
  }
  return (text) => {
    const done = cutShort(whole(text))
    return quoted ? done.replace(quoted, (_all, open) => open + HIDDEN) : done
  }
}

/**
 * An evaluated answer with the values taken out: one that IS a value whatever
 * its length, and the longer ones wherever they stand inside a text.
 *
 * @param {*} answer
 * @param {{values: Set<string>, own: Set<string>}} held  `own`: a plain word in
 *   a box known only by a name such as "pin", hidden as itself and not in a text
 */
export function hideSecrets(answer, { values, own }) {
  if (!values.size && !own.size) return answer
  const inText = secretHider(values)
  const is = (s) => values.has(s) || own.has(s)
  const clean = (v) => {
    if (typeof v === 'number') return String(v).length >= INSIDE_FROM && values.has(String(v)) ? HIDDEN : v
    if (typeof v === 'string') return is(v) ? HIDDEN : inText(v)
    if (Array.isArray(v)) return v.map(clean)
    if (!v || typeof v !== 'object') return v
    const out = new Map()
    for (const [key, item] of Object.entries(v)) {
      const name = clean(key)
      let free = name
      // Two keys that are both hidden stay two entries.
      for (let n = 2; out.has(free); n += 1) free = `${name} ${n}`
      out.set(free, clean(item))
    }
    return Object.fromEntries(out)
  }
  return clean(answer)
}
