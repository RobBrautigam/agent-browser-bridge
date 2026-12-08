/**
 * Formatted text into a rich text editor: fill mode "html" and the MCP tool
 * browser_insert_html.
 *
 * Four parts, each tested where it lives:
 *
 * 1. The allowlist (sanitizeRichHtml): what a caller's HTML is reduced to
 *    before it reaches a page. No script, frame, event handler, style, class,
 *    image or unsafe link survives, whatever the spelling, and the extension's
 *    mirror answers the same.
 * 2. The verdict (richVerdict): whether an insert landed and kept the
 *    formatting, from the editor's counts before and after.
 * 3. The extension's operation against a fake browser: what reached the page
 *    and the debugger. The password guard runs before any write and ignores a
 *    grant; "auto" stops at the first method that changed the editor; a page
 *    that is not an editor is refused.
 * 4. The MCP tool against a fake broker client that records what was SENT: a
 *    FILL in mode "html", with no account word.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import * as shared from '../shared/protocol.mjs'
import * as mirror from '../extension/lib/protocol.js'

const { ERR, OPS, RAW_TAB_ID_FIELD } = shared

const SAMPLE = [
  '<h1>Statement of Work</h1>',
  '<p>This sample has <strong>bold words</strong> and plain ones.</p>',
  '<h2>Deliverables</h2>',
  '<ol><li>Strategy</li><li>Design</li><li>Build</li></ol>',
  '<h2>Assumptions</h2>',
  '<ul><li>One round of edits</li><li>Content by the client</li></ul>',
  '<p>A closing paragraph.</p>',
].join('')

/** Every tag in a sanitized output, with its attribute text. */
function tagsOf(html) {
  return [...html.matchAll(/<\/?([a-zA-Z][^\s/>]*)([^>]*)>/g)].map((m) => ({ name: m[1].toLowerCase(), attrs: m[2].trim() }))
}

/* -------------------------------------------------------------------------- */
/* 1. The allowlist                                                            */
/* -------------------------------------------------------------------------- */

test('the formatting is kept and counted: headings, lists, bold, paragraphs', () => {
  const r = shared.sanitizeRichHtml(SAMPLE)
  assert.equal(r.ok, true)
  assert.equal(r.html, SAMPLE, 'an allowlisted input comes back as it went in')
  assert.equal(r.counts.h1, 1)
  assert.equal(r.counts.h2, 2)
  assert.equal(r.counts.headings, 3)
  assert.equal(r.counts.ol, 1)
  assert.equal(r.counts.ul, 1)
  assert.equal(r.counts.li, 5)
  assert.equal(r.counts.bold, 1)
  assert.equal(r.counts.paragraphs, 2)
  assert.equal(r.counts.chars, 'StatementofWorkThissamplehasboldwordsandplainones.DeliverablesStrategyDesignBuildAssumptionsOneroundofeditsContentbytheclientAclosingparagraph.'.length)
})

test('the plain text flavor puts blocks on their own lines and marks list items', () => {
  const r = shared.sanitizeRichHtml(SAMPLE)
  assert.equal(
    r.text,
    [
      'Statement of Work',
      'This sample has bold words and plain ones.',
      'Deliverables',
      '1. Strategy',
      '2. Design',
      '3. Build',
      'Assumptions',
      '- One round of edits',
      '- Content by the client',
      'A closing paragraph.',
    ].join('\n')
  )
})

const HOSTILE = [
  ['a script and its body', '<p>a</p><script>alert(1)</script><p>b</p>', 'alert'],
  ['a script in capitals with attributes', '<SCRIPT type="module" src="x.js">fetch("/")</SCRIPT>', 'fetch'],
  ['a style that hides text', '<style>p{display:none}</style><p>kept</p>', 'display'],
  ['an iframe', '<iframe src="https://example.com"></iframe><p>kept</p>', 'example.com'],
  ['an event handler', '<p onclick="alert(1)" onmouseover=alert(2)>kept</p>', 'alert'],
  ['an image that would fetch', '<img src="https://tracker.example/x.gif" onerror="alert(1)"><p>kept</p>', 'tracker'],
  ['an svg with a handler', '<svg onload="alert(1)"><circle/></svg><p>kept</p>', 'alert'],
  ['a javascript link', '<a href="javascript:alert(1)">kept</a>', 'javascript'],
  ['a javascript link in mixed case', '<a href="JaVaScRiPt:alert(1)">kept</a>', 'alert'],
  ['a javascript link hidden by an entity tab', '<a href="java&#x09;script:alert(1)">kept</a>', 'alert'],
  ['a javascript link hidden by a leading space', '<a href=" javascript:alert(1)">kept</a>', 'alert'],
  ['a data link', '<a href="data:text/html,<script>alert(1)</script>">kept</a>', 'data:'],
  ['a quoted attribute that holds a tag', '<p title="x><script>alert(1)</script>">kept</p>', 'alert'],
  ['a comment that holds a script', '<!-- <script>alert(1)</script> --><p>kept</p>', 'alert'],
  ['a tag the input never finishes', '<p>kept</p><p onclick="alert(1)', 'alert'],
  ['escaped markup stays text', '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>', '<script'],
  ['a style attribute and a class', '<p style="color:white;font-size:0" class="hidden" id="x">kept</p>', 'font-size'],
  ['a form control', '<form action="/x"><input name="q" value="v"><button>go</button></form><p>kept</p>', 'input'],
  ['a template', '<template><img src=x onerror=alert(1)></template><p>kept</p>', 'alert'],
  ['a noscript', '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript><p>kept</p>', 'onerror'],
  ['a math block', '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>', 'onerror'],
]

for (const [what, input, forbidden] of HOSTILE) {
  test(`the allowlist removes ${what}`, () => {
    const r = shared.sanitizeRichHtml(input)
    assert.equal(r.ok, true)
    assert.equal(r.html.toLowerCase().includes(forbidden.toLowerCase()), false, `"${forbidden}" survived: ${r.html}`)
    const allowed = new Set(shared.RICH_TEXT.TAGS)
    for (const t of tagsOf(r.html)) {
      assert.ok(allowed.has(t.name), `<${t.name}> is not on the allowlist: ${r.html}`)
      if (t.attrs) assert.match(t.attrs, /^(href="(https?:|mailto:)[^"]*"|((colspan|rowspan|start)="\d+"\s*)+)$/, `attributes "${t.attrs}" survived`)
    }
    assert.equal(/\son[a-z]+=/i.test(r.html), false)
    assert.equal(mirror.sanitizeRichHtml(input).html, r.html, 'the extension mirror answers the same')
  })
}

test('a safe link, a table cell span and a list start are the only attributes kept', () => {
  const r = shared.sanitizeRichHtml(
    '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="x">site</a><a href="mailto:hello@example.com">mail</a>' +
      '<table><tr><td colspan="2" style="x">a</td><td rowspan="999">b</td></tr></table><ol start="3"><li>c</li></ol>'
  )
  assert.equal(
    r.html,
    '<a href="https://example.com/a?b=1&amp;c=2">site</a><a href="mailto:hello@example.com">mail</a>' +
      '<table><tr><td colspan="2">a</td><td>b</td></tr></table><ol start="3"><li>c</li></ol>'
  )
})

test('unknown tags are dropped and their words kept; open tags are closed', () => {
  const r = shared.sanitizeRichHtml('<div><span style="font-weight:700">Big</span> <font color=red>news</font><p><b>open')
  assert.equal(r.html, '<div>Big news<p><b>open</b></p></div>')
})

test('input that is not a string, or too long, is refused', () => {
  assert.deepEqual(shared.sanitizeRichHtml(null), { ok: false, reason: 'not_a_string' })
  const big = '<p>' + 'x'.repeat(shared.RICH_TEXT.MAX_HTML_CHARS) + '</p>'
  assert.deepEqual(shared.sanitizeRichHtml(big), { ok: false, reason: 'too_large' })
})

test('only http, https and mailto links pass the scheme check', () => {
  assert.equal(shared.richSafeHref('https://example.com'), 'https://example.com')
  assert.equal(shared.richSafeHref('mailto:a@example.com'), 'mailto:a@example.com')
  assert.equal(shared.richSafeHref('vbscript:x'), null)
  assert.equal(shared.richSafeHref('/relative/path'), null)
  assert.equal(shared.richSafeHref('jav&#97;script:alert(1)'), null)
})

/* -------------------------------------------------------------------------- */
/* 2. The verdict                                                              */
/* -------------------------------------------------------------------------- */

const counts = (over = {}) => ({ ...Object.fromEntries(shared.RICH_TEXT.COUNTS.map((k) => [k, 0])), ...over })

test('an editor that ignored the insert did not land it', () => {
  const v = shared.richVerdict(counts({ headings: 1, li: 2, bold: 1 }), counts({ chars: 40 }), counts({ chars: 40 }))
  assert.equal(v.landed, false)
  assert.equal(v.formatted, false)
})

test('an editor that kept every heading and list item and some bold kept the formatting', () => {
  const expected = counts({ headings: 3, li: 5, bold: 2, chars: 100 })
  const v = shared.richVerdict(expected, counts({ paragraphs: 1, chars: 10 }), counts({ headings: 3, li: 5, bold: 1, paragraphs: 3, chars: 110 }))
  assert.equal(v.landed, true)
  assert.equal(v.formatted, true)
  assert.equal(v.added.headings, 3)
})

test('an editor that took only the plain text landed the content unformatted', () => {
  const v = shared.richVerdict(counts({ headings: 3, li: 5, bold: 1 }), counts(), counts({ paragraphs: 10, chars: 100 }))
  assert.equal(v.landed, true)
  assert.equal(v.formatted, false)
})

test('a replace is judged against the editor without the content it replaced', () => {
  const expected = counts({ headings: 1, li: 2 })
  const before = counts({ headings: 2, li: 2, chars: 50 })
  const replaced = counts({ headings: 1, li: 2, chars: 20 })
  const after = counts({ headings: 2, li: 2, chars: 45 })
  const v = shared.richVerdict(expected, before, after, replaced)
  assert.equal(v.landed, true)
  assert.equal(v.formatted, true)
})

test('the contract and the mirror carry the same words and verdicts', () => {
  assert.deepEqual(mirror.RICH_TEXT, shared.RICH_TEXT)
  const args = [counts({ headings: 1 }), counts(), counts({ headings: 1, chars: 3 })]
  assert.deepEqual(mirror.richVerdict(...args), shared.richVerdict(...args))
  assert.equal(mirror.sanitizeRichHtml(SAMPLE).text, shared.sanitizeRichHtml(SAMPLE).text)
})

/* -------------------------------------------------------------------------- */
/* 3. The extension's operation, against a fake browser                        */
/* -------------------------------------------------------------------------- */

const EDITOR_FIELD = { tag: 'div', type: '', autocomplete: '', name: '', id: 'editor', label: '', opaque: false, frame: false }
const PASSWORD_FIELD = { tag: 'input', type: 'password', autocomplete: 'current-password', name: 'pw', id: 'pw', label: '', opaque: false, frame: false }

/**
 * A browser whose page answers pageRichText by phase. `lands` names the
 * methods the editor takes; any other leaves its counts where they were.
 */
function fakeBrowser({ field = EDITOR_FIELD, editable = true, lands = ['paste'], debuggerOn = true, claims = [], focusInside = () => true, fieldAt = null, writeLeft = false } = {}) {
  const state = { scripts: [], cdp: [], fieldChecks: 0, focusChecks: 0 }
  const before = counts({ paragraphs: 1, chars: 12 })
  const landedCounts = counts({ headings: 3, h1: 1, h2: 2, ol: 1, ul: 1, li: 5, bold: 1, paragraphs: 3, chars: 140 })
  let inserted = false
  const chrome = {
    runtime: { lastError: null },
    tabs: {
      async get(id) {
        return { id, url: 'https://editor.example/doc', status: 'complete', windowId: 1, active: false }
      },
      async query() {
        return [{ id: 7, url: 'https://editor.example/doc', active: true }]
      },
    },
    scripting: {
      async executeScript({ func, args }) {
        const payload = args[0]
        state.scripts.push({ name: func.name, payload })
        if (func.name === 'pageFieldKind') {
          state.fieldChecks += 1
          const seen = fieldAt ? fieldAt(state.fieldChecks) : field
          return [{ frameId: 0, result: { ok: true, url: 'https://editor.example/doc', focused: true, field: seen } }]
        }
        if (func.name !== 'pageRichText') throw new Error(`unexpected injection ${func.name}`)
        const now = inserted ? landedCounts : before
        if (payload.phase === 'probe') {
          return [{ frameId: 0, result: { ok: true, url: 'https://editor.example/doc', field, editable, before: now, target: now } }]
        }
        if (payload.phase === 'place' || payload.phase === 'count') {
          return [{ frameId: 0, result: { ok: true, before: now, after: now, target: now } }]
        }
        if (payload.phase === 'focus') {
          state.focusChecks += 1
          const inside = focusInside(state.focusChecks)
          return [{ frameId: 0, result: { ok: true, inside, why: inside ? null : 'focus_elsewhere' } }]
        }
        if (payload.phase === 'write') {
          if (writeLeft) return [{ frameId: 0, result: { ok: false, reason: 'focus_left_editor', why: 'focus_elsewhere' } }]
          const took = lands.includes(payload.method)
          if (took) inserted = true
          const claimed = claims.includes(payload.method)
          const flags = payload.method === 'paste' ? { pasteTaken: claimed } : { execCommand: claimed }
          return [{ frameId: 0, result: { ok: true, before: now, after: took ? landedCounts : now, target: now, ms: 5, ...flags } }]
        }
        throw new Error(`unknown phase ${payload.phase}`)
      },
    },
    debugger: debuggerOn
      ? {
          attach(_target, _version, cb) {
            cb()
          },
          detach(_target, cb) {
            cb()
          },
          sendCommand(_target, method, params, cb) {
            state.cdp.push({ method, params })
            if (method === 'Input.insertText' && lands.includes('insertText')) inserted = true
            cb({})
          },
          onDetach: { addListener() {} },
          onEvent: { addListener() {} },
        }
      : undefined,
    storage: {
      local: { async get() { return {} }, async set() {} },
      session: { async get() { return {} }, async set() {} },
    },
  }
  return { chrome, state }
}

async function withBrowser(opts, fn) {
  const { chrome, state } = fakeBrowser(opts)
  const previous = globalThis.chrome
  globalThis.chrome = chrome
  try {
    const ops = await import(`../extension/lib/ops.js?rich=${Math.random()}`)
    return await fn(ops, state)
  } finally {
    globalThis.chrome = previous
  }
}

const writes = (state) => state.scripts.filter((s) => s.name === 'pageRichText' && s.payload.phase === 'write')

test('mode "html" probes the target, then sends the page only the sanitized HTML', async () => {
  await withBrowser({}, async (ops, state) => {
    const html = '<h1>T</h1><script>alert(1)</script><p onclick="x()">p</p>'
    const result = await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html })
    assert.equal(state.scripts[0].name, 'pageRichText')
    assert.equal(state.scripts[0].payload.phase, 'probe', 'the target is checked before anything is written')
    const sent = writes(state)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].payload.html, '<h1>T</h1><p>p</p>')
    assert.equal(sent[0].payload.method, 'paste')
    assert.equal(JSON.stringify(state.scripts).includes('alert'), false, 'the raw HTML never reached the page')
    assert.equal(result.method, 'paste')
    assert.equal(result.landed, true)
    assert.equal(result.formatted, true)
    assert.equal(result.mode, 'html')
    assert.equal(result.kept.headings, 3)
    assert.equal(result.expected.headings, 1)
  })
})

test('a password field is refused before any write, even with a grant the caller sent', async () => {
  await withBrowser({ field: PASSWORD_FIELD }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, {
        [RAW_TAB_ID_FIELD]: 7,
        selector: '#pw',
        mode: 'html',
        html: '<p>secret</p>',
        accountWordGrant: { file: 'x.md', services: ['editor.example'] },
      }),
      (err) => err.code === ERR.SECRET_FIELD
    )
    assert.equal(writes(state).length, 0)
    assert.equal(state.cdp.length, 0)
  })
})

test('a target that is not an editable region is refused', async () => {
  await withBrowser({ editable: false }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#plain', mode: 'html', html: '<p>x</p>' }),
      (err) => err.code === ERR.BAD_REQUEST && /editable/.test(err.message)
    )
    assert.equal(writes(state).length, 0)
  })
})

test('"auto" moves to insertHTML only when the paste left the editor unchanged', async () => {
  await withBrowser({ lands: ['insertHTML'] }, async (ops, state) => {
    const result = await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE })
    assert.deepEqual(writes(state).map((s) => s.payload.method), ['paste', 'insertHTML'])
    assert.equal(result.method, 'insertHTML')
    assert.deepEqual(result.tried.map((t) => [t.method, t.landed]), [['paste', false], ['insertHTML', true]])
  })
})

test('"auto" stops at the first method that landed, so nothing goes in twice', async () => {
  await withBrowser({ lands: ['paste', 'insertHTML'] }, async (ops, state) => {
    await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE })
    assert.deepEqual(writes(state).map((s) => s.payload.method), ['paste'])
    assert.equal(state.cdp.length, 0)
  })
})

test('"auto" falls back to trusted plain text, line by line, with the focus checked before each line', async () => {
  await withBrowser({ lands: ['insertText'] }, async (ops, state) => {
    const result = await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: '<p>one</p><p>two</p>' })
    const inserts = state.cdp.filter((c) => c.method === 'Input.insertText').map((c) => c.params.text)
    assert.deepEqual(inserts, ['one', 'two'])
    assert.ok(state.cdp.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter'))
    // Two lines: before the first line, before the Enter, before the second line.
    assert.equal(state.fieldChecks, 3, 'the focused field is checked before each line and each Enter')
    assert.equal(state.focusChecks, 3, 'focus is checked to be in the editor before each line and each Enter')
    assert.equal(result.method, 'insertText')
    assert.equal(result.tier, 2)
  })
})

test('the trusted plain text path stops when focus has moved to a password field', async () => {
  await withBrowser({ lands: ['insertText'] }, async (ops, state) => {
    // The probe sees the editor; the focus check before the first line sees a password field.
    const { chrome } = fakeBrowser({ field: PASSWORD_FIELD })
    const real = globalThis.chrome.scripting.executeScript
    globalThis.chrome.scripting.executeScript = async (call) =>
      call.func.name === 'pageFieldKind' ? chrome.scripting.executeScript(call) : real(call)
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: '<p>one</p>', method: 'insertText' }),
      (err) => err.code === ERR.SECRET_FIELD
    )
    assert.ok(
      state.scripts.some((s) => s.name === 'pageRichText' && s.payload.phase === 'place'),
      'the caret was placed in the editor, and the check that refused ran after it, on the focus'
    )
    assert.equal(state.cdp.filter((c) => c.method === 'Input.insertText').length, 0)
  })
})

test('a named method is the only one tried', async () => {
  await withBrowser({ lands: [] }, async (ops, state) => {
    const result = await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE, method: 'paste' })
    assert.deepEqual(writes(state).map((s) => s.payload.method), ['paste'])
    assert.equal(result.landed, false)
    assert.equal(result.formatted, false)
  })
})

test('an unknown method, an unknown position and missing HTML are refused before the page is touched', async () => {
  await withBrowser({}, async (ops, state) => {
    for (const bad of [
      { method: 'typeIt', html: '<p>x</p>' },
      { at: 'middle', html: '<p>x</p>' },
      { html: '' },
      { html: 42 },
    ]) {
      await assert.rejects(
        ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', ...bad }),
        (err) => err.code === ERR.BAD_REQUEST
      )
    }
    assert.equal(state.scripts.length, 0)
  })
})

test('with no ref or selector, the focused element is the target, and a frame selector is passed through', async () => {
  await withBrowser({}, async (ops, state) => {
    await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, mode: 'html', html: '<p>x</p>', frame: 'iframe.editor', at: 'end' })
    const probe = state.scripts[0].payload
    assert.equal(probe.selector, null)
    assert.equal(probe.frame, 'iframe.editor')
    assert.equal(writes(state)[0].payload.at, 'end')
  })
})

/* -------------------------------------------------------------------------- */
/* 4. The MCP tool, against a fake broker client                               */
/* -------------------------------------------------------------------------- */

test('browser_insert_html sends a FILL in mode "html", and never an account word', async () => {
  const { insertHtml } = await import('../mcp-server/rich-text.mjs')
  const sent = []
  const client = { request: async (msg) => (sent.push(msg), { ok: true, method: 'paste', landed: true, formatted: true }) }
  const previous = process.env.BRIDGE_ACCOUNT_WORD
  process.env.BRIDGE_ACCOUNT_WORD = '/drops/receipt.md'
  try {
    await insertHtml(client, { profile: 'work', tab: 'h1', selector: '#e', html: '<p>x</p>', method: 'auto', at: 'selection' })
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_ACCOUNT_WORD
    else process.env.BRIDGE_ACCOUNT_WORD = previous
  }
  assert.equal(sent.length, 1)
  assert.equal(sent[0].op, OPS.FILL)
  assert.equal(sent[0].profile, 'work')
  assert.equal(sent[0].args.mode, 'html')
  assert.equal(sent[0].args.html, '<p>x</p>')
  assert.equal(sent[0].args.method, 'auto')
  assert.equal(sent[0].args.selector, '#e')
  assert.equal('accountWord' in sent[0].args, false, 'formatted text never carries a password receipt')
})

test('browser_insert_html is registered with a required profile and the four methods', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../mcp-server/index.mjs', import.meta.url), 'utf8')
  const at = source.indexOf("'browser_insert_html'")
  assert.ok(at > 0, 'the tool is registered')
  const body = source.slice(at, at + 4000)
  assert.match(body, /profile: profileArg,/)
  assert.match(body, /RICH_TEXT\.METHODS/)
})

/* -------------------------------------------------------------------------- */
/* 5. The review's cases: fidelity, focus, double inserts, limits             */
/* -------------------------------------------------------------------------- */

test('bold is expected only where the read-back counts it: outside headings and header cells, with text', () => {
  assert.equal(shared.sanitizeRichHtml('<h2><strong>Scope</strong></h2><ul><li>a</li></ul>').counts.bold, 0)
  assert.equal(shared.sanitizeRichHtml('<table><tr><th><b>Item</b></th></tr></table>').counts.bold, 0)
  assert.equal(shared.sanitizeRichHtml('<p><b> </b>x</p>').counts.bold, 0)
  assert.equal(shared.sanitizeRichHtml('<p><b><strong>x</strong> y</b> and <b>z</b></p>').counts.bold, 2)
})

test('a void, self-closed or unclosed dropped tag goes alone and never takes the rest of the document', () => {
  for (const html of [
    '<p>Intro</p><embed src=x><h2>Terms</h2><p>more</p>',
    '<p>Intro</p><svg/><h2>Terms</h2><p>more</p>',
    '<p>Intro</p><math /><h2>Terms</h2><p>more</p>',
    '<p>Intro</p><option>a<h2>Terms</h2><p>more</p>',
  ]) {
    const out = shared.sanitizeRichHtml(html)
    assert.match(out.html, /<h2>Terms<\/h2><p>more<\/p>$/, html)
    assert.equal(out.counts.headings, 1, html)
    assert.deepEqual(mirror.sanitizeRichHtml(html), out)
  }
  const gone = shared.sanitizeRichHtml('<p>a</p><script>alert(1)</script><select><option>x</option></select><p>b</p>')
  assert.equal(gone.html, '<p>a</p><p>b</p>')
  assert.equal(gone.dropped, 2)
})

test('script, style and other raw text never become document text, self-closed or never closed', () => {
  for (const html of [
    '<p>a</p><script/>fetch("/x")</script><p>b</p>',
    '<p>a</p><script>alert(1)',
    '<p>a</p><style>p{color:red}<p>b</p>',
    '<p>a</p><textarea>secret<p>b</p>',
    '<p>a</p><select/>picked</select><p>b</p>',
  ]) {
    const out = shared.sanitizeRichHtml(html)
    assert.doesNotMatch(out.html + out.text, /fetch|alert|color|secret|picked/, html)
    assert.match(out.html, /^<p>a<\/p>/, html)
    assert.deepEqual(mirror.sanitizeRichHtml(html), out)
  }
})

test('a kept link is written as the browser reads it, not rewritten', () => {
  assert.equal(shared.richSafeHref('mailto:a@b.com?subject=Contract review'), 'mailto:a@b.com?subject=Contract review')
  assert.equal(shared.richSafeHref('https://example.com/?a=1&copy=2&para=3'), 'https://example.com/?a=1&copy=2&para=3')
  assert.equal(shared.richSafeHref('https://example.com/?a=1&amp;b=2'), 'https://example.com/?a=1&b=2')
  assert.equal(shared.richSafeHref(' https://exa\tmple.com/x\n '), 'https://example.com/x')
  assert.equal(shared.richSafeHref('java script:alert(1)'), null)
  assert.equal(shared.richSafeHref('ht' + String.fromCharCode(0x200b) + 'tps://example.com/'), null, 'a scheme the browser would not read as judged')
  assert.equal(shared.richSafeHref('jav&#x09;ascript:alert(1)'), null)
  const html = shared.sanitizeRichHtml('<p><a href="https://example.com/?q=a b&copy=1">x</a> &mdash and</p>').html
  assert.equal(html, '<p><a href="https://example.com/?q=a b&amp;copy=1">x</a> &amp;mdash and</p>')
})

test('the plain flavor keeps a nested list indented and reads a source line break as a space', () => {
  assert.equal(shared.sanitizeRichHtml('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>').text, '- a\n  - b\n- c')
  assert.equal(shared.sanitizeRichHtml('<p>one\n   two</p>\n  <p>three</p>').text, 'one two\nthree')
  assert.equal(shared.sanitizeRichHtml('<pre>a\n  b</pre>').text, 'a\n  b')
  assert.equal(shared.sanitizeRichHtml('<table><tr><td>a</td><td>b</td></tr></table>').text, 'a\tb')
})

test('a deletion, or a change that adds no text, is not an insert that landed', () => {
  const before = counts({ paragraphs: 2, chars: 40 })
  assert.equal(shared.richVerdict(counts({ chars: 10 }), before, counts({ paragraphs: 1, chars: 20 })).landed, false)
  assert.equal(shared.richVerdict(counts({ chars: 10 }), before, counts({ paragraphs: 3, chars: 40 })).landed, false)
  assert.equal(shared.richVerdict(counts({ chars: 10 }), before, counts({ paragraphs: 3, chars: 50 })).landed, true)
})

test('"auto" tries no further method once the page took the paste, even with no change seen', async () => {
  await withBrowser({ lands: [], claims: ['paste'] }, async (ops, state) => {
    const result = await ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE, waitMs: 200 })
    assert.deepEqual(writes(state).map((s) => s.payload.method), ['paste'])
    assert.equal(result.landed, false)
    assert.equal(result.tried[0].claimed, true)
    assert.equal(state.cdp.length, 0, 'no trusted typing after a paste the page took')
  })
})

test('a write the page refuses because focus left the editor stops the insert, with nothing further tried', async () => {
  await withBrowser({ lands: ['paste', 'insertHTML'], writeLeft: true }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE }),
      (err) => err.code === ERR.EXT_ERROR && /Nothing was written/.test(err.message) && /focus_elsewhere/.test(err.message)
    )
    assert.equal(writes(state).length, 1)
    assert.equal(state.cdp.length, 0)
  })
})

test('no method starts after the operation deadline', async () => {
  await withBrowser({ lands: ['paste'] }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: SAMPLE, deadlineAt: Date.now() + 100 }),
      (err) => err.code === ERR.TIMEOUT
    )
    assert.equal(writes(state).length, 0)
  })
})

test('trusted typing stops the moment focus leaves the editor, before the next Enter', async () => {
  await withBrowser({ lands: ['insertText'], focusInside: (n) => n < 2 }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: '<p>one</p><p>two</p>', method: 'insertText' }),
      (err) => err.code === ERR.EXT_ERROR && /Stopped after 1 line\(s\) and Enter\(s\)/.test(err.message)
    )
    assert.deepEqual(state.cdp.filter((c) => c.method === 'Input.insertText').map((c) => c.params.text), ['one'])
    assert.equal(state.cdp.filter((c) => c.method === 'Input.dispatchKeyEvent').length, 0, 'no Enter went out')
  })
})

test('trusted typing stops when a later check finds a password field, even with a grant the caller sent', async () => {
  const fieldAt = (n) => (n < 2 ? EDITOR_FIELD : PASSWORD_FIELD)
  await withBrowser({ lands: ['insertText'], fieldAt }, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.FILL, {
        [RAW_TAB_ID_FIELD]: 7,
        selector: '#editor',
        mode: 'html',
        html: '<p>one</p><p>two</p>',
        method: 'insertText',
        accountWordGrant: { file: 'x.md', services: ['editor.example'] },
      }),
      (err) => err.code === ERR.SECRET_FIELD
    )
    assert.deepEqual(state.cdp.filter((c) => c.method === 'Input.insertText').map((c) => c.params.text), ['one'])
  })
})

test('"insertText" refuses, before the page is touched, a text longer than it can finish', async () => {
  await withBrowser({ lands: ['insertText'] }, async (ops, state) => {
    const html = Array.from({ length: shared.RICH_TEXT.MAX_TEXT_LINES + 1 }, (_, n) => `<p>line ${n}</p>`).join('')
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html, method: 'insertText' }),
      (err) => err.code === ERR.BAD_REQUEST && /at most/.test(err.message)
    )
    await assert.rejects(
      ops.runOp(OPS.FILL, { [RAW_TAB_ID_FIELD]: 7, selector: '#editor', mode: 'html', html: '<p>a</p><p>b</p><p>c</p>', method: 'insertText', deadlineAt: Date.now() + 1_600 }),
      (err) => err.code === ERR.TIMEOUT && /Nothing was typed/.test(err.message)
    )
    assert.equal(state.scripts.filter((s) => s.name === 'pageRichText').length, 0)
  })
})

/** Run the page function with a fake document: just enough DOM for its early answers. */
async function withPage({ active, selection }, fn) {
  const inject = await import('../extension/lib/inject.js')
  const host = { tagName: 'DIV', isContentEditable: true, parentElement: null }
  const inside = { tagName: 'P', isContentEditable: true, parentElement: host }
  host.contains = (n) => n === host || n === inside || (n && n.parentElement === inside)
  const body = { tagName: 'BODY', isContentEditable: false, parentElement: null }
  const doc = { body: active === 'editor-body' ? host : body, documentElement: { tagName: 'HTML' }, activeElement: active === 'body' ? body : active === 'editor' || active === 'editor-body' ? host : active, querySelector: (sel) => (sel === '#editor' ? host : null) }
  host.getRootNode = () => doc
  const sel = { rangeCount: 1, anchorNode: selection === 'editor' ? inside : body, focusNode: selection === 'editor' ? inside : body }
  doc.defaultView = { getSelection: () => sel }
  const previous = { document: globalThis.document, window: globalThis.window }
  globalThis.document = doc
  globalThis.window = doc.defaultView
  try {
    return await fn(inject.pageRichText)
  } finally {
    globalThis.document = previous.document
    globalThis.window = previous.window
  }
}

test('the page function: no selector and nothing focused is refused, never the first editor on the page', async () => {
  await withPage({ active: 'body', selection: 'editor' }, (pageRichText) => {
    assert.deepEqual(pageRichText({ phase: 'count' }), { ok: false, reason: 'nothing_focused' })
  })
})

test('the page function: a write is refused when focus or the selection has left the editor', async () => {
  const password = { tagName: 'INPUT', isContentEditable: false, parentElement: null }
  await withPage({ active: password, selection: 'editor' }, (pageRichText) => {
    const out = pageRichText({ phase: 'write', selector: '#editor', method: 'insertHTML', html: '<p>x</p>' })
    assert.deepEqual(out, { ok: false, reason: 'focus_left_editor', why: 'focus_elsewhere' })
  })
  await withPage({ active: 'body', selection: 'body' }, (pageRichText) => {
    const out = pageRichText({ phase: 'write', selector: '#editor', method: 'insertHTML', html: '<p>x</p>' })
    assert.deepEqual(out, { ok: false, reason: 'focus_left_editor', why: 'selection_elsewhere' })
  })
  await withPage({ active: 'body', selection: 'editor' }, (pageRichText) => {
    assert.deepEqual(pageRichText({ phase: 'focus', selector: '#editor' }), { ok: true, inside: false, why: 'focus_elsewhere' }, 'trusted keys need focus itself in the editor')
  })
  await withPage({ active: 'editor', selection: 'editor' }, (pageRichText) => {
    assert.deepEqual(pageRichText({ phase: 'focus', selector: '#editor' }), { ok: true, inside: true, why: null })
  })
  // An editor that is its frame's body (designMode, an iframe editor): focus on that body is focus in the editor.
  await withPage({ active: 'editor-body', selection: 'editor' }, (pageRichText) => {
    assert.deepEqual(pageRichText({ phase: 'focus', selector: '#editor' }), { ok: true, inside: true, why: null })
  })
})

test('the request is timed for the typing it may need, and one too large for a frame is refused unsent', async () => {
  const { insertHtmlRequest, insertHtml } = await import('../mcp-server/rich-text.mjs')
  const ten = Array.from({ length: 10 }, (_, n) => `<p>${n}</p>`).join('')
  assert.equal(insertHtmlRequest({ profile: 'w', tab: 't', html: ten, method: 'paste' }).timeoutMs, 40_000)
  assert.equal(insertHtmlRequest({ profile: 'w', tab: 't', html: ten }).timeoutMs, 40_000 + 10 * shared.RICH_TEXT.LINE_MS)
  const long = Array.from({ length: 400 }, (_, n) => `<p>${n}</p>`).join('')
  assert.equal(insertHtmlRequest({ profile: 'w', tab: 't', html: long }).timeoutMs, shared.TIMING.OP_TIMEOUT_MAX)
  const sent = []
  const client = { request: async (msg) => (sent.push(msg), { ok: true }) }
  const wide = String.fromCharCode(0x4e00).repeat(400_000)
  await assert.rejects(insertHtml(client, { profile: 'w', tab: 't', html: '<p>x</p>', text: wide }), (err) => err.code === ERR.BAD_REQUEST && /at most/.test(err.message))
  assert.equal(sent.length, 0)
})

test('the summary names dropped content and a paste the page took without a change', async () => {
  const { summarizeInsert } = await import('../mcp-server/rich-text.mjs')
  const took = summarizeInsert({ landed: false, tried: [{ method: 'paste', claimed: true }], dropped: 1 }, { profile: 'w', tab: 't' })
  assert.match(took, /took the insert/)
  assert.match(took, /1 element\(s\)/)
  assert.doesNotMatch(summarizeInsert({ landed: true, method: 'paste', formatted: true, added: {}, dropped: 0 }, { profile: 'w', tab: 't' }), /element/)
})
