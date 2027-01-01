/**
 * What is in a password box is never returned, by any read.
 *
 * A saved password filled into a sign-in page came back to an agent from a
 * page read. The snapshot already left out the live value of a
 * `type="password"` input; these are the ways round that it did not cover:
 *
 *   - the box's `value` ATTRIBUTE, used as its name when it has no label
 *   - the page's HTML, which prints that attribute (React keeps it in step
 *     with what is typed or filled)
 *   - a box a "show password" button turned into a text box
 *   - an evaluated expression, whatever shape it hands the value back in
 *
 * The page functions run here as they are, against a small fake page, and the
 * assertions read the whole answer an agent would get.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import * as shared from '../shared/protocol.mjs'
import * as mirror from '../extension/lib/protocol.js'
import { secretHider, UNREAD } from '../extension/lib/secret-text.js'

const PAGE = 'https://site.example/login'
const SECRET = 'hunter2&"Zebra"'
const EMAIL = 'someone@site.example'

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')

class FakeElement {
  constructor(tag, attrs = {}, { value, text = '', labels = [], shadow = null, frame = null } = {}) {
    this.nodeType = 1
    this.tagName = tag.toUpperCase()
    this.attrs = { ...attrs }
    this.live = value
    this.text = text
    this.labels = labels.map((t) => ({ innerText: t, textContent: t }))
    this.shadowRoot = shadow
    this.contentDocument = frame
    this.parentElement = null
    this.children = []
    this.isContentEditable = false
    this.disabled = false
    this.readOnly = false
  }
  get id() {
    return this.attrs.id || ''
  }
  get type() {
    return this.attrs.type || (this.tagName === 'INPUT' ? 'text' : '')
  }
  get value() {
    return this.tagName === 'INPUT' || this.tagName === 'TEXTAREA' ? (this.live ?? this.attrs.value ?? '') : undefined
  }
  set value(v) {
    this.live = String(v)
  }
  get innerText() {
    return this.text
  }
  get textContent() {
    return this.text
  }
  get outerHTML() {
    const tag = this.tagName.toLowerCase()
    const attrs = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
    return tag === 'input' ? `<input${attrs}>` : `<${tag}${attrs}>${this.text}</${tag}>`
  }
  getAttribute(name) {
    return name in this.attrs ? this.attrs[name] : null
  }
  hasAttribute(name) {
    return name in this.attrs
  }
  getBoundingClientRect() {
    return { left: 10, top: 10, width: 200, height: 30, right: 210, bottom: 40 }
  }
  checkVisibility() {
    return true
  }
  closest() {
    return null
  }
  matches() {
    return true
  }
  scrollIntoView() {}
  focus() {}
  dispatchEvent() {}
}

function fakeDocument(elements, { extra = '' } = {}) {
  const pick = (selector) => {
    if (selector.startsWith('#')) return elements.filter((el) => el.id === selector.slice(1))
    if (selector === '*') return elements
    if (selector === 'input,textarea') return elements.filter((el) => ['INPUT', 'TEXTAREA'].includes(el.tagName))
    if (selector.includes('a[href]')) return elements
    return elements.slice(0, 1)
  }
  return {
    title: 'Sign in',
    readyState: 'complete',
    activeElement: null,
    hasFocus: () => true,
    body: { innerText: 'Sign in to continue', textContent: 'Sign in to continue' },
    documentElement: {
      scrollHeight: 900,
      get outerHTML() {
        return `<html><body>${elements.map((el) => el.outerHTML).join('')}${extra}</body></html>`
      },
    },
    getElementById: (id) => elements.find((el) => el.id === id) || null,
    querySelector: (s) => pick(s)[0] || null,
    querySelectorAll: (s) => pick(s),
  }
}

/** A sign-in page: an email box, and the password box each test asks for. */
const email = () => new FakeElement('input', { type: 'email', id: 'email', name: 'email', value: EMAIL }, { labels: ['Email'] })

async function withPage(elements, fn, { csp = false, extra = '' } = {}) {
  const page = {
    document: fakeDocument(elements, { extra }),
    location: { href: PAGE },
    window: { scrollX: 0, scrollY: 0, innerHeight: 800, innerWidth: 1200, getComputedStyle: () => ({ opacity: '1' }) },
  }
  const chrome = {
    runtime: { lastError: null },
    tabs: { get: async (id) => ({ id, windowId: 1, url: PAGE, status: 'complete' }), query: async () => [] },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    scripting: {
      async executeScript({ func, args }) {
        // A page whose CSP refuses eval: the wrapper runs, the string does not.
        if (csp && func.name === 'pageEval') return [{ frameId: 0, result: { ok: false, reason: 'csp', error: 'unsafe-eval' } }]
        return [{ frameId: 0, result: await func(...(args || [])) }]
      },
    },
    debugger: {
      attach: (_t, _v, cb) => cb(),
      detach: (_t, cb) => cb(),
      sendCommand(_t, method, params, cb) {
        if (method !== 'Runtime.evaluate') return cb({})
        const value = new Function(`return (${params.expression});`)()
        return cb({ result: { type: typeof value, value } })
      },
    },
  }
  const before = { chrome: globalThis.chrome, document: globalThis.document, location: globalThis.location, window: globalThis.window }
  Object.assign(globalThis, page, { chrome })
  try {
    const ops = await import(`../extension/lib/ops.js?passwordbox=${Math.random()}`)
    return await fn(ops)
  } finally {
    Object.assign(globalThis, before)
  }
}

/** No spelling of the secret anywhere in an answer. */
function assertHidden(answer, secret = SECRET) {
  const said = typeof answer === 'string' ? answer : JSON.stringify(answer)
  for (const form of [secret, escapeAttr(secret), JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
    assert.ok(!said.includes(form), `the answer holds what is in the password box: ${said.slice(0, 400)}`)
  }
  assert.ok(!said.includes('hunter2'), `a part of it is there: ${said.slice(0, 400)}`)
}

const FILLED = () => new FakeElement('input', { type: 'password', value: SECRET }, { value: SECRET })
const SHOWN = () =>
  new FakeElement('input', { type: 'text', id: 'pw', autocomplete: 'current-password', value: SECRET }, { value: SECRET })
const SHOWN_BY_NAME = () => new FakeElement('input', { type: 'text', id: 'x1', name: 'userPassword' }, { value: SECRET })

const BOXES = [
  ['a filled box with no label', FILLED],
  ['a box a show button turned into text, by its autocomplete', SHOWN],
  ['a box a show button turned into text, by its name', SHOWN_BY_NAME],
]

for (const [what, box] of BOXES) {
  test(`snapshot: ${what} comes back marked, with nothing it holds`, async () => {
    await withPage([email(), box()], async (ops) => {
      const got = await ops.runOp('readPage', { tab: 1, format: 'snapshot' })
      assert.equal(got.total, 2)
      assertHidden(got)
      assert.equal(got.elements[1].masked, true)
      assert.equal(got.elements[1].value, undefined)
      assert.equal(got.elements[0].value, EMAIL, 'an ordinary box still says what is in it')
    })
  })

  test(`html: ${what} comes back with its value hidden`, async () => {
    await withPage([email(), box()], async (ops) => {
      const got = await ops.runOp('readPage', { tab: 1, format: 'html' })
      assertHidden(got)
      assert.ok(got.content.includes(`value="${EMAIL}"`), 'the rest of the page is as it was')
      assert.equal(got.total, got.content.length, 'the length is of what was returned')
    }, { extra: `<script>window.s={"p":${JSON.stringify(SECRET)}}</script>` })
  })

  test(`eval: ${what} is hidden however the script hands it back`, async () => {
    const box1 = 'document.querySelectorAll("*")[1]'
    for (const expression of [
      `${box1}.value`,
      `${box1}.outerHTML`,
      `({ a: [{ b: "it is " + ${box1}.value }] })`,
      `({ [${box1}.value]: 1 })`,
      `JSON.stringify({ v: ${box1}.value })`,
      `encodeURIComponent(${box1}.value)`,
      `((el) => { const v = el.value; el.value = ""; delete el.attrs.value; return v })(${box1})`,
      `((el) => { el.value = "typed-Zebra-9"; return el.value })(${box1})`,
    ]) {
      for (const csp of [false, true]) {
        await withPage([email(), box()], async (ops) => {
          const got = await ops.runOp('evalJs', { tab: 1, expression })
          assertHidden(got)
          assertHidden(got, 'typed-Zebra-9')
          assert.equal(got.via, csp ? 'cdp' : 'scripting')
        }, { csp })
      }
    }
  })
}

test('eval: a script that throws the value has it hidden in the error', async () => {
  await withPage([email(), FILLED()], async (ops) => {
    const expression = '(() => { throw new Error("bad: " + document.querySelectorAll("*")[1].value) })()'
    await assert.rejects(ops.runOp('evalJs', { tab: 1, expression }), (err) => {
      assertHidden(err.message)
      return /Expression threw: bad: /.test(err.message)
    })
  })
})

test('eval: a box in a shadow root or a same-site frame is read for hiding too', async () => {
  const shadow = new FakeElement('sign-in', {}, { shadow: fakeDocument([FILLED()]) })
  const frame = new FakeElement('iframe', {}, { frame: fakeDocument([FILLED()]) })
  for (const [host, inner] of [[shadow, 'shadowRoot'], [frame, 'contentDocument']]) {
    await withPage([host], async (ops) => {
      assertHidden(await ops.runOp('evalJs', { tab: 1, expression: `document.querySelectorAll("*")[0].${inner}.querySelectorAll("*")[0].value` }))
    })
  }
})

test('eval: a long answer cut short inside the value leaves no part of it', async () => {
  await withPage([email(), FILLED()], async (ops) => {
    // pageEval cuts a text at 20,000 characters: here in the middle of the value.
    const expression = `"x".repeat(20000 - 9) + document.querySelectorAll("*")[1].value`
    const { value } = await ops.runOp('evalJs', { tab: 1, expression })
    assert.ok(value.endsWith('x[hidden: password box]...[truncated]'), value.slice(-60))
  })
})

test('eval: an answer with no password in it is untouched, and a short one hides only itself', async () => {
  await withPage([email(), new FakeElement('input', { type: 'password' }, { value: 'on' })], async (ops) => {
    assert.equal((await ops.runOp('evalJs', { tab: 1, expression: '"one button is on the page"' })).value, 'one button is on the page')
    assert.deepEqual((await ops.runOp('evalJs', { tab: 1, expression: '({ n: 3, ok: true, none: null })' })).value, { n: 3, ok: true, none: null })
    assert.notEqual((await ops.runOp('evalJs', { tab: 1, expression: 'document.querySelectorAll("*")[1].value' })).value, 'on')
  })
  await withPage([new FakeElement('input', { type: 'text', name: 'pin' }, { value: '4821' })], async (ops) => {
    assert.notEqual((await ops.runOp('evalJs', { tab: 1, expression: 'Number(document.querySelectorAll("*")[0].value)' })).value, 4821)
  })
})

test('a button whose words name a password keeps its words', async () => {
  const button = new FakeElement('input', { type: 'submit', id: 'reset-password', value: 'Reset password' })
  await withPage([button], async (ops) => {
    const [got] = (await ops.runOp('readPage', { tab: 1, format: 'snapshot' })).elements
    assert.equal(got.name, 'Reset password')
    assert.equal(got.masked, undefined)
    assert.match((await ops.runOp('readPage', { tab: 1, format: 'html' })).content, /value="Reset password"/)
  })
})

test('a fill into a shown password box does not repeat what it holds', async () => {
  await withPage([SHOWN()], async (ops) => {
    globalThis.HTMLInputElement = FakeElement
    globalThis.Event = globalThis.Event || class {}
    const accountWordGrant = { file: '2026-01-01-note-1.md', services: ['site.example'] }
    const got = await ops.runOp('fill', { tab: 1, selector: '#pw', value: SECRET, accountWordGrant })
    assert.equal(got.ok, true)
    assertHidden(got)
    assert.equal(got.masked, true)
    delete globalThis.HTMLInputElement
  })
})

test('the rules the page reads by are the guard\'s own, on both sides', () => {
  assert.deepEqual(mirror.SECRET_FIELD_RULES, shared.SECRET_FIELD_RULES)
  assert.deepEqual(JSON.parse(JSON.stringify(shared.SECRET_FIELD_RULES)), shared.SECRET_FIELD_RULES, 'it crosses into a page as JSON')
})

const typed = (attrs, value, more = {}) => new FakeElement('input', attrs, { value, ...more })
const html = (ops) => ops.runOp('readPage', { tab: 1, format: 'html' })
const evalIn = async (ops, expression) => (await ops.runOp('evalJs', { tab: 1, expression })).value

test('html: a password inside another box\'s password leaves no tail', async () => {
  await withPage([typed({ type: 'password' }, 'Winter2025'), typed({ type: 'password', value: 'Winter2025!x9Q' }, 'Winter2025!x9Q')], async (ops) => {
    assert.ok(!(await html(ops)).content.includes('x9Q'))
  }, { extra: '<script>var a="Winter2025!x9Q"</script>' })
})

test('a form\'s own encoding and a script\'s \\u form are hidden in both reads', async () => {
  const value = 'my <pass>&word!'
  const spelled = [new URLSearchParams([['p', value]]).toString(), 'my \\u003cpass\\u003e\\u0026word!']
  for (const text of spelled) {
    await withPage([typed({ type: 'password' }, value)], async (ops) => {
      assert.ok(!(await html(ops)).content.includes(text.replace('p=', '')), text)
      assert.ok(!String(await evalIn(ops, JSON.stringify(text))).includes('my'), text)
    }, { extra: `<script>${text}</script>` })
  }
})

test('a lone surrogate in the box does not fail the html read', async () => {
  await withPage([typed({ type: 'password' }, 'abcd\ud800')], async (ops) => assert.equal((await html(ops)).ok, true))
})

test('snapshot: a secret text area is not named by what it holds', async () => {
  await withPage([new FakeElement('textarea', { name: 'passphrase' }, { value: SECRET, text: SECRET })], async (ops) => {
    const got = await ops.runOp('readPage', { tab: 1, format: 'snapshot' })
    assertHidden(got)
    assert.equal(got.elements[0].masked, true)
  })
})

test('a hidden switch and an email box are not password boxes; a hidden copy of a password is', async () => {
  const flags = [typed({ type: 'hidden', name: 'show_password', value: 'true' }, 'true'), typed({ type: 'email', id: 'reset-password-email', value: EMAIL }, EMAIL)]
  await withPage(flags, async (ops) => {
    const { content } = await html(ops)
    assert.ok(content.includes('ready:true') && content.includes(EMAIL))
    assert.equal(await evalIn(ops, 'JSON.stringify({ ready: true })'), '{"ready":true}')
  }, { extra: '<script>ready:true</script>' })
  await withPage([typed({ type: 'hidden', name: 'password', value: SECRET }, SECRET)], async (ops) => assertHidden(await html(ops)))
})

test('eval: a three-digit code is hidden in quotes, and a one-digit code hides no plain number', async () => {
  await withPage([typed({ type: 'text', name: 'otp' }, '3'), typed({ type: 'password', name: 'cvv' }, '739')], async (ops) => {
    assert.equal(await evalIn(ops, 'JSON.stringify({ cvv: "739" })'), '{"cvv":"[hidden: password box]"}')
    assert.deepEqual(await evalIn(ops, '({ rows: 3 })'), { rows: 3 })
  })
})

const box = (value, attrs = { type: 'password' }) => typed(attrs, value)
const inPage = (boxes, extra, fn) => withPage(boxes, fn, { extra })

test('a value is hidden in each spelling a page or a script gives it, in both reads', async () => {
  for (const [value, text, rest] of [
    ['abc/def9Q', '{"p":"abc\\/def9Q"}', 'def9Q'],
    ['p\u00e4ssword9Q', '{"p":"p\\u00e4ssword9Q"}', 'ssword9Q'],
    ['p\u00e4ssword9Q', 'p=p%c3%a4ssword9Q', 'ssword9Q'],
    ['ab"cd9Q', 'data-s="{&quot;p&quot;:&quot;ab\\&quot;cd9Q&quot;}"', 'cd9Q'],
    ['abc/def9Q', 'p=abc%2fdef9Q', 'def9Q'],
    ["it's9Q", 'it&#39;s9Q and it&#x27;s9Q', 's9Q'],
    ['a%25b9Q', 'raw a%25b9Q', 'b9Q'],
    ['tail\\\\x9Q', JSON.stringify({ p: 'tail\\\\x9Q' }), 'x9Q'],
  ]) {
    await inPage([box(value)], `<script>${text}</script>`, async (ops) => {
      const { content } = await html(ops)
      assert.ok(!content.includes(rest) && content.includes('[hidden: password box]'), `html: ${text}`)
      assert.ok(!String(await evalIn(ops, JSON.stringify(text))).includes(rest), `eval: ${text}`)
    })
  }
})

test('eval: an answer cut inside a value hides the longest start of any, and a half-written spelling with it', async () => {
  const cut = async (boxes, tail) => {
    let value
    await withPage(boxes, async (ops) => { value = await evalIn(ops, `"x".repeat(${20000 - tail.length}) + ${JSON.stringify(tail)} + "more of it"`) })
    return value.slice(-60)
  }
  for (const [boxes, tail] of [
    [[box('zebra-long-pass'), box('hunterz9')], 'hunterz'],
    [[box('abcd/efgh')], 'abcd%2'],
    [[box('abcd\u00e4fgh')], 'abcd\\u00'],
  ]) assert.ok((await cut(boxes, tail)).endsWith('xx[hidden: password box]...[truncated]'), `${tail}: ${await cut(boxes, tail)}`)
})

test('html: a three-digit code in quotes is hidden, and an attribute of the same digits is not', async () => {
  await inPage([box('739', { type: 'text', name: 'otp' })], '<script>{"cvv":"739"}</script><img width="739"><i data-s="{&quot;c&quot;:&quot;739&quot;}">', async (ops) => {
    const { content } = await html(ops)
    assert.ok(content.includes('{"cvv":"[hidden: password box]"}') && content.includes('&quot;[hidden: password box]&quot;'), content)
    assert.ok(content.includes('width="739"'), content)
  })
})

test('an ordinary page is not damaged by what its boxes hold', async () => {
  await withPage([box('1', { type: 'text', name: 'otp1' }), box('1', { type: 'text', autocomplete: 'one-time-code' }), box('2', { type: 'text', autocomplete: 'one-time-code' })], async (ops) => {
    const got = await evalIn(ops, '({ "1": "a", "2": "b", "3": "c" })')
    assert.deepEqual(Object.values(got).sort(), ['a', 'b', 'c'], 'every entry is still there')
  })
  await inPage([box('Title', { type: 'text', id: 'pin-draft-title', value: 'Title' })], '<h1>Title of the page</h1>', async (ops) => {
    const { content } = await html(ops)
    assert.ok(content.includes('<h1>Title of the page</h1>') && content.includes('value="[hidden: password box]"'), content)
    assert.equal(await evalIn(ops, '"Title of the page"'), 'Title of the page')
    assert.notEqual(await evalIn(ops, 'document.querySelectorAll("*")[0].value'), 'Title')
  })
  await inPage([box('password')], '<p>my password here</p>', async (ops) => {
    const { content } = await html(ops)
    assert.ok(content.includes('<input type="password">') && !content.includes('my password here'), content)
    assert.ok(content.includes('[hidden: password box]') && !content.includes('[hidden: [hidden'), content)
  })
})

test('a long value and a large page are read whole and in good time', async () => {
  const long = Array.from({ length: 900 }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join('') + '/end9Q'
  const boxes = [box(long), box('\\'.repeat(40) + 'x'), ...Array.from({ length: 30 }, (_, i) => box(`Secret-${i}-of-many`))]
  await inPage(boxes, `<script>${JSON.stringify(long).replace('/', '\\/')}</script>${'\\'.repeat(3000)}${'<p>an ordinary line &amp; more</p>'.repeat(60000)}`, async (ops) => {
    const started = Date.now()
    const { content } = await html(ops)
    assert.ok(!content.includes('end9Q'))
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`)
  })
})

test('a long note in a box named like a PIN is read at once, in both reads', async () => {
  const note = `${Array.from({ length: 31 }, () => 'word').join(' ')}.`
  const area = new FakeElement('textarea', { id: 'pin-draft-description' }, { value: note, text: note })
  await withPage([area], async (ops) => {
    const started = Date.now()
    await html(ops)
    await evalIn(ops, '"nothing"')
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`)
  })
})

test('a shown box named by another element\'s words (aria-labelledby) is a password box, an ordinary word in it too', async () => {
  const label = new FakeElement('span', { id: 'pw-label' }, { text: 'Password' })
  await inPage([label, typed({ type: 'text', id: 'x1', 'aria-labelledby': 'pw-label' }, 'swordfish')], '<p>it is swordfish</p>', async (ops) => {
    assert.ok(!(await html(ops)).content.includes('swordfish'))
    assert.ok(!(await evalIn(ops, '"it is swordfish"')).includes('swordfish'))
  })
})

// How a page writes one text inside another: each layer over the one before.
const WRITINGS = {
  json: (s) => JSON.stringify(s).slice(1, -1),
  script: (s) => JSON.stringify(s).slice(1, -1).replace(/\//g, '\\/').replace(/[^ -~]|[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
  html: (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;'),
  numbers: (s) => s.replace(/[&"'<>]/g, (c) => `&#${c.charCodeAt(0)};`),
  address: (s) => encodeURIComponent(s),
  lower: (s) => encodeURIComponent(s).replace(/%../g, (c) => c.toLowerCase()),
  form: (s) => new URLSearchParams([['', s]]).toString().slice(1),
}

test('a value is hidden under every pile of up to four writings, and the text round it stays', () => {
  const names = Object.keys(WRITINGS)
  let piles = [[]]
  const all = [[]]
  for (let deep = 0; deep < 4; deep += 1) {
    piles = piles.flatMap((pile) => names.map((name) => [...pile, name]))
    all.push(...piles)
  }
  const values = ['zebra"lion9Q', 'a\\b"c/d\'e&f', 'p\u00e4 \u20ac<\ud83d\ude00>9%2F', '\\"\\"x\\\\']
  for (const value of values) {
    const hide = secretHider([value])
    for (const pile of all) {
      const text = pile.reduce((s, name) => WRITINGS[name](s), value)
      assert.equal(hide(`start ${text} end`), 'start [hidden: password box] end', `${pile.join(' then ')}: ${text}`)
    }
  }
})

test('a text of many readings, or a page built to be slow, is answered in good time and never with the value', () => {
  const quotes = '\\"'.repeat(12)
  for (const [value, text] of [
    [quotes, `${'\\\\\\\\"'.repeat(12)}x`],
    [`${quotes}z`, `${'\\\\\\\\"'.repeat(400)}x`],
    ['\\'.repeat(3000), '\\'.repeat(200000)],
    [`${'a'.repeat(5000)}b`, 'a'.repeat(500000)],
    ['%25'.repeat(40) + 'x', '%25'.repeat(100000)],
  ]) {
    const started = Date.now()
    const got = secretHider([value])(text)
    assert.ok(Date.now() - started < 5000, `${value.slice(0, 20)}: ${Date.now() - started} ms`)
    assert.ok(!got.includes(value))
  }
  assert.equal(secretHider([`${'a'.repeat(5000)}b`])(`${'a'.repeat(500000)}b`), UNREAD, 'nothing of it, when it cannot be read whole')
})

test('two values that overlap leave neither\'s head nor tail, cut or whole', () => {
  const hide = secretHider(['foobar', 'barbaz', 'xxfoobaryy'])
  assert.equal(hide('a foobarbaz b'), 'a [hidden: password box] b')
  assert.equal(hide('a foobarb...[truncated]'), 'a [hidden: password box]...[truncated]')
  assert.equal(hide('a xxfoobary...[truncated]'), 'a [hidden: password box]...[truncated]')
})
