/**
 * Functions injected into pages by chrome.scripting.executeScript.
 *
 * HARD CONSTRAINT: every function in this file is serialized with
 * Function.prototype.toString and recompiled inside the target page. It
 * captures NOTHING from this module - no imports, no shared helpers, no closure
 * variables, no constants. That is why the same small helpers are repeated
 * inside each function instead of being hoisted. Resist tidying that up:
 * hoisting a helper produces a ReferenceError in the page at runtime, not a
 * build error here.
 *
 * Each function takes exactly one plain object (passed as `args: [payload]`)
 * and returns a JSON-serializable value. Expected failures return a typed
 * `{ ok: false, reason }` so the caller can map them onto a protocol error
 * code; only genuinely unexpected conditions throw.
 *
 * `behavior: 'instant'` is passed to every scroll on purpose. A page with
 * `scroll-behavior: smooth` in CSS otherwise animates the scroll, and the
 * geometry read immediately afterwards is the geometry from before the scroll -
 * which makes a click land on whatever used to be at those coordinates.
 *
 * This module touches no chrome.* API, which is also what lets it be imported
 * by a plain Node script for the shape check in tmp/.
 */

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

/** Cheap page facts. Used on its own and as the tail of several other ops. */
export function pageInfo() {
  const se = document.scrollingElement || document.documentElement
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY),
    scrollHeight: se ? se.scrollHeight : 0,
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    devicePixelRatio: window.devicePixelRatio || 1,
  }
}

/**
 * Rendered text, whitespace-normalized, sliced by a character cursor.
 * innerText (not textContent) so the result reflects what a human sees:
 * it honors display:none and inserts line breaks at block boundaries.
 */
export function pageReadText(payload) {
  const { maxChars = 0, cursor = 0 } = payload || {}
  const body = document.body
  const raw = body ? body.innerText || '' : ''
  const text = raw
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const total = text.length
  const start = Math.max(0, Math.min(Number(cursor) || 0, total))
  const content = maxChars > 0 ? text.slice(start, start + maxChars) : text.slice(start)
  const end = start + content.length
  return {
    ok: true,
    format: 'text',
    total,
    start,
    content,
    next: end < total ? end : null,
    url: location.href,
    title: document.title,
  }
}

/**
 * Serialized DOM, sliced by the same character cursor as pageReadText.
 *
 * What is in a password box is taken out before the slice: the `value`
 * attribute of the box's own tag (a framework keeps it in step with what was
 * typed or filled), and the same characters anywhere else in the page.
 */
export function pageReadHtml(payload) {
  const { maxChars = 0, cursor = 0, rules = null } = payload || {}
  // A password or one-time-code box, by the guard's own rules (SECRET_FIELD_RULES,
  // passed in): "show password" turns the type into text, so the type alone is not enough.
  const isSecret = (el) => {
    const tag = String(el.tagName || '').toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return false
    const at = (n) => String((el.getAttribute && el.getAttribute(n)) || '')
    const type = (at('type') || String(el.type || '')).toLowerCase()
    if (type === 'password') return true
    if (/^(submit|button|reset|image|checkbox|radio|range|color|file|email)$/.test(type)) return false
    // A hidden switch such as show_password=true is no password; a hidden copy of one still is.
    if (type === 'hidden' && /^(true|false|yes|no|on|off|null|none|\d{0,3})$/i.test(String(el.value || ''))) return false
    if (!rules) return false
    if (at('autocomplete').toLowerCase().split(/\s+/).some((t) => rules.autocomplete.includes(t))) return true
    const label = Array.prototype.map.call(el.labels || [], (l) => l.textContent || '')
    for (const id of at('aria-labelledby').split(/\s+/).filter(Boolean)) {
      const n = document.getElementById(id)
      if (n) label.push(n.textContent || '')
    }
    label.push(at('aria-label'), at('placeholder'), at('title'))
    return [at('name'), at('id'), label.join(' ')].some((text) => {
      const words = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
      if (words.some((w) => rules.words.includes(w) || w.startsWith('password'))) return true
      return rules.phrases.some((p) => new RegExp(p).test(words.join(' ')))
    })
  }

  const HIDDEN = '[hidden: password box]'
  let html = document.documentElement ? document.documentElement.outerHTML || '' : ''
  const spelled = new Set()
  for (const el of Array.prototype.filter.call(document.querySelectorAll('input,textarea'), isSecret)) {
    const tag = el.outerHTML || ''
    const blank = tag
      .replace(/(\svalue=")[^"]*(")/i, (_m, open, close) => open + HIDDEN + close)
      .replace(/>[\s\S]*<\/textarea>$/i, () => '>' + HIDDEN + '</textarea>')
    if (tag && blank !== tag) html = html.split(tag).join(blank)
    for (const v of [el.value, el.getAttribute('value')]) {
      // A shorter one is hidden in its own tag alone: "on" is in every page.
      if (typeof v !== 'string' || v.length < 4) continue
      const escaped = v.replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;')
      const forms = [v, escaped, escaped.replace(/"/g, '&quot;'), escaped.replace(/</g, '&lt;').replace(/>/g, '&gt;')]
      forms.push(escaped.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
      const json = JSON.stringify(v).slice(1, -1)
      const hex = (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
      forms.push(json, json.replace(/[<>&']/g, hex), json.replace(/[<>&']/g, (c) => '\\u' + hex(c).slice(2).toUpperCase()))
      try {
        forms.push(encodeURIComponent(v), new URLSearchParams([['', v]]).toString().slice(1))
      } catch (_e) {
        /* a lone surrogate has no encoded form */
      }
      for (const form of forms) spelled.add(form)
    }
  }
  // The longest first over every box, so one box's value inside another's leaves no tail behind.
  for (const form of [...spelled].sort((a, b) => b.length - a.length)) html = html.split(form).join(HIDDEN)
  const total = html.length
  const start = Math.max(0, Math.min(Number(cursor) || 0, total))
  const content = maxChars > 0 ? html.slice(start, start + maxChars) : html.slice(start)
  const end = start + content.length
  return {
    ok: true,
    format: 'html',
    total,
    start,
    content,
    next: end < total ? end : null,
    url: location.href,
    title: document.title,
  }
}

/**
 * The interactable-element snapshot.
 *
 * Returns elements in document order with a role, an accessible name and a
 * selector. Refs (`e1`, `e2`, ...) are minted by the service worker, not here,
 * because the ref registry has to outlive this injection - see lib/snapshot.js.
 *
 * Main frame only in v1. Cross-frame refs need a frameId in the handle and
 * nothing in the v1 tool surface asks for one.
 */
export function pageSnapshot(payload) {
  const { limit = 300, rules = null } = payload || {}

  // A password or one-time-code box, by the guard's own rules (SECRET_FIELD_RULES,
  // passed in): "show password" turns the type into text, so the type alone is not enough.
  const isSecret = (el) => {
    const tag = String(el.tagName || '').toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return false
    const at = (n) => String((el.getAttribute && el.getAttribute(n)) || '')
    const type = (at('type') || String(el.type || '')).toLowerCase()
    if (type === 'password') return true
    if (/^(submit|button|reset|image|checkbox|radio|range|color|file|email)$/.test(type)) return false
    // A hidden switch such as show_password=true is no password; a hidden copy of one still is.
    if (type === 'hidden' && /^(true|false|yes|no|on|off|null|none|\d{0,3})$/i.test(String(el.value || ''))) return false
    if (!rules) return false
    if (at('autocomplete').toLowerCase().split(/\s+/).some((t) => rules.autocomplete.includes(t))) return true
    const label = Array.prototype.map.call(el.labels || [], (l) => l.textContent || '')
    for (const id of at('aria-labelledby').split(/\s+/).filter(Boolean)) {
      const n = document.getElementById(id)
      if (n) label.push(n.textContent || '')
    }
    label.push(at('aria-label'), at('placeholder'), at('title'))
    return [at('name'), at('id'), label.join(' ')].some((text) => {
      const words = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
      if (words.some((w) => rules.words.includes(w) || w.startsWith('password'))) return true
      return rules.phrases.some((p) => new RegExp(p).test(words.join(' ')))
    })
  }

  const SEL = [
    'a[href]',
    'button',
    'input',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[role="searchbox"]',
    '[role="slider"]',
    '[onclick]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[tabindex]',
  ].join(',')

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 140)

  const esc = (s) =>
    window.CSS && typeof CSS.escape === 'function'
      ? CSS.escape(String(s))
      : String(s).replace(/[^\w-]/g, (c) => '\\' + c)

  const countOf = (sel) => {
    try {
      return document.querySelectorAll(sel).length
    } catch (_e) {
      return 0
    }
  }

  const visible = (el) => {
    // checkVisibility lands the content-visibility and opacity cases that a
    // hand-rolled check misses. Chrome 105+, and the manifest floor is 116.
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    }
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const cs = window.getComputedStyle(el)
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false
    if (cs.display === 'none') return false
    if (parseFloat(cs.opacity || '1') < 0.05) return false
    if (el.getAttribute('aria-hidden') === 'true') return false
    if (el.closest('[inert]')) return false
    return true
  }

  const roleOf = (el) => {
    const explicit = el.getAttribute('role')
    if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0]
    const tag = el.tagName.toLowerCase()
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase()
      if (t === 'checkbox') return 'checkbox'
      if (t === 'radio') return 'radio'
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button'
      if (t === 'range') return 'slider'
      if (t === 'search') return 'searchbox'
      if (t === 'file') return 'fileinput'
      return 'textbox'
    }
    if (el.isContentEditable) return 'textbox'
    return 'generic'
  }

  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label')
    if (aria && aria.trim()) return clean(aria)

    const by = el.getAttribute('aria-labelledby')
    if (by) {
      const joined = by
        .split(/\s+/)
        .map((id) => {
          const n = document.getElementById(id)
          return n ? n.innerText || n.textContent || '' : ''
        })
        .join(' ')
      if (clean(joined)) return clean(joined)
    }

    if (el.labels && el.labels.length) {
      const t = Array.prototype.map.call(el.labels, (l) => l.innerText || l.textContent || '').join(' ')
      if (clean(t)) return clean(t)
    }

    const tag = el.tagName.toLowerCase()
    if (tag === 'input') {
      const t = (el.getAttribute('type') || '').toLowerCase()
      if ((t === 'submit' || t === 'button' || t === 'reset') && el.value) return clean(el.value)
    }

    const inner = isSecret(el) ? '' : clean(el.innerText || el.textContent || '') // a textarea's text is what it holds
    if (inner) return inner

    for (const attr of ['placeholder', 'title', 'alt', 'name', 'value']) {
      if (attr === 'value' && isSecret(el)) continue // the attribute holds what the box holds
      const v = el.getAttribute(attr)
      if (v && v.trim()) return clean(v)
    }
    return ''
  }

  const selectorFor = (el) => {
    if (el.id) {
      const s = '#' + esc(el.id)
      if (countOf(s) === 1) return { selector: s, unique: true }
    }
    for (const attr of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label']) {
      const v = el.getAttribute && el.getAttribute(attr)
      if (v && v.length < 120) {
        const s = el.tagName.toLowerCase() + '[' + attr + '="' + v.replace(/["\\]/g, '\\$&') + '"]'
        if (countOf(s) === 1) return { selector: s, unique: true }
      }
    }
    // Structural fallback, bounded in depth so a deep SPA tree does not produce
    // a 40-segment selector that is slower to match than it is to read.
    const parts = []
    let node = el
    let depth = 0
    while (node && node.nodeType === 1 && depth < 6) {
      if (node.id) {
        const anchored = '#' + esc(node.id)
        if (countOf(anchored) === 1) {
          parts.unshift(anchored)
          break
        }
      }
      let part = node.tagName.toLowerCase()
      const parent = node.parentElement
      if (parent) {
        const sibs = Array.prototype.filter.call(parent.children, (c) => c.tagName === node.tagName)
        if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)
      node = node.parentElement
      depth += 1
    }
    const selector = parts.join(' > ')
    return { selector, unique: countOf(selector) === 1 }
  }

  let all
  try {
    all = Array.prototype.slice.call(document.querySelectorAll(SEL))
  } catch (_e) {
    all = []
  }

  const elements = []
  let skipped = 0
  for (const el of all) {
    if (elements.length >= limit) {
      skipped += 1
      continue
    }
    const tag = el.tagName.toLowerCase()
    const type = (el.getAttribute('type') || '').toLowerCase()
    if (tag === 'input' && type === 'hidden') continue
    // tabindex="-1" alone means "focusable by script", not "interactive".
    if (el.getAttribute('tabindex') === '-1' && !el.matches('a[href],button,input,select,textarea,summary,[role],[onclick]')) {
      continue
    }
    if (!visible(el)) continue

    const sel = selectorFor(el)
    const rect = el.getBoundingClientRect()
    const masked = isSecret(el)

    const item = {
      tag,
      role: roleOf(el),
      name: nameOf(el),
      selector: sel.selector,
      unique: sel.unique,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
    }
    if (type) item.type = type
    // A password field's contents are never returned. The value of knowing them
    // is zero and the cost of putting them on a wire is not.
    if (masked) item.masked = true
    else if (typeof el.value === 'string' && el.value) item.value = clean(el.value)
    if (el.disabled === true) item.disabled = true
    if (typeof el.checked === 'boolean' && (type === 'checkbox' || type === 'radio')) item.checked = el.checked
    const expanded = el.getAttribute('aria-expanded')
    if (expanded) item.expanded = expanded === 'true'
    if (tag === 'a' && el.getAttribute('href')) item.href = String(el.href).slice(0, 200)
    if (el.isContentEditable) item.editable = true

    elements.push(item)
  }

  return {
    ok: true,
    format: 'snapshot',
    url: location.href,
    title: document.title,
    elements,
    skipped,
    truncated: skipped > 0,
    scrollY: Math.round(window.scrollY),
    scrollHeight: (document.scrollingElement || document.documentElement).scrollHeight,
  }
}

/* -------------------------------------------------------------------------- */
/* Interaction                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Tier 1 click: a full synthetic pointer and mouse sequence.
 *
 * Dispatching the whole sequence (not just `click`) is what makes this work on
 * component libraries that open menus on pointerdown and commit on mouseup.
 * `composed: true` lets the events cross shadow-DOM boundaries, which is how a
 * click on a custom element reaches the listener bound on its host.
 *
 * These are untrusted events, so `isTrusted` is false and a page that checks it
 * will refuse. That is what `trusted: true` and the CDP path exist for.
 */
export function pageClick(payload) {
  const { selector, scrollIntoView = true } = payload || {}
  let el = null
  try {
    el = document.querySelector(selector)
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return { ok: false, reason: 'not_found', selector }

  if (scrollIntoView) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } catch (_e) {
      /* older engines reject the options object; the click still works */
    }
  }

  const r = el.getBoundingClientRect()
  if (r.width <= 0 && r.height <= 0) return { ok: false, reason: 'not_visible', selector }

  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  const mouse = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    detail: 1,
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: y,
    screenX: x + (window.screenX || 0),
    screenY: y + (window.screenY || 0),
  }
  const pointer = Object.assign({}, mouse, {
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    width: 1,
    height: 1,
    pressure: 0.5,
  })

  try {
    el.focus({ preventScroll: true })
  } catch (_e) {
    /* not focusable; the click sequence still applies */
  }

  const fired = []
  const send = (Ctor, name, init) => {
    try {
      el.dispatchEvent(new Ctor(name, init))
      fired.push(name)
    } catch (_e) {
      /* one refused event must not abort the sequence */
    }
  }

  send(PointerEvent, 'pointerover', pointer)
  send(MouseEvent, 'mouseover', mouse)
  send(PointerEvent, 'pointermove', Object.assign({}, pointer, { buttons: 0, pressure: 0 }))
  send(MouseEvent, 'mousemove', Object.assign({}, mouse, { buttons: 0 }))
  send(PointerEvent, 'pointerdown', pointer)
  send(MouseEvent, 'mousedown', mouse)
  send(PointerEvent, 'pointerup', Object.assign({}, pointer, { buttons: 0, pressure: 0 }))
  send(MouseEvent, 'mouseup', Object.assign({}, mouse, { buttons: 0 }))
  send(MouseEvent, 'click', Object.assign({}, mouse, { buttons: 0 }))

  return {
    ok: true,
    selector,
    fired,
    tag: el.tagName.toLowerCase(),
    text: /^textarea$/i.test(el.tagName) ? '' : String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    href: el.tagName.toLowerCase() === 'a' ? String(el.href || '').slice(0, 200) : undefined,
  }
}

/**
 * Tier 1 fill.
 *
 * THE WHOLE POINT of this function is the native value setter. React installs
 * its own `value` setter on the element instance and caches the last value in
 * `_valueTracker`. A plain `el.value = v` goes through that instance setter,
 * updates the cache, and React then compares old to new, sees no change, and
 * ignores the event - which is the documented failure where the console updates
 * visually but Save stays disabled. Calling the setter off the PROTOTYPE writes
 * the DOM value without touching the tracker, so the bubbling `input` event
 * that follows reads as a genuine user edit.
 */
export function pageFill(payload) {
  const { selector, value, blurAfter = false } = payload || {}
  let el = null
  try {
    el = document.querySelector(selector)
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return { ok: false, reason: 'not_found', selector }
  if (el.disabled === true) return { ok: false, reason: 'disabled', selector }
  if (el.readOnly === true) return { ok: false, reason: 'readonly', selector }

  try {
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
  } catch (_e) {
    /* ignore */
  }
  try {
    el.focus({ preventScroll: true })
  } catch (_e) {
    /* ignore */
  }

  const setNative = (proto, prop, v) => {
    const d = Object.getOwnPropertyDescriptor(proto, prop)
    if (d && typeof d.set === 'function') d.set.call(el, v)
    else el[prop] = v
  }

  const fire = (name) => {
    try {
      el.dispatchEvent(new Event(name, { bubbles: true, composed: true }))
    } catch (_e) {
      /* ignore */
    }
  }

  const finish = (extra) => {
    fire('input')
    fire('change')
    if (blurAfter) {
      try {
        el.blur()
      } catch (_e) {
        /* ignore */
      }
    }
    return Object.assign({ ok: true, selector, tag: el.tagName.toLowerCase() }, extra)
  }

  const tag = el.tagName.toLowerCase()
  const type = (el.getAttribute('type') || '').toLowerCase()

  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    const want = value === true || value === 1 || value === 'true' || value === 'on' || value === '1'
    setNative(HTMLInputElement.prototype, 'checked', want)
    return finish({ checked: el.checked, type })
  }

  if (tag === 'select') {
    const wanted = String(value)
    setNative(HTMLSelectElement.prototype, 'value', wanted)
    if (el.value !== wanted) {
      // Fall back to matching the visible option label, which is what a human
      // reads and therefore what the model most often passes.
      const opts = Array.prototype.slice.call(el.options || [])
      const hit = opts.find((o) => String(o.text || '').trim() === wanted.trim())
      if (hit) el.selectedIndex = hit.index
    }
    const selected = el.options && el.options[el.selectedIndex]
    return finish({ value: el.value, selectedText: selected ? String(selected.text).trim() : null })
  }

  if (tag === 'textarea') {
    setNative(HTMLTextAreaElement.prototype, 'value', String(value))
    return finish({ value: el.value.slice(0, 200) })
  }

  if (tag === 'input') {
    if (type === 'file') return { ok: false, reason: 'file_input_unsupported', selector }
    setNative(HTMLInputElement.prototype, 'value', String(value))
    return finish({ value: type === 'password' ? null : el.value.slice(0, 200), masked: type === 'password', type })
  }

  if (el.isContentEditable) {
    el.textContent = String(value)
    return finish({ value: String(el.textContent).slice(0, 200), editable: true })
  }

  return { ok: false, reason: 'not_fillable', selector, tag }
}

/**
 * Tier 1 key events.
 *
 * HONEST LIMITATION, and the reason mode 'type' exists: these are untrusted
 * events, so they run listeners but perform no default action. An SPA keyboard
 * shortcut fires; a character does not appear in an input, and Enter does not
 * submit a form. For real typing use fill with mode 'type', which goes through
 * CDP.
 */
export function pagePressKeys(payload) {
  const { selector = null, keys = [] } = payload || {}

  const NAMED = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    space: { key: ' ', code: 'Space', keyCode: 32 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    home: { key: 'Home', code: 'Home', keyCode: 36 },
    end: { key: 'End', code: 'End', keyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  }

  let target = null
  try {
    target = selector ? document.querySelector(selector) : document.activeElement || document.body
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!target) return { ok: false, reason: 'not_found', selector }
  if (selector) {
    try {
      target.focus({ preventScroll: true })
    } catch (_e) {
      /* ignore */
    }
  }

  const parse = (spec) => {
    const parts = String(spec)
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean)
    const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }
    let base = ''
    for (const p of parts) {
      const l = p.toLowerCase()
      if (l === 'ctrl' || l === 'control') mods.ctrlKey = true
      else if (l === 'shift') mods.shiftKey = true
      else if (l === 'alt' || l === 'option') mods.altKey = true
      else if (l === 'meta' || l === 'cmd' || l === 'command' || l === 'win') mods.metaKey = true
      else base = p
    }
    const named = NAMED[base.toLowerCase()]
    if (named) return Object.assign({}, named, mods, { printable: named.key.length === 1 })
    const ch = base
    const code =
      ch.length === 1 && /[a-z]/i.test(ch)
        ? 'Key' + ch.toUpperCase()
        : ch.length === 1 && /[0-9]/.test(ch)
          ? 'Digit' + ch
          : ch
    return Object.assign(
      { key: ch, code, keyCode: ch.length === 1 ? ch.toUpperCase().charCodeAt(0) : 0 },
      mods,
      { printable: ch.length === 1 }
    )
  }

  const list = Array.isArray(keys) ? keys : String(keys).trim().split(/\s+/).filter(Boolean)
  const dispatched = []

  for (const spec of list) {
    const k = parse(spec)
    const init = {
      key: k.key,
      code: k.code,
      keyCode: k.keyCode,
      which: k.keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: k.ctrlKey,
      shiftKey: k.shiftKey,
      altKey: k.altKey,
      metaKey: k.metaKey,
    }
    try {
      target.dispatchEvent(new KeyboardEvent('keydown', init))
      if (k.printable && !k.ctrlKey && !k.metaKey) {
        target.dispatchEvent(new KeyboardEvent('keypress', init))
      }
      target.dispatchEvent(new KeyboardEvent('keyup', init))
      dispatched.push(spec)
    } catch (_e) {
      /* keep going; a refused key must not abort the sequence */
    }
  }

  return {
    ok: true,
    dispatched,
    target: target.tagName ? target.tagName.toLowerCase() : 'document',
    note: 'Tier 1 key events run listeners but perform no default action. Use fill mode "type" to insert characters.',
  }
}

/**
 * Scroll, then settle, then report whether the document grew.
 *
 * The height comparison is the whole value here: on an infinite-scroll surface
 * it is the difference between "there is more" and "you have reached the end",
 * and without it every such page has to be driven through arbitrary JS.
 */
export async function pageScroll(payload) {
  const { selector = null, direction = 'down', amount = null, settleMs = 350 } = payload || {}
  const se = document.scrollingElement || document.documentElement
  const before = { x: window.scrollX, y: window.scrollY, h: se ? se.scrollHeight : 0 }

  if (selector) {
    let el = null
    try {
      el = document.querySelector(selector)
    } catch (_e) {
      return { ok: false, reason: 'bad_selector', selector }
    }
    if (!el) return { ok: false, reason: 'not_found', selector }
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } catch (_e) {
      el.scrollIntoView()
    }
  } else {
    const step = typeof amount === 'number' && amount > 0 ? amount : Math.round(window.innerHeight * 0.9)
    const d = String(direction).toLowerCase()
    if (d === 'up') window.scrollBy({ top: -step, behavior: 'instant' })
    else if (d === 'left') window.scrollBy({ left: -step, behavior: 'instant' })
    else if (d === 'right') window.scrollBy({ left: step, behavior: 'instant' })
    else if (d === 'top') window.scrollTo({ top: 0, behavior: 'instant' })
    else if (d === 'bottom') window.scrollTo({ top: se ? se.scrollHeight : 0, behavior: 'instant' })
    else window.scrollBy({ top: step, behavior: 'instant' })
  }

  const wait = Math.max(0, Math.min(2000, Number(settleMs) || 0))
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))

  const after = { x: window.scrollX, y: window.scrollY, h: se ? se.scrollHeight : 0 }
  return {
    ok: true,
    x: Math.round(after.x),
    y: Math.round(after.y),
    scrollHeight: after.h,
    heightBefore: before.h,
    innerHeight: window.innerHeight,
    moved: Math.round(after.y) !== Math.round(before.y) || Math.round(after.x) !== Math.round(before.x),
    loadedMore: after.h > before.h,
    atBottom: Math.ceil(after.y + window.innerHeight) >= after.h - 2,
    atTop: Math.round(after.y) <= 0,
  }
}

/**
 * One cheap poll for waitFor.
 *
 * The polling loop lives in the service worker rather than in an injected
 * promise on purpose: a long-lived injected promise is destroyed by a
 * navigation, which is exactly the event most waits are waiting for. Re-running
 * this tiny check every few hundred milliseconds survives that.
 */
export function pageWaitCheck(payload) {
  const { selector = null, text = null, visible = true } = payload || {}

  const isVisible = (el) => {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const cs = window.getComputedStyle(el)
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') >= 0.05
  }

  if (selector) {
    let nodes = []
    try {
      nodes = Array.prototype.slice.call(document.querySelectorAll(selector))
    } catch (_e) {
      return { found: false, reason: 'bad_selector' }
    }
    for (const el of nodes) {
      if (!visible || isVisible(el)) {
        return {
          found: true,
          matches: nodes.length,
          tag: el.tagName.toLowerCase(),
          text: /^textarea$/i.test(el.tagName) ? '' : String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          readyState: document.readyState,
        }
      }
    }
    return { found: false, matches: nodes.length, readyState: document.readyState }
  }

  if (text) {
    const hay = document.body ? document.body.innerText || '' : ''
    const needle = String(text)
    const i = hay.toLowerCase().indexOf(needle.toLowerCase())
    if (i >= 0) {
      return {
        found: true,
        index: i,
        excerpt: hay.slice(Math.max(0, i - 60), i + needle.length + 60).replace(/\s+/g, ' ').trim(),
        readyState: document.readyState,
      }
    }
    return { found: false, readyState: document.readyState }
  }

  return { found: false, reason: 'no_matcher' }
}

/* -------------------------------------------------------------------------- */
/* Support for the CDP (tier 2) paths                                          */
/* -------------------------------------------------------------------------- */

/**
 * Viewport geometry for an element, in CSS pixels.
 * CDP Input.dispatchMouseEvent takes CSS pixels relative to the viewport, which
 * is exactly what getBoundingClientRect returns, so no scaling is needed.
 */
export function pageRect(payload) {
  const { selector, scrollIntoView = true } = payload || {}
  let el = null
  try {
    el = document.querySelector(selector)
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return { ok: false, reason: 'not_found', selector }
  if (scrollIntoView) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } catch (_e) {
      el.scrollIntoView()
    }
  }
  const r = el.getBoundingClientRect()
  if (r.width <= 0 && r.height <= 0) return { ok: false, reason: 'not_visible', selector }
  return {
    ok: true,
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
    cx: r.left + r.width / 2,
    cy: r.top + r.height / 2,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
    tag: el.tagName.toLowerCase(),
  }
}

/**
 * What the page says about one field, for the password guard: its tag, type,
 * autocomplete, name, id and the words labeling it. Never its value.
 *
 * With no selector it reads the FOCUSED element, which is where a trusted key
 * lands: into shadow roots (closed ones too, through chrome.dom in the
 * extension's world) and same-origin frames. Focus inside another site's frame
 * cannot be seen from here: it is reported as `opaque` and `frame`, and the
 * extension then asks that frame itself (ops.js). An <embed> other than a PDF
 * viewer is opaque too, and so is a nesting deeper than the walk goes. The
 * contract treats a field it cannot see as one that may take a password. The
 * document's address and whether it holds focus go back with the answer, so
 * the site is judged as the document actually probed.
 *
 * `shallow` stops at the top document's focused element: where an untrusted
 * key event is sent, which can never reach inside it.
 */
export function pageFieldKind(payload) {
  const { selector = null, shallow = false } = payload || {}
  const MAX_DEPTH = 32
  const shadowOf = (node) => {
    try {
      const api = globalThis.chrome && globalThis.chrome.dom
      if (api && typeof api.openOrClosedShadowRoot === 'function') return api.openOrClosedShadowRoot(node) || null
    } catch (_e) {
      /* not an element chrome.dom can read; the open root is all there is */
    }
    return node.shadowRoot || null
  }
  let url = ''
  try {
    url = String(location.href)
  } catch (_e) {
    url = ''
  }
  let focused = false
  try {
    focused = typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : false
  } catch (_e) {
    focused = false
  }
  let el = null
  let opaque = false
  let frame = false
  try {
    if (selector) {
      el = document.querySelector(selector)
    } else {
      el = document.activeElement || null
      let depth = 0
      for (; el && !shallow && depth < MAX_DEPTH; depth++) {
        const root = shadowOf(el)
        if (root && root.activeElement) {
          el = root.activeElement
          continue
        }
        const tag = String(el.tagName || '').toUpperCase()
        if (tag === 'EMBED') {
          const kind = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase()
          if (kind !== 'application/pdf') opaque = true // a PDF viewer holds no field to type into
          break
        }
        if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT') {
          let inner = null
          try {
            inner = el.contentDocument
          } catch (_e) {
            inner = null
          }
          if (!inner) {
            opaque = true
            frame = true
            break
          }
          el = inner.activeElement || null
          continue
        }
        break
      }
      // Still descending when the walk ran out: what has focus was never reached.
      if (el && depth >= MAX_DEPTH) opaque = true
    }
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return selector ? { ok: false, reason: 'not_found', selector } : { ok: true, url, focused, field: null }

  const attr = (name) => {
    try {
      const v = el.getAttribute(name)
      return typeof v === 'string' ? v : ''
    } catch (_e) {
      return ''
    }
  }
  const words = []
  try {
    for (const label of el.labels || []) words.push(label.textContent || '')
  } catch (_e) {
    /* an element with no labels collection */
  }
  words.push(attr('aria-label'), attr('placeholder'), attr('title'))
  for (const id of attr('aria-labelledby').split(/\s+/).filter(Boolean)) {
    try {
      const node = document.getElementById(id)
      if (node) words.push(node.textContent || '')
    } catch (_e) {
      /* a missing label is no label */
    }
  }
  return {
    ok: true,
    url,
    focused,
    field: {
      tag: String(el.tagName || '').toLowerCase(),
      type: String(attr('type') || el.type || '').toLowerCase(),
      autocomplete: attr('autocomplete'),
      name: attr('name'),
      id: attr('id'),
      label: words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300),
      opaque,
      frame,
    },
  }
}

/** Focus and select an element so a CDP keystroke sequence replaces its contents. */
export function pageFocusSelect(payload) {
  const { selector, select = true } = payload || {}
  let el = null
  try {
    el = document.querySelector(selector)
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return { ok: false, reason: 'not_found', selector }
  try {
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
  } catch (_e) {
    /* ignore */
  }
  try {
    el.focus({ preventScroll: true })
  } catch (_e) {
    /* ignore */
  }
  if (select) {
    try {
      if (typeof el.select === 'function') el.select()
      else if (el.isContentEditable) {
        const range = document.createRange()
        range.selectNodeContents(el)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
      }
    } catch (_e) {
      /* selection is best effort; typing still appends */
    }
  }
  return { ok: true, focused: document.activeElement === el, tag: el.tagName.toLowerCase() }
}

/**
 * Formatted content into a rich text editor, and what the editor kept
 * (fill mode "html"). One function, four phases, because the extension runs
 * the steps apart and waits between them on its own clock (a background tab's
 * timers are slowed to one a second, the service worker's are not):
 *
 *   probe  the target and what it is: the field the password guard judges,
 *          whether it is editable, which editor family it looks like
 *   place  focus the editor and put the caret (or the selection to replace)
 *          where the insert goes; the counts before it
 *   write  the insert itself, by `method`: "paste" dispatches a paste event
 *          carrying a DataTransfer with text/html and text/plain, then, if no
 *          editor took it, the beforeinput "insertFromPaste" a real paste
 *          fires next; "insertHTML" runs document.execCommand
 *   count  what the editor holds now
 *
 * The HTML arrives already reduced to the allowlist (sanitizeRichHtml in the
 * contract): this function never sees the caller's markup. The target is the
 * selector's element, or what has focus; `frame` names a same-origin frame of
 * the top document to look in, and focus is followed into same-origin frames.
 * A target that is not itself editable is replaced by the first editable
 * region inside it, so the selector of an editor's wrapper works.
 *
 * Counts: headings by level, lists and items, paragraphs, bold runs (text
 * whose computed weight is 600 or more, outside headings and table heads,
 * counted once per outermost bold element) and visible characters.
 */
export function pageRichText(payload) {
  const { phase = 'probe', selector = null, frame = null, method = 'paste', at = 'selection', html = '', text = '' } = payload || {}
  const MAX_DEPTH = 16
  const ZWSP = String.fromCharCode(0x200b)

  let doc = document
  let holder = null
  if (frame) {
    try {
      holder = document.querySelector(frame)
    } catch (_e) {
      return { ok: false, reason: 'bad_selector', selector: frame }
    }
    if (!holder) return { ok: false, reason: 'not_found', selector: frame }
    let inner = null
    try {
      inner = holder.contentDocument
    } catch (_e) {
      inner = null
    }
    if (!inner) return { ok: false, reason: 'frame_not_readable', selector: frame }
    doc = inner
  }

  let el = null
  if (selector) {
    try {
      el = doc.querySelector(selector)
    } catch (_e) {
      return { ok: false, reason: 'bad_selector', selector }
    }
    if (!el) return { ok: false, reason: 'not_found', selector }
  } else {
    el = doc.activeElement || null
    for (let depth = 0; el && depth < MAX_DEPTH; depth++) {
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement
        continue
      }
      const tag = String(el.tagName || '').toUpperCase()
      if (tag !== 'IFRAME' && tag !== 'FRAME') break
      let inner = null
      try {
        inner = el.contentDocument
      } catch (_e) {
        inner = null
      }
      if (!inner) return { ok: false, reason: 'focus_in_another_site_frame' }
      doc = inner
      el = inner.activeElement || null
    }
    // Nothing focused reads as the body: never guess an editor for the caller.
    if (!el || ((el === doc.body || el === doc.documentElement) && !el.isContentEditable)) return { ok: false, reason: 'nothing_focused' }
  }

  // A named wrapper may hold the editable region; a focused element is used as it is.
  if (selector && !el.isContentEditable) {
    let inner = null
    try {
      inner = el.querySelector('[contenteditable]:not([contenteditable="false"])')
    } catch (_e) {
      inner = null
    }
    if (inner && inner.isContentEditable) el = inner
  }
  const win = doc.defaultView || window
  const editable = Boolean(el.isContentEditable)
  let host = el
  while (editable && host.parentElement && host.parentElement.isContentEditable) host = host.parentElement

  // The selection that holds the editor's caret (a shadow root keeps its own).
  const selectionOf = () => {
    try {
      const root = host.getRootNode ? host.getRootNode() : null
      if (root && root !== doc && typeof root.getSelection === 'function') return root.getSelection()
    } catch (_e) {
      /* fall back to the document's selection */
    }
    return win.getSelection()
  }
  // Whether the next write lands in this editor: null when it does, else why
  // not. The selection must sit in the editor, and focus must be in it or on
  // nothing (a background tab may not move focus; a synthetic event and
  // execCommand act on the selection). `strict`, for trusted keys, which go
  // where focus is: focus itself must be in the editor, and a named frame
  // must be the top document's focused element.
  const focusLeft = (strict) => {
    let a = doc.activeElement
    for (let d = 0; a && a.shadowRoot && a.shadowRoot.activeElement && d < MAX_DEPTH; d++) a = a.shadowRoot.activeElement
    // The body is "nothing focused" unless it is the editor itself (designMode, an iframe editor).
    const idle = !a || ((a === doc.body || a === doc.documentElement) && a !== host && !host.contains(a))
    if (strict ? idle || (a !== host && !host.contains(a)) : !idle && a !== host && !host.contains(a)) return 'focus_elsewhere'
    if (strict && holder && document.activeElement !== holder) return 'focus_elsewhere'
    const s = selectionOf()
    if (!s || !s.rangeCount || !s.anchorNode || !s.focusNode || !host.contains(s.anchorNode) || !host.contains(s.focusNode)) {
      return 'selection_elsewhere'
    }
    return null
  }

  const weight = (node) => {
    try {
      const w = String(win.getComputedStyle(node).fontWeight)
      const n = Number(w)
      if (Number.isFinite(n)) return n
      return w === 'bold' || w === 'bolder' ? 700 : 400
    } catch (_e) {
      return 400
    }
  }
  const count = (root) => {
    const c = { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0, headings: 0, ol: 0, ul: 0, li: 0, bold: 0, paragraphs: 0, chars: 0 }
    const blocks = [root, ...root.querySelectorAll('h1,h2,h3,h4,h5,h6,ol,ul,li,p')]
    for (const n of blocks) {
      const t = String(n.tagName || '').toLowerCase()
      if (/^h[1-6]$/.test(t)) {
        c[t] += 1
        c.headings += 1
      } else if (t === 'ol' || t === 'ul' || t === 'li') c[t] += 1
      else if (t === 'p') c.paragraphs += 1
    }
    const runs = new Set()
    const walker = doc.createTreeWalker(root, 4) // NodeFilter.SHOW_TEXT
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const visible = String(node.nodeValue || '').replace(/\s/g, '').split(ZWSP).join('')
      if (!visible) continue
      c.chars += visible.length
      const parent = node.parentElement
      if (!parent || parent.closest('h1,h2,h3,h4,h5,h6,th') || weight(parent) < 600) continue
      let top = parent
      while (top !== root && top.parentElement && root.contains(top.parentElement) && weight(top.parentElement) >= 600) top = top.parentElement
      runs.add(top)
    }
    c.bold = runs.size
    return c
  }

  if (phase === 'probe') {
    const attr = (name) => {
      try {
        const v = el.getAttribute(name)
        return typeof v === 'string' ? v : ''
      } catch (_e) {
        return ''
      }
    }
    const words = []
    try {
      for (const label of el.labels || []) words.push(label.textContent || '')
    } catch (_e) {
      /* an element with no labels collection */
    }
    words.push(attr('aria-label'), attr('placeholder'), attr('title'))
    let url = ''
    try {
      url = String(doc.location.href)
    } catch (_e) {
      url = ''
    }
    const near = (sel) => {
      try {
        return Boolean(host.closest(sel) || host.querySelector(sel))
      } catch (_e) {
        return false
      }
    }
    // Draft.js before Slate: both mark nodes with data keys, Draft.js with data-offset-key.
    const FAMILIES = [
      ['lexical', '[data-lexical-editor]'],
      ['ckeditor5', '.ck-editor__editable'],
      ['quill', '.ql-editor'],
      ['draftjs', '.public-DraftEditor-content'],
      ['slate', '[data-slate-editor], [data-slate-node], [data-key]'],
      ['tiptap', '.tiptap'],
      ['prosemirror', '.ProseMirror'],
    ]
    const found = editable ? FAMILIES.find(([, sel]) => near(sel)) : null
    const family = editable ? (found ? found[0] : 'contenteditable') : null
    return {
      ok: true,
      url,
      editable,
      family,
      field: {
        tag: String(el.tagName || '').toLowerCase(),
        type: String(attr('type') || el.type || '').toLowerCase(),
        autocomplete: attr('autocomplete'),
        name: attr('name'),
        id: attr('id'),
        label: words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300),
        opaque: false,
        frame: false,
      },
    }
  }

  if (!editable) return { ok: false, reason: 'not_editable' }
  if (phase === 'count') return { ok: true, after: count(host) }
  if (phase === 'focus') {
    const left = focusLeft(true)
    return { ok: true, inside: !left, why: left }
  }

  if (phase === 'place') {
    const sel = selectionOf()
    const had = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null
    const inside = Boolean(had && host.contains(had.startContainer) && host.contains(had.endContainer))
    try {
      host.focus({ preventScroll: true })
    } catch (_e) {
      /* focus is best effort; the selection below is what the editor reads */
    }
    let range = null
    if (at === 'selection' && inside) {
      range = had
    } else {
      range = doc.createRange()
      // Text the caret may sit in: visible, inside the editable region (not a
      // contenteditable=false island such as a mention chip). An editor with
      // no such text falls back to any editable text node (an empty editor's
      // zero-width placeholder is where it expects the caret).
      const texts = []
      const quiet = []
      const walker = doc.createTreeWalker(el, 4)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement
        if (!node.nodeValue || !parent || !parent.isContentEditable) continue
        if (String(node.nodeValue).split(ZWSP).join('').trim()) texts.push(node)
        else quiet.push(node)
      }
      if (!texts.length) texts.push(...quiet)
      if (at === 'replace') {
        if (texts.length) {
          range.setStart(texts[0], 0)
          range.setEnd(texts[texts.length - 1], texts[texts.length - 1].nodeValue.length)
        } else range.selectNodeContents(el)
      } else if (texts.length) {
        const last = texts[texts.length - 1]
        range.setStart(last, last.nodeValue.length)
        range.collapse(true)
      } else {
        range.selectNodeContents(el)
        range.collapse(false)
      }
    }
    try {
      sel.removeAllRanges()
      sel.addRange(range)
    } catch (_e) {
      return { ok: false, reason: 'selection_refused' }
    }
    const before = count(host)
    return { ok: true, inside, before, target: el === host ? before : count(el) }
  }

  if (phase === 'write') {
    // Focus or the selection can move between the caret and the write (a
    // dialog's sign-in field, a click): then nothing is written.
    const left = focusLeft(false)
    if (left) return { ok: false, reason: 'focus_left_editor', why: left }
    const sel = selectionOf()
    const anchor = sel && sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement) : null
    const target = anchor && host.contains(anchor) ? anchor : host
    const out = { ok: true, method }
    if (method === 'paste') {
      const DT = win.DataTransfer || DataTransfer
      const CE = win.ClipboardEvent || ClipboardEvent
      const IE = win.InputEvent || InputEvent
      const data = new DT()
      data.setData('text/html', String(html))
      data.setData('text/plain', String(text))
      const paste = new CE('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true })
      target.dispatchEvent(paste)
      out.pasteTaken = paste.defaultPrevented
      if (!paste.defaultPrevented) {
        const before = new IE('beforeinput', { inputType: 'insertFromPaste', dataTransfer: data, bubbles: true, cancelable: true, composed: true })
        target.dispatchEvent(before)
        out.beforeInputTaken = before.defaultPrevented
      }
    } else if (method === 'insertHTML') {
      let done = false
      try {
        done = Boolean(doc.execCommand('insertHTML', false, String(html)))
      } catch (_e) {
        done = false
      }
      out.execCommand = done
    } else {
      return { ok: false, reason: 'unknown_method' }
    }
    out.after = count(host)
    return out
  }

  return { ok: false, reason: 'unknown_phase' }
}

/**
 * Put files into a page's file input: the guarded upload's last step.
 *
 * The bytes arrive as base64 under bare names, read by the broker from the one
 * upload folder; this function never sees a path. A File set through a
 * DataTransfer is what a page gets from a person's pick, and the input and
 * change events tell its scripts so (the same two events, with the same flags,
 * that a person's pick fires).
 *
 * The target is a file input, a label whose control is one, or an element
 * holding exactly one. Anything else is refused rather than guessed at, and so
 * is a disabled input, a folder picker, and several files for an input that
 * takes one.
 */
export function pageSetFiles(payload) {
  const { selector, files } = payload || {}
  let el = null
  try {
    el = document.querySelector(selector)
  } catch (_e) {
    return { ok: false, reason: 'bad_selector', selector }
  }
  if (!el) return { ok: false, reason: 'not_found', selector }

  const isFileInput = (node) =>
    !!node && node.tagName === 'INPUT' && String(node.type || '').toLowerCase() === 'file'
  let input = el
  if (!isFileInput(input) && el.tagName === 'LABEL' && isFileInput(el.control)) input = el.control
  if (!isFileInput(input)) {
    const inside = el.querySelectorAll('input[type="file" i]')
    if (inside.length !== 1) {
      return { ok: false, reason: inside.length > 1 ? 'several_file_inputs' : 'not_a_file_input', selector }
    }
    input = inside[0]
  }
  if (input.disabled === true) return { ok: false, reason: 'disabled', selector }
  if (input.webkitdirectory === true) return { ok: false, reason: 'folder_picker', selector }

  const list = Array.isArray(files) ? files : []
  if (list.length === 0) return { ok: false, reason: 'no_files', selector }
  if (list.length > 1 && !input.multiple) return { ok: false, reason: 'takes_one_file', selector }

  const transfer = new DataTransfer()
  for (const f of list) {
    const binary = atob(String(f.data || ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const lastModified = Number.isFinite(f.lastModified) ? f.lastModified : Date.now()
    transfer.items.add(new File([bytes], String(f.name), { type: String(f.type || ''), lastModified }))
  }

  try {
    input.scrollIntoView({ block: 'center', behavior: 'instant' })
  } catch (_e) {
    /* ignore */
  }
  input.files = transfer.files
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))

  const set = Array.from(input.files || [])
  if (set.length !== list.length) return { ok: false, reason: 'not_set', selector }
  return {
    ok: true,
    selector,
    url: location.href,
    tag: 'input',
    count: set.length,
    files: set.map((f) => ({ name: f.name, bytes: f.size })),
  }
}

/**
 * What the page's password boxes hold right now, for ONE reader: ops.js, which
 * takes these out of an evaluated expression's answer before it leaves the
 * extension. Never returned to a caller. Shadow roots (closed ones too, in the
 * extension's world) and same-origin frames are walked, since a script can
 * reach into them; another site's frame it cannot.
 */
export function pageSecretValues(payload) {
  const { rules = null } = payload || {}
  // A password or one-time-code box, by the guard's own rules (SECRET_FIELD_RULES,
  // passed in): "show password" turns the type into text, so the type alone is not enough.
  const isSecret = (el) => {
    const tag = String(el.tagName || '').toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return false
    const at = (n) => String((el.getAttribute && el.getAttribute(n)) || '')
    const type = (at('type') || String(el.type || '')).toLowerCase()
    if (type === 'password') return true
    if (/^(submit|button|reset|image|checkbox|radio|range|color|file|email)$/.test(type)) return false
    // A hidden switch such as show_password=true is no password; a hidden copy of one still is.
    if (type === 'hidden' && /^(true|false|yes|no|on|off|null|none|\d{0,3})$/i.test(String(el.value || ''))) return false
    if (!rules) return false
    if (at('autocomplete').toLowerCase().split(/\s+/).some((t) => rules.autocomplete.includes(t))) return true
    const label = Array.prototype.map.call(el.labels || [], (l) => l.textContent || '')
    for (const id of at('aria-labelledby').split(/\s+/).filter(Boolean)) {
      const n = document.getElementById(id)
      if (n) label.push(n.textContent || '')
    }
    label.push(at('aria-label'), at('placeholder'), at('title'))
    return [at('name'), at('id'), label.join(' ')].some((text) => {
      const words = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
      if (words.some((w) => rules.words.includes(w) || w.startsWith('password'))) return true
      return rules.phrases.some((p) => new RegExp(p).test(words.join(' ')))
    })
  }

  const shadowOf = (node) => {
    try {
      const api = globalThis.chrome && globalThis.chrome.dom
      if (api && typeof api.openOrClosedShadowRoot === 'function') return api.openOrClosedShadowRoot(node) || null
    } catch (_e) {
      /* not an element chrome.dom can read; the open root is all there is */
    }
    return node.shadowRoot || null
  }
  const values = new Set()
  const walk = (root, depth) => {
    if (!root || depth > 32) return
    for (const el of root.querySelectorAll('*')) {
      if (isSecret(el)) {
        for (const v of [el.value, el.getAttribute('value')]) if (typeof v === 'string' && v) values.add(v)
      }
      walk(shadowOf(el), depth + 1)
      if (/^(iframe|frame|object)$/i.test(String(el.tagName || ''))) {
        let inner = null
        try {
          inner = el.contentDocument
        } catch (_e) {
          inner = null
        }
        walk(inner, depth + 1)
      }
    }
  }
  walk(document, 0)
  return { ok: true, values: Array.from(values) }
}

/**
 * Evaluate an expression in the page and return a JSON-safe description.
 *
 * This is the MAIN-world path of evalJs. The injected function itself is
 * compiled by the extension and is not subject to the page CSP, but the string
 * it evaluates IS: `new Function(src)` runs in the page realm, so a page
 * serving `script-src` without `unsafe-eval` throws an EvalError here. That is
 * detected and reported as reason 'csp' so ops.js can fall back to CDP
 * Runtime.evaluate, which the page CSP does not govern.
 */
export async function pageEval(payload) {
  const { source } = payload || {}

  const describe = (v, depth) => {
    if (v === null || v === undefined) return null
    const t = typeof v
    if (t === 'string') return v.length > 20000 ? v.slice(0, 20000) + '...[truncated]' : v
    if (t === 'number' || t === 'boolean') return v
    if (t === 'bigint') return String(v)
    if (t === 'function') return '[Function ' + (v.name || 'anonymous') + ']'
    if (t === 'symbol') return String(v)
    if (v instanceof Error) return { __error: v.name, message: v.message }
    if (typeof Node !== 'undefined' && v instanceof Node) {
      return {
        __node: v.nodeName,
        id: v.id || null,
        className: typeof v.className === 'string' ? v.className : null,
        text: String(v.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      }
    }
    if (depth >= 4) return '[depth limit]'
    if (Array.isArray(v)) return v.slice(0, 200).map((x) => describe(x, depth + 1))
    if (typeof NodeList !== 'undefined' && v instanceof NodeList) {
      return Array.prototype.slice.call(v, 0, 200).map((x) => describe(x, depth + 1))
    }
    if (v instanceof Map) return { __map: Array.from(v.entries()).slice(0, 100).map(([k, val]) => [describe(k, depth + 1), describe(val, depth + 1)]) }
    if (v instanceof Set) return { __set: Array.from(v.values()).slice(0, 100).map((x) => describe(x, depth + 1)) }
    const out = {}
    let n = 0
    for (const k of Object.keys(v)) {
      if (n >= 100) {
        out['...'] = 'truncated'
        break
      }
      n += 1
      try {
        out[k] = describe(v[k], depth + 1)
      } catch (_e) {
        out[k] = '[unreadable]'
      }
    }
    return out
  }

  try {
    let fn
    try {
      // Expression form first, so `document.title` returns rather than being a
      // statement that evaluates to undefined.
      fn = new Function('return (' + source + ');')
    } catch (_e) {
      fn = new Function(source)
    }
    const raw = await fn()
    return { ok: true, value: describe(raw, 0), type: raw === null ? 'null' : typeof raw }
  } catch (err) {
    const message = String((err && err.message) || err)
    const csp = /unsafe-eval|content security policy|EvalError/i.test(message) || (err && err.name === 'EvalError')
    return { ok: false, reason: csp ? 'csp' : 'threw', error: message }
  }
}
