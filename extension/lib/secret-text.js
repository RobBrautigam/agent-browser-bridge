/**
 * What a password box holds, taken out of a text in every spelling a page or a
 * script gives it.
 *
 * HTML, JSON and an address each write some characters as a short sequence of
 * others (`&quot;`, `\"`, `\u00e4`, `%2F`), and one may be written inside the
 * next (`\&quot;`, `%5C%22`, `\\\"`). Listing whole spellings always misses a
 * mix. So the text is read the other way: at each place, which characters can
 * stand there once up to LAYERS of those writings are undone. A value is found
 * where its characters can be read one after another.
 *
 * All the ways to read a place are followed together, never one and then back
 * for the next, so a crafted page cannot make the time explode; and the work is
 * counted, so what is left cannot stall the service worker either.
 *
 * Runs in the service worker, so it is written once for the HTML read and the
 * evaluated answer. It never logs and never throws on a value it cannot encode.
 */

export const HIDDEN = '[hidden: password box]'

/** In place of a text built to be slow to read: none of it, never the value. */
export const UNREAD = `${HIDDEN} This text could not be checked in time, so none of it is given.`

/** pageEval's own mark on a text it cut short, which can end inside a value. */
export const CUT = '...[truncated]'

/** Under this many characters a value is hidden only where it is the whole answer, its own tag, or in quotes. */
const INSIDE_FROM = 4
/** How many writings inside one another are undone: JSON in JSON in JSON in an attribute is four. */
const LAYERS = 4
/** Steps allowed for one answer: a fixed part, and so many for each character. An ordinary page takes under one each. */
const STEPS = 10_000_000
const STEPS_A_CHARACTER = 20

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }
const SHORT = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }
/** JSON and scripts put a backslash before these and mean the character itself. */
const ESCAPED = new Set(['"', "'", '/', '`', '\\'])
/** The characters a writing begins with; any other stands for itself alone. */
const OPENS = new Set(['\\', '%', '&', '+'])

const isHex = (c) => c.length === 1 && /[0-9a-fA-F]/.test(c)
const isDigit = (c) => c >= '0' && c <= '9' && c.length === 1

class TooMuch extends Error {}

/**
 * The readings of one text. `at(p)` gives every `[characters, end]` the text
 * can mean at `p`, and `open`: a writing that begins there runs off the end.
 */
function readerOf(text, spend) {
  const known = new Map()

  /** Every end of `literal` read from `p`; `open` when the text ends first. */
  const follow = (p, literal, layers) => {
    let ends = [p]
    let open = false
    for (const c of literal) {
      const next = new Set()
      for (const e of ends) {
        const r = read(e, layers)
        open ||= r.open
        for (const [got, end] of r.list) if (got === c) next.add(end)
      }
      if (!next.size) return { ends: [], open }
      ends = [...next]
    }
    return { ends, open }
  }

  /** Every `[digits, end]` of `width` hex digits read from `p`. */
  const hexFrom = (p, width, layers) => {
    const plain = text.slice(p, p + width)
    if (plain.length === width && /^[0-9a-fA-F]+$/.test(plain)) return { list: [[plain, p + width]], open: false }
    let states = [['', p]]
    let open = false
    for (let i = 0; i < width; i += 1) {
      const next = []
      for (const [digits, e] of states) {
        const r = read(e, layers)
        open ||= r.open
        for (const [got, end] of r.list) if (isHex(got)) next.push([digits + got, end])
      }
      states = next
    }
    return { list: states, open }
  }

  /** `&quot;`, `&#34;` and `&#x22;`, from just after the `&`. */
  const entityFrom = (p, layers, add) => {
    let q = p
    while (q < text.length && q - p < 12 && /[#a-zA-Z0-9]/.test(text[q])) q += 1
    // Nothing but letters and digits up to here: one reading, and most often none.
    if (q < text.length && !OPENS.has(text[q])) {
      const name = text.slice(p, q)
      const number = /^#(?:(\d+)|[xX]([0-9a-fA-F]+))$/.exec(name)
      const code = number ? (number[1] ? Number(number[1]) : parseInt(number[2], 16)) : -1
      if (text[q] !== ';') return false
      if (Object.hasOwn(NAMED, name)) add(NAMED[name], q + 1)
      else if (code >= 0 && code <= 0x10ffff) add(String.fromCodePoint(code), q + 1)
      return false
    }
    let open = false
    for (const [name, c] of Object.entries(NAMED)) {
      const got = follow(p, `${name};`, layers)
      open ||= got.open
      for (const end of got.ends) add(c, end)
    }
    const numbers = follow(p, '#', layers)
    open ||= numbers.open
    let states = numbers.ends.map((e) => ['', e])
    for (let i = 0; i < 12 && states.length; i += 1) {
      const next = []
      for (const [digits, e] of states) {
        const r = read(e, layers)
        open ||= r.open
        for (const [got, end] of r.list) {
          if (got === ';' && /^(?:\d+|[xX][0-9a-fA-F]+)$/.test(digits)) {
            const code = /^[xX]/.test(digits) ? parseInt(digits.slice(1), 16) : Number(digits)
            if (code <= 0x10ffff) add(String.fromCodePoint(code), end)
          } else if (isDigit(got) || (/^[xX]/.test(digits) && isHex(got)) || (!digits && /^[xX]$/.test(got))) next.push([digits + got, end])
        }
      }
      states = next
    }
    return open
  }

  /** The bytes of an address from just after the `%`: one alone (Latin-1), or the UTF-8 bytes of one character. */
  const bytesFrom = (p, layers, add) => {
    const first = hexFrom(p, 2, layers)
    let open = first.open
    for (const [digits, end] of first.list) {
      const lead = parseInt(digits, 16)
      add(String.fromCharCode(lead), end)
      const more = lead >= 0xf0 && lead < 0xf5 ? 3 : lead >= 0xe0 && lead < 0xf0 ? 2 : lead >= 0xc2 && lead < 0xe0 ? 1 : 0
      let states = [[lead & (0x3f >> more), end]]
      for (let i = 0; i < more; i += 1) {
        const next = []
        for (const [code, e] of states) {
          const sign = follow(e, '%', layers)
          open ||= sign.open
          for (const s of sign.ends) {
            const byte = hexFrom(s, 2, layers)
            open ||= byte.open
            for (const [d, stop] of byte.list) {
              const b = parseInt(d, 16)
              if (b >= 0x80 && b < 0xc0) next.push([(code << 6) | (b & 0x3f), stop])
            }
          }
        }
        states = next
      }
      if (more) for (const [code, stop] of states) if (code <= 0x10ffff) add(String.fromCodePoint(code), stop)
    }
    return open
  }

  function read(p, layers) {
    if (p >= text.length) return { list: [], open: true }
    const raw = text[p]
    if (!layers || !OPENS.has(raw)) return { list: [[raw, p + 1]], open: false }
    const key = p * (LAYERS + 1) + layers
    const before = known.get(key)
    if (before) return before
    const list = [[raw, p + 1]]
    const keyOf = (c, end) => end * 0x110000 + c.codePointAt(0)
    const seen = new Set([keyOf(raw, p + 1)])
    let tried = 0
    const add = (c, end) => {
      tried += 1
      const one = keyOf(c, end)
      if (seen.has(one)) return
      seen.add(one)
      list.push([c, end])
    }
    const inner = read(p, layers - 1)
    let open = inner.open
    for (const [c, end] of inner.list) {
      add(c, end)
      if (c === '+') add(' ', end)
      else if (c === '&') open = entityFrom(end, layers - 1, add) || open
      else if (c === '%') open = bytesFrom(end, layers - 1, add) || open
      else if (c === '\\') {
        const after = read(end, layers - 1)
        open ||= after.open
        for (const [d, stop] of after.list) {
          if (ESCAPED.has(d)) add(d, stop)
          else if (SHORT[d]) add(SHORT[d], stop)
          else if (d === 'u' || d === 'x') {
            const code = hexFrom(stop, d === 'u' ? 4 : 2, layers - 1)
            open ||= code.open
            for (const [digits, last] of code.list) add(String.fromCharCode(parseInt(digits, 16)), last)
          }
        }
      }
    }
    spend(10 + 6 * tried)
    const found = { list, open }
    if (known.size > 200_000) known.clear()
    known.set(key, found)
    return found
  }

  return (p) => read(p, LAYERS)
}

/**
 * The furthest place where `value`, read from `at`, ends (-1: it does not), and
 * whether the text ends inside it. `been` holds the places other starts of this
 * value came through, which are not followed again: what comes of them is
 * inside what the earlier start found.
 */
function endOf(text, value, at, read, spend, been) {
  const n = value.length
  let i = 0
  let p = at
  // Nearly every start fails within a character or two: no sets until a place has two readings.
  while (i < n && p < text.length && !OPENS.has(text[p])) {
    if (text[p] !== value[i]) return { end: -1, cut: false }
    i += 1
    p += 1
    spend(1)
  }
  if (i === n) return { end: p, cut: false }
  let cut = false
  let now = new Set([p])
  let next = new Set()
  // A character past U+FFFF is two in a string, and one writing can give both at once.
  let later = new Set()
  for (; i < n && (now.size || next.size); i += 1) {
    for (const e of now) {
      if (e < text.length && !OPENS.has(text[e])) {
        spend(1)
        if (text[e] === value[i]) next.add(e + 1)
        continue
      }
      spend(8)
      const place = i * (text.length + 1) + e
      if (been.has(place)) continue
      been.add(place)
      const r = read(e)
      spend(6 * r.list.length)
      // The start must be there whole: a text that ends in `%` begins no value.
      if (r.open && i > 0) cut = true
      for (const [c, end] of r.list) {
        if (c.length === 1 ? c === value[i] : value.startsWith(c, i)) (c.length === 1 ? next : later).add(end)
      }
    }
    now = next
    next = later
    later = new Set()
  }
  return { end: i === n && now.size ? Math.max(...now) : -1, cut }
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
  const held = new Set(values)
  // An address cannot carry half a surrogate pair: it carries U+FFFD in its place.
  for (const v of [...held]) held.add(v.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd'))
  const inside = [...held].filter((v) => v.length >= INSIDE_FROM)
  const three = [...held].filter((v) => v.length === 3)
  if (!inside.length && !three.length) return (text) => text

  const byFirst = new Map()
  for (const v of inside) byFirst.set(v[0], [...(byFirst.get(v[0]) || []), v])
  const firsts = new Set([...OPENS, ...byFirst.keys(), ...(three.length ? ['"'] : [])])
  const starts = new RegExp(`[${[...firsts].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}]`, 'g')

  // One allowance for every text of an answer, so many small ones cannot stall it either.
  let left = STEPS
  const spend = (n) => {
    left -= n
    if (left < 0) throw new TooMuch()
  }

  /** The stretches of a text that hold a value, in order, none touching the next one's inside. */
  const stretches = (text, cutAtEnd) => {
    left = Math.max(0, left) + STEPS_A_CHARACTER * text.length
    const read = readerOf(text, spend)
    const been = new Map(inside.map((v) => [v, new Set()]))
    const found = []
    const take = (from, to) => {
      const last = found[found.length - 1]
      // Two values that overlap are one stretch, so neither leaves its head or its tail.
      if (last && from < last[1]) {
        last[0] = Math.min(last[0], from)
        last[1] = Math.max(last[1], to)
      } else found.push([from, to])
    }
    const marked = (from, to) => {
      const near = Math.max(0, from - HIDDEN.length)
      const k = text.slice(near, to + HIDDEN.length).indexOf(HIDDEN)
      return k >= 0 && near + k <= from && near + k + HIDDEN.length >= to
    }
    starts.lastIndex = 0
    for (let m = starts.exec(text); m; m = starts.exec(text)) {
      const at = m.index
      const readings = OPENS.has(m[0]) ? read(at).list : [[m[0], at + 1]]
      const ownType = html && text[at - 1] === '"' && /\stype="$/i.test(text.slice(Math.max(0, at - 7), at))
      let to = -1
      for (const c of new Set(readings.map(([c]) => c[0]))) {
        for (const v of ownType ? [] : byFirst.get(c) || []) {
          const { end, cut } = endOf(text, v, at, read, spend, been.get(v))
          to = Math.max(to, end, cutAtEnd && cut ? text.length : -1)
        }
      }
      if (to > at && !marked(at, to)) take(at, to)
      if (!three.length || (html && m[0] === '"' && text[at - 1] === '=')) continue
      for (const [c, open] of readings) {
        if (c !== '"') continue
        for (const v of three) {
          const { end } = endOf(text, v, open, read, spend, new Set())
          if (end > open && read(end).list.some(([d]) => d === '"')) take(open, end)
        }
      }
    }
    return found
  }

  return (text) => {
    const cutAtEnd = text.endsWith(CUT)
    const body = cutAtEnd ? text.slice(0, -CUT.length) : text
    let found
    try {
      found = stretches(body, cutAtEnd)
    } catch (err) {
      if (!(err instanceof TooMuch)) throw err
      return UNREAD
    }
    let out = ''
    let from = 0
    for (const [at, to] of found) {
      out += body.slice(from, at) + HIDDEN
      from = to
    }
    return out + body.slice(from) + (cutAtEnd ? CUT : '')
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
