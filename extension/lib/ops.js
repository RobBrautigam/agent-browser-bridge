/**
 * Every browser operation the extension can perform.
 *
 * Two tiers, and the split is a deliberate architectural bet (see DESIGN.md
 * section 5). chrome.debugger is the only API in Chromium's _api_features.json
 * marked developer_mode_only, wired behind a flag Google can flip remotely, so
 * it is treated as REVOCABLE INFRASTRUCTURE:
 *
 *   Tier 1 - chrome.scripting.executeScript in the ISOLATED world. Covers
 *            navigate, click, fill, keys, read, scroll and active-tab
 *            screenshots. Must always work with the debugger unavailable.
 *   Tier 2 - chrome.debugger. Escalation only: trusted:true clicks, real
 *            per-character typing, full-page and background-tab screenshots,
 *            and the CSP-proof path for evalJs. A tier 2 failure degrades to a
 *            typed E_UNSUPPORTED that names the tier 1 alternative, never a
 *            raw throw.
 *
 * Policy is NOT enforced here. Tiering, arming and the panic switch are the
 * broker's job and live in exactly one place; an operation that arrives at this
 * module has already been authorized, and second-guessing it here would create
 * a second enforcement point that can drift from the first.
 */

import {
  ERR,
  OPS,
  RAW_TAB_ID_FIELD,
  TIMING,
  OPEN_OR_FOCUS_MODE,
  describeOpenOrFocus,
  isRestrictedUrl,
  isSignInUrl,
  openOrFocusMatch,
  openOrFocusMode,
  originOf,
  parseTabHandle,
  planOpenOrFocus,
  RICH_TEXT,
  richVerdict,
  sanitizeRichHtml,
  SECRET_FIELD_RULES,
  secretFieldVerdict,
} from './protocol.js'
import { buildSnapshot, clearSnapshot, resolveRef, snapshotMeta } from './snapshot.js'
import * as inject from './inject.js'
import { onTabRenewed, sortWindowsByAge } from './tab-ages.js'
import * as tabGroups from './tab-groups.js'

/** CDP version pinned for chrome.debugger.attach. */
const DEBUGGER_PROTOCOL_VERSION = '1.3'

/** Session key holding the tab ids we currently believe we have attached. */
const ATTACHED_KEY = 'dbg.attached'

/** Session key holding the last captureVisibleTab timestamp, for rate limiting. */
const CAPTURE_AT_KEY = 'shot.lastAt'

/**
 * chrome.tabs.captureVisibleTab is rate limited to roughly two calls per
 * second (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND). Exceeding it returns an
 * error rather than a slower image, so the gap is enforced on our side.
 */
const CAPTURE_MIN_GAP_MS = 550

/**
 * Screenshot budget. Claude Code caps tool output at 25,000 tokens and the
 * override that raises it applies to text only, so an image has a hard ceiling.
 * 55,000 base64 characters is the DESIGN.md starting estimate and is explicitly
 * flagged there as unmeasured - session 2 measures the real base64-per-token
 * ratio and this number moves.
 */
const SHOT_BUDGET_B64_CHARS = 55_000

/** Quality then width. Four attempts, matching DESIGN.md section 9. */
const SHOT_PLAN = [
  { quality: 0.72, scale: 1 },
  { quality: 0.6, scale: 1 },
  { quality: 0.5, scale: 1 },
  { quality: 0.5, scale: 0.5 },
]

const READ_DEFAULT_MAX_CHARS = 100_000
const READ_HARD_CAP_CHARS = 2_000_000
const TYPE_MAX_CHARS = 2_000

/** A failure with a protocol error code attached, so sw.js can answer in-contract. */
export class OpError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'OpError'
    this.code = code
    this.data = data
  }
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/**
 * Promise wrapper for callback-style chrome APIs.
 *
 * chrome.debugger reports failures through chrome.runtime.lastError inside the
 * callback rather than by throwing, and reading lastError is what marks the
 * error as handled. Using the callback form is also version-proof: it works on
 * every Chrome that has the API at all, promise support or not.
 */
function callbackApi(fn, thisArg, ...args) {
  return new Promise((resolve, reject) => {
    try {
      fn.call(thisArg, ...args, (result) => {
        const err = chrome.runtime.lastError
        if (err) reject(new Error(err.message || String(err)))
        else resolve(result)
      })
    } catch (err) {
      reject(err)
    }
  })
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId)
  } catch (_err) {
    throw new OpError(ERR.TAB_GONE, `Tab ${tabId} no longer exists in this profile.`)
  }
}

/**
 * Which tab an operation targets.
 *
 * Accepts a raw numeric id or an opaque broker handle. The broker owns the
 * handle namespace and normally unwraps it before the request reaches here, but
 * accepting both means a handle that slips through addresses the right tab
 * instead of failing on a type check.
 */
function tabIdFrom(args) {
  if (args && Number.isInteger(args[RAW_TAB_ID_FIELD])) return args[RAW_TAB_ID_FIELD]
  const t = args ? args.tab : undefined
  if (Number.isInteger(t)) return t
  if (typeof t === 'string') {
    // parseTabHandle rather than a local regex: the handle format is the
    // broker's, and a second copy of it here would drift the day it changes.
    const parsed = parseTabHandle(t)
    if (parsed) return parsed.tabId
    if (/^\d+$/.test(t)) return Number(t)
    throw new OpError(ERR.BAD_TAB_HANDLE, `"${t}" is not a valid tab handle.`)
  }
  return null
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (tab && Number.isInteger(tab.id)) return tab.id
  const [any] = await chrome.tabs.query({ active: true })
  if (any && Number.isInteger(any.id)) return any.id
  throw new OpError(ERR.TAB_GONE, 'This profile has no active tab to operate on.')
}

async function requireTabId(args) {
  const explicit = tabIdFrom(args)
  if (explicit !== null) return explicit
  return activeTabId()
}

/**
 * Refuse a restricted URL before touching a browser API.
 * Chromium blocks scripting on these anyway; refusing here turns an opaque
 * permission error into a typed one that names the page.
 *
 * The decision is entirely the shared helper's, including the empty URL: it
 * now returns true for one, so there is no local workaround here to drift from
 * the list. Only the WORDING branches, because a tab whose navigation has not
 * committed yet is a retry and a chrome:// page never will be.
 */
function assertNotRestricted(tab) {
  const url = (tab && (tab.url || tab.pendingUrl)) || ''
  if (!isRestrictedUrl(url)) return

  throw new OpError(
    ERR.RESTRICTED_URL,
    url
      ? `Refusing to operate on ${originOf(url)} - browser-internal, local-file and web store pages are not scriptable.`
      : 'This tab has no readable URL yet, which means a navigation has not committed. Retry once it has loaded.'
  )
}

/** Resolve `ref` or `selector` from an argument bag into a concrete selector. */
async function requireSelector(tabId, args) {
  if (args && typeof args.selector === 'string' && args.selector.trim()) return args.selector.trim()
  if (args && typeof args.ref === 'string' && args.ref.trim()) {
    const selector = await resolveRef(tabId, args.ref.trim())
    if (selector) return selector
    const meta = await snapshotMeta(tabId)
    const detail = meta
      ? `The snapshot for this tab has ${meta.count} refs and was taken at ${new Date(meta.at).toISOString()}.`
      : 'There is no snapshot for this tab.'
    throw new OpError(
      ERR.BAD_REQUEST,
      `Ref "${args.ref}" is not in this tab's snapshot. ${detail} Run readPage with format "snapshot" first, then use a ref from that result.`
    )
  }
  throw new OpError(ERR.BAD_REQUEST, 'Either "ref" or "selector" is required.')
}

/**
 * Run an injected function in a tab and unwrap the first frame's result.
 * Main frame only: `target.frameIds` is deliberately not set, because a ref
 * that means one thing in the top document and another in an iframe is a
 * wrong-element click waiting to happen.
 */
async function runInPage(tabId, func, arg, { world = 'ISOLATED' } = {}) {
  let frames
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId },
      world,
      func,
      args: [arg === undefined ? {} : arg],
    })
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    if (/cannot access|Cannot access contents|chrome:\/\/|extensions gallery|blocked/i.test(message)) {
      throw new OpError(ERR.RESTRICTED_URL, `This page cannot be scripted: ${message}`)
    }
    if (/No tab with id|No frame with id/i.test(message)) {
      throw new OpError(ERR.TAB_GONE, message)
    }
    throw new OpError(ERR.EXT_ERROR, `Script injection failed: ${message}`)
  }

  const first = Array.isArray(frames) ? frames[0] : null
  if (!first) throw new OpError(ERR.EXT_ERROR, 'Script injection returned no frame result.')
  if (first.error) throw new OpError(ERR.EXT_ERROR, `Injected script threw: ${String(first.error)}`)
  return first.result
}

/** Map the typed `{ok:false, reason}` shapes from inject.js onto protocol errors. */
function assertPageOk(result, context) {
  if (result && result.ok === false) {
    const reason = result.reason || 'failed'
    const code = reason === 'not_found' || reason === 'bad_selector' ? ERR.BAD_REQUEST : ERR.EXT_ERROR
    throw new OpError(code, `${context}: ${reason}${result.selector ? ` (${result.selector})` : ''}`)
  }
  if (result === undefined || result === null) {
    throw new OpError(ERR.EXT_ERROR, `${context}: the page returned nothing.`)
  }
  return result
}

/* -------------------------------------------------------------------------- */
/* Tier 2: chrome.debugger                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The API object is absent entirely when the developer_mode_only gate closes,
 * so its presence is the availability test. Everything downstream of this
 * function must have a tier 1 answer.
 */
function debuggerAvailable() {
  return typeof chrome !== 'undefined' && !!chrome.debugger && typeof chrome.debugger.attach === 'function'
}

function unsupported(detail) {
  return new OpError(
    ERR.UNSUPPORTED,
    `${detail} This needs chrome.debugger, which is unavailable here. Retry without trusted:true (or without fullPage) to use the tier 1 path.`
  )
}

async function attachedList() {
  try {
    const bag = await chrome.storage.session.get(ATTACHED_KEY)
    const list = bag ? bag[ATTACHED_KEY] : null
    return Array.isArray(list) ? list : []
  } catch (_err) {
    return []
  }
}

async function noteAttached(tabId, attached) {
  const list = await attachedList()
  const next = attached ? Array.from(new Set([...list, tabId])) : list.filter((id) => id !== tabId)
  try {
    await chrome.storage.session.set({ [ATTACHED_KEY]: next })
  } catch (_err) {
    /* tracking is a cleanup aid, not a correctness requirement */
  }
}

/**
 * Detach anything we were attached to before this worker started.
 *
 * The service worker can be terminated between attach and the finally that
 * detaches, which leaves the debug banner up and the tab claimed. The session
 * store survives that termination, so a cold start can clean it up. Called from
 * sw.js on every boot path.
 */
export async function sweepDebuggees() {
  if (!debuggerAvailable()) return { swept: 0 }
  const list = await attachedList()
  let swept = 0
  for (const tabId of list) {
    try {
      await callbackApi(chrome.debugger.detach, chrome.debugger, { tabId })
      swept += 1
    } catch (_err) {
      /* already gone, which is the outcome we wanted anyway */
    }
  }
  try {
    await chrome.storage.session.set({ [ATTACHED_KEY]: [] })
  } catch (_err) {
    /* ignore */
  }
  return { swept }
}

/** Keep the tracking list honest when Chrome detaches us (user closed the banner, tab closed). */
export async function noteDebuggerDetached(source) {
  if (source && Number.isInteger(source.tabId)) await noteAttached(source.tabId, false)
}

/**
 * Refuse the debugger on a sign-in page (SIGN_IN_HOSTS in the contract).
 *
 * Google's sign-in refuses a browser with a DevTools protocol client attached,
 * for the whole page load, so attaching even for one screenshot can leave a
 * person unable to sign in until the page is loaded again. The tab's committed
 * address AND the one it is loading are both checked: an attach that lands
 * while the sign-in page is still arriving is the same failure. Every attach
 * goes through here, including cdp()'s re-attach after a detach, which is what
 * stops an operation that was mid-flight when its tab navigated to a sign-in
 * page from quietly attaching again.
 */
/**
 * Tabs a sign-in page has started loading in, from the moment its request
 * leaves until the tab lands on another address. A server redirect into a
 * sign-in page leaves the tab's address and pending address on the page that
 * redirected for a moment, so the address alone would let a re-attach through.
 */
const signingIn = new Set()

async function assertNotSignIn(tabId) {
  const tab = await tryGetTab(tabId)
  const at = tab ? [tab.url, tab.pendingUrl].find((u) => isSignInUrl(u)) : null
  if (!at && !signingIn.has(tabId)) return
  throw new OpError(
    ERR.UNSUPPORTED,
    `Tab ${tabId} is on a sign-in page (${at ? originOf(at) : 'one is loading'}), and the bridge never attaches the debugger to one: ` +
      'the sign-in refuses a browser with a debugger attached. Use the tier 1 path (no trusted:true, no ' +
      'fullPage, no mode "type"), or leave the sign-in to the person.'
  )
}

/**
 * Detach the debugger from a tab that is heading for a sign-in page.
 *
 * Called by the service worker the moment a tab starts loading one, before
 * the page's own script runs. A detach on a tab this extension is not attached
 * to fails harmlessly, so it is attempted whenever the address is a sign-in
 * page rather than trusting the tracking list, which a worker restart can leave
 * behind the truth.
 *
 * @returns {Promise<boolean>} true when the address was a sign-in page
 */
export async function detachForSignIn(tabId, url, { landed = false } = {}) {
  if (!Number.isInteger(tabId) || tabId < 0) return false
  if (!isSignInUrl(url)) {
    // The tab is now showing an ordinary page: the sign-in is over.
    if (landed) signingIn.delete(tabId)
    return false
  }
  signingIn.add(tabId)
  if (debuggerAvailable()) await detachDebugger(tabId)
  return true
}

/** A closed tab is never signing in. */
export function forgetSignInTab(tabId) {
  signingIn.delete(tabId)
}

async function attachDebugger(tabId) {
  if (!debuggerAvailable()) throw unsupported('Escalation requested.')
  await assertNotSignIn(tabId)
  try {
    await callbackApi(chrome.debugger.attach, chrome.debugger, { tabId }, DEBUGGER_PROTOCOL_VERSION)
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    if (/already attached/i.test(message)) {
      // Either a previous op of ours leaked the attachment, or DevTools owns the
      // tab. Both are recoverable-looking, so proceed: the first sendCommand
      // decides. If DevTools owns it, that command fails with a clear message.
      await noteAttached(tabId, true)
      return
    }
    throw unsupported(`Could not attach the debugger to tab ${tabId}: ${message}.`)
  }
  await noteAttached(tabId, true)
}

async function detachDebugger(tabId) {
  try {
    await callbackApi(chrome.debugger.detach, chrome.debugger, { tabId })
  } catch (_err) {
    /* the tab may have closed; the tracking list is corrected either way */
  }
  await noteAttached(tabId, false)
}

async function cdp(tabId, method, params) {
  try {
    return await callbackApi(chrome.debugger.sendCommand, chrome.debugger, { tabId }, method, params || {})
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    if (/not attached/i.test(message)) {
      // Our tracking said attached but Chrome disagrees. Re-attach once rather
      // than failing an operation on stale bookkeeping.
      await noteAttached(tabId, false)
      await attachDebugger(tabId)
      return await callbackApi(chrome.debugger.sendCommand, chrome.debugger, { tabId }, method, params || {})
    }
    throw new OpError(ERR.EXT_ERROR, `CDP ${method} failed: ${message}`)
  }
}

/** Attach, run, and ALWAYS detach. The finally is the point of this wrapper. */
async function withDebugger(tabId, fn) {
  await attachDebugger(tabId)
  try {
    return await fn()
  } finally {
    await detachDebugger(tabId)
  }
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every tab in this profile, as TabRow objects.
 *
 * The raw Chrome id goes in RAW_TAB_ID_FIELD and nothing else. The broker
 * rewrites that exact field into an opaque, profile-stamped handle before the
 * MCP layer ever sees it, and it matches on the name: spell it anything else
 * and every row arrives without a handle, which is the whole addressing story
 * for a machine with many profiles whose tab ids collide freely.
 */
async function listTabs() {
  const tabs = await chrome.tabs.query({})
  return {
    count: tabs.length,
    tabs: tabs.map((t) => ({
      [RAW_TAB_ID_FIELD]: t.id,
      windowId: t.windowId,
      index: t.index,
      title: t.title || '',
      url: t.url || t.pendingUrl || '',
      active: !!t.active,
      pinned: !!t.pinned,
      audible: !!t.audible,
      discarded: !!t.discarded,
      status: t.status || 'unknown',
      // When the tab was last shown, epoch ms (Chrome 121 and later). The
      // stand-in for its age when the open-time ledger has no entry for it.
      lastAccessed: Number.isFinite(t.lastAccessed) ? Math.round(t.lastAccessed) : null,
      groupId: Number.isInteger(t.groupId) ? t.groupId : -1,
    })),
  }
}

async function readPage(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)

  const format = String((args && args.format) || 'text').toLowerCase()
  const maxChars = clampInt(args && args.maxChars, 1, READ_HARD_CAP_CHARS, READ_DEFAULT_MAX_CHARS)
  const cursor = clampInt(args && args.cursor, 0, Number.MAX_SAFE_INTEGER, 0)

  if (format === 'snapshot') {
    const limit = clampInt(args && args.limit, 1, 1000, 300)
    const snap = await buildSnapshot(tabId, { limit })
    if (!snap.ok) throw new OpError(ERR.EXT_ERROR, 'The page returned no snapshot.')
    // Snapshot pagination is by element index, not characters: half an element
    // is useless, and a ref that arrives without its selector is worse.
    const start = cursor
    const slice = []
    let chars = 0
    for (let i = start; i < snap.elements.length; i += 1) {
      const item = snap.elements[i]
      chars += JSON.stringify(item).length
      if (slice.length > 0 && chars > maxChars) break
      slice.push(item)
    }
    const next = start + slice.length

    // Spelled out rather than spread. These seven keys are the PageResult
    // contract the MCP layer reads, and the first build lost pagination
    // entirely by returning the same numbers under different names. The extras
    // that follow are advisory and may be ignored; `total` and `next` may not.
    return {
      format: 'snapshot',
      url: snap.url,
      title: snap.title,
      elements: slice,
      start,
      total: snap.elements.length,
      next: next < snap.elements.length ? next : null,
      // Advisory, for a model deciding whether to scroll or re-snapshot.
      shown: slice.length,
      skipped: snap.skipped,
      truncated: snap.truncated,
      scrollY: snap.scrollY,
      scrollHeight: snap.scrollHeight,
    }
  }

  if (format === 'html') {
    return assertPageOk(await runInPage(tabId, inject.pageReadHtml, { maxChars, cursor, rules: SECRET_FIELD_RULES }), 'readPage html')
  }
  if (format === 'text') {
    return assertPageOk(await runInPage(tabId, inject.pageReadText, { maxChars, cursor }), 'readPage text')
  }
  throw new OpError(ERR.BAD_REQUEST, `Unknown format "${format}". Use "text", "html" or "snapshot".`)
}

async function scroll(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)

  let selector = null
  if (args && (args.toRef || args.ref || args.selector)) {
    selector = await requireSelector(tabId, {
      ref: args.toRef || args.ref,
      selector: args.selector,
    })
  }

  const result = await runInPage(tabId, inject.pageScroll, {
    selector,
    direction: (args && args.direction) || 'down',
    amount: args && typeof args.amount === 'number' ? args.amount : null,
    settleMs: clampInt(args && args.settleMs, 0, 2000, 350),
  })
  return assertPageOk(result, 'scroll')
}

async function navigate(args) {
  const url = args ? args.url : null
  if (typeof url !== 'string' || !url.trim()) throw new OpError(ERR.BAD_REQUEST, '"url" is required.')
  if (isRestrictedUrl(url)) {
    throw new OpError(ERR.RESTRICTED_URL, `Refusing to navigate to ${originOf(url)} - that scheme is not drivable.`)
  }

  const tabId = await requireTabId(args)
  await getTab(tabId)
  const waitUntil = String((args && args.waitUntil) || 'load').toLowerCase()
  const timeoutMs = clampInt(args && args.timeoutMs, 1_000, TIMING.OP_TIMEOUT_MAX, 20_000)

  await chrome.tabs.update(tabId, { url })
  // A navigation invalidates every ref in the old document.
  await clearSnapshot(tabId)

  if (waitUntil === 'none') {
    return { ok: true, [RAW_TAB_ID_FIELD]: tabId, url, waited: 'none' }
  }

  const settled = await waitForLoad(tabId, waitUntil, timeoutMs)
  const tab = await getTab(tabId)
  return {
    ok: true,
    [RAW_TAB_ID_FIELD]: tabId,
    url: tab.url || url,
    title: tab.title || '',
    status: tab.status || 'unknown',
    waited: waitUntil,
    timedOut: !settled,
  }
}

/**
 * Poll rather than listen. chrome.tabs.onUpdated needs a listener that outlives
 * the await, and a service worker can be terminated mid-navigation; a poll
 * re-reads ground truth every tick and cannot leak a listener.
 */
async function waitForLoad(tabId, waitUntil, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(150)
    let tab
    try {
      tab = await chrome.tabs.get(tabId)
    } catch (_err) {
      throw new OpError(ERR.TAB_GONE, `Tab ${tabId} closed during navigation.`)
    }
    if (tab.status === 'complete') return true
    if (waitUntil === 'domcontentloaded') {
      try {
        const info = await runInPage(tabId, inject.pageInfo, {})
        if (info && (info.readyState === 'interactive' || info.readyState === 'complete')) return true
      } catch (_err) {
        /* the document is still swapping; keep polling */
      }
    }
  }
  return false
}

async function openTab(args) {
  const url = args ? args.url : null
  if (typeof url !== 'string' || !url.trim()) throw new OpError(ERR.BAD_REQUEST, '"url" is required.')
  if (isRestrictedUrl(url)) {
    throw new OpError(ERR.RESTRICTED_URL, `Refusing to open ${originOf(url)} - that scheme is not drivable.`)
  }
  const active = args && typeof args.active === 'boolean' ? args.active : false
  const tab = await chrome.tabs.create({ url, active })
  return {
    ok: true,
    [RAW_TAB_ID_FIELD]: tab.id,
    windowId: tab.windowId,
    url: tab.pendingUrl || tab.url || url,
    active,
  }
}

async function closeTab(args) {
  const tabId = tabIdFrom(args)
  if (tabId === null) throw new OpError(ERR.BAD_REQUEST, '"tab" is required for closeTab.')
  await getTab(tabId)
  await chrome.tabs.remove(tabId)
  await clearSnapshot(tabId)
  return { ok: true, [RAW_TAB_ID_FIELD]: tabId, closed: true }
}

async function activateTab(args) {
  const tabId = tabIdFrom(args)
  if (tabId === null) throw new OpError(ERR.BAD_REQUEST, '"tab" is required for activateTab.')
  const tab = await getTab(tabId)
  await chrome.tabs.update(tabId, { active: true })
  try {
    // Raising the window matters for captureVisibleTab, which only ever
    // captures the active tab of the window it is given.
    await chrome.windows.update(tab.windowId, { focused: true })
  } catch (_err) {
    /* a minimized or otherwise unfocusable window still yields a valid capture */
  }
  return { ok: true, [RAW_TAB_ID_FIELD]: tabId, windowId: tab.windowId, active: true }
}

/**
 * Put one named background tab to sleep: its page leaves memory, the tab stays
 * in the strip, and the browser loads it again the next time it is shown.
 *
 * chrome.tabs.discard() with no id discards "the least important tab", one the
 * browser picks, so a tab is required and that path is never reached. The
 * refusals are this op's, not the browser's: the browser declines an active
 * tab with no error at all, and it discards a tab that is playing sound, which
 * stops the sound mid-play. A tab marked not to be discarded
 * (`autoDiscardable: false`, which extensions that put tabs to sleep set for a
 * tab the person excluded) is refused too, because that mark is the person's
 * word.
 *
 * The browser may give the discarded tab a new id (Brave does), so the answer
 * carries the id the browser returned and the broker mints a handle for it; a
 * caller that kept the old handle finds the tab again by its address.
 *
 * What this op cannot see is a page's unsaved input: a form typed into and not
 * sent is lost when the page unloads. A caller that cannot rule that out does
 * not send the tab here.
 */
async function discardTab(args) {
  const tabId = tabIdFrom(args)
  if (tabId === null) {
    throw new OpError(ERR.BAD_REQUEST, '"tab" is required for discardTab; the browser is never asked to pick a tab.')
  }
  const tab = await getTab(tabId)
  if (tab.active) {
    throw new OpError(ERR.BAD_REQUEST, `Refusing to discard tab ${tabId}: it is the active tab of its window, the one a person sees there.`)
  }
  // A missing sound state is refused too: the browser's Tab type makes it optional.
  if (tab.audible !== false) {
    throw new OpError(ERR.BAD_REQUEST, `Refusing to discard tab ${tabId}: it is playing sound, or its sound state cannot be read.`)
  }
  if (tab.autoDiscardable === false) {
    throw new OpError(ERR.BAD_REQUEST, `Refusing to discard tab ${tabId}: it is marked not to be discarded.`)
  }
  // A caller that planned from an earlier read names the last-shown time it read: a tab shown since may hold
  // what a person typed, and is left awake.
  const expect = args ? args.expectLastAccessed : undefined
  if (expect !== undefined && expect !== null) {
    if (!Number.isFinite(expect)) throw new OpError(ERR.BAD_REQUEST, '"expectLastAccessed" must be a number of epoch milliseconds.')
    if (!Number.isFinite(tab.lastAccessed) || Math.round(tab.lastAccessed) !== Math.round(expect)) {
      throw new OpError(ERR.BAD_REQUEST, `Refusing to discard tab ${tabId}: it was shown since the read the caller planned from.`)
    }
  }
  // Asleep already: discarded, or restored by the browser and never loaded (no page in memory).
  if (tab.discarded || tab.status === 'unloaded') {
    return {
      ok: true,
      [RAW_TAB_ID_FIELD]: tabId,
      windowId: tab.windowId,
      discarded: !!tab.discarded,
      unloaded: tab.status === 'unloaded',
      already: true,
      replaced: false,
    }
  }
  let after
  try {
    after = await chrome.tabs.discard(tabId)
  } catch (err) {
    throw new OpError(ERR.EXT_ERROR, `The browser did not discard tab ${tabId}: ${err && err.message ? err.message : err}`)
  }
  if (!after || after.discarded !== true) {
    throw new OpError(ERR.EXT_ERROR, `The browser did not discard tab ${tabId}, so it is still awake. List the tabs to read its state.`)
  }
  // The old id's element refs point into a page that is gone.
  await clearSnapshot(tabId)
  const newId = Number.isInteger(after.id) ? after.id : tabId
  if (newId !== tabId) {
    // What this extension keeps by tab id follows the tab to its new id: its open time and its opened-here mark.
    await onTabRenewed(tabId, newId)
    await renewOpened(tabId, newId)
  }
  return { ok: true, [RAW_TAB_ID_FIELD]: newId, windowId: after.windowId, discarded: true, already: false, replaced: newId !== tabId }
}

/* -------------------------------------------------------------------------- */
/* openOrFocus                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * One page, one tab, at the far right of the window the operator used last.
 *
 * The problem it solves: a session generates a page, opens it, edits the file,
 * opens it again, and the operator ends the day with six tabs of the same
 * document and no idea which one is current. This finds the tab that is already
 * showing the page, reloads it in place and slides it to the end of its own
 * window, so the newest thing is always the rightmost thing.
 *
 * Three rules make it safe to run against a browser a human is working in:
 *
 *   It never activates anything unless asked. Moving and reloading a background
 *   tab does not take the keyboard away from whoever is typing; raising a
 *   window does, so `activate` is off by default and the caller has to say so.
 *
 *   It never closes a tab it did not open. Duplicates are closed only when the
 *   ledger below says this capability opened them. Everything else is left
 *   exactly where it is.
 *
 *   It never moves a pinned tab. Pinning is a deliberate statement about where
 *   a tab lives, and Chromium would clamp the move anyway; the result says the
 *   tab stayed put rather than silently reporting a move that did not happen.
 *
 *   It never opens or reloads a local file that is not .html or .htm. Such an
 *   address gets FIND_ONLY mode: an existing tab showing it is found and moved,
 *   and with no such tab the operation refuses and says which rule refused it,
 *   so a launcher knows to open the file with its own opener. See
 *   openOrFocusMode in the contract for why moving is not a widening of the
 *   file rule.
 */
async function openOrFocus(args) {
  const url = args ? args.url : null
  if (typeof url !== 'string' || !url.trim()) throw new OpError(ERR.BAD_REQUEST, '"url" is required.')
  // The extension derives the mode from the address itself rather than trusting
  // a flag in the request. The broker derives the same mode from the same rule
  // and refuses anything that has neither, so the two enforcement points agree
  // by construction instead of one delegating to the other.
  const mode = openOrFocusMode(url)
  if (mode === null) {
    throw new OpError(
      ERR.RESTRICTED_URL,
      `Refusing to open ${originOf(url)} - that scheme is not drivable. The only local files this ` +
        'operation accepts are .html and .htm pages, because its job is showing a rendered page to a human.'
    )
  }
  // Same-file-name matching is FULL mode only. In find-only mode it would let a
  // request for C:/reports/out.pdf move a tab showing D:/old/out.pdf and report
  // that as the page being on screen, so the launcher would not open the file it
  // was actually asked about. In full mode the caller opts in knowing the
  // folders are copies of one page; in find-only the answer decides whether
  // somebody else opens the real file, so a near-match is worse than no match.
  const allowFileName = args.matchFileName === true && mode === OPEN_OR_FOCUS_MODE.FULL
  const activate = args.activate === true

  const tabs = (await chrome.tabs.query({})).map((t) => ({
    tabId: t.id,
    windowId: t.windowId,
    index: t.index,
    url: t.url || t.pendingUrl || '',
    active: !!t.active,
    pinned: !!t.pinned,
  }))

  // Every window this extension instance can see belongs to ITS profile, so
  // "the most recently focused window" is structurally the right one: a call
  // aimed at this profile cannot land in another profile's window even when
  // that other window is the one on top of the operator's screen.
  const lastFocusedWindowId = await lastFocusedNormalWindow()
  const opened = await readOpenedLedger(tabs.map((t) => t.tabId))

  const plan = planOpenOrFocus({
    url,
    tabs,
    lastFocusedWindowId,
    allowFileName,
    // In find-only mode the ledger is not evidence of anything. This mode never
    // creates a tab, so it cannot have opened one, and a ledger entry matching
    // one of these tab ids can only mean a tab id was recycled after the tab
    // this operation opened had gone. Closing on that basis would close a tab
    // belonging to the operator, which is the one thing this capability
    // promises never to do, so find-only closes nothing, ever.
    openedByUs: mode === OPEN_OR_FOCUS_MODE.FIND_ONLY ? [] : Object.keys(opened).map(Number),
  })

  if (plan.action === 'open' && mode === OPEN_OR_FOCUS_MODE.FIND_ONLY) {
    // The whole of the find-only restriction, in one place: no tab is showing
    // the address, and this mode may not create one. The message names the rule
    // and the remedy, because the caller is usually a launcher whose next move
    // is to open the file itself.
    throw new OpError(
      ERR.RESTRICTED_URL,
      `No tab is showing ${originOf(url)}, and this operation only opens a local file when it is ` +
        'an .html or .htm page. It found nothing to move, so nothing happened. Open it with your ' +
        'own opener; call this again afterwards and it will reuse that tab.'
    )
  }

  if (plan.action === 'open') {
    // No `index`: Chromium appends a created tab to the end of its window, which
    // is the far right. Passing an index would have to guess at pinned tabs and
    // tab groups and would get it wrong the first time either appeared.
    const create = { url, active: activate }
    if (Number.isInteger(plan.windowId)) create.windowId = plan.windowId
    const tab = await chrome.tabs.create(create)
    await rememberOpened(tab.id, url)
    return withSummary({
      ok: true,
      action: 'opened',
      mode,
      [RAW_TAB_ID_FIELD]: tab.id,
      windowId: tab.windowId,
      url: tab.pendingUrl || tab.url || url,
      match: null,
      fromIndex: null,
      toIndex: tab.index,
      moved: false,
      pinned: false,
      reloaded: false,
      closed: 0,
      kept: 0,
      activated: activate,
    })
  }

  // Confirm the keeper is still there BEFORE closing anything. Closing the
  // duplicates first and only then discovering the survivor had gone would
  // leave the operator with fewer tabs and no page, which is the one outcome
  // worse than doing nothing.
  if (!(await tryGetTab(plan.keeper.tabId))) {
    throw new OpError(
      ERR.TAB_GONE,
      'The tab showing that page closed while this operation was running. Call it again and it will open a new one.'
    )
  }

  const closed = []
  for (const dup of plan.close) {
    // Re-read each duplicate immediately before removing it. The ledger proves
    // this operation OPENED that tab; it does not prove the tab still holds
    // that page, and between the query above and this line the operator can
    // have typed a new address into it. Closing it then would destroy their
    // work under a permission granted for something else.
    const live = await tryGetTab(dup.tabId)
    if (!live || !openOrFocusMatch(url, live.url || live.pendingUrl || '', { allowFileName })) continue
    try {
      await chrome.tabs.remove(dup.tabId)
      closed.push(dup.tabId)
      await clearSnapshot(dup.tabId)
    } catch (_err) {
      /* a tab that closed itself first is the outcome we wanted anyway */
    }
  }
  if (closed.length > 0) await forgetOpened(closed)

  // Re-read the keeper AFTER the closes as well: removing a tab to its left
  // shifts its index, and reporting the stale number would describe a move that
  // never happened.
  const keeper = await tryGetTab(plan.keeper.tabId)
  if (!keeper) {
    throw new OpError(
      ERR.TAB_GONE,
      'The tab showing that page closed while this operation was running. Call it again and it will open a new one.'
    )
  }

  const fromIndex = keeper.index
  let toIndex = fromIndex
  let moved = false
  if (!keeper.pinned) {
    const result = await chrome.tabs.move(keeper.id, { index: -1 })
    const row = Array.isArray(result) ? result[0] : result
    if (row && Number.isInteger(row.index)) toIndex = row.index
    moved = toIndex !== fromIndex
  }

  // A failed reload is reported, not thrown. By this point the tab is in place
  // and the page is on screen; answering with an error would tell the caller
  // nothing happened when most of it did, and the one-line answer says
  // "not reloaded" rather than claiming a refresh that did not land.
  //
  // In find-only mode the reload is not attempted at all. A reload is a
  // navigation, and a navigation to a local file that is not an .html or .htm
  // page is the thing this operation must never perform.
  let reloaded = false
  if (mode !== OPEN_OR_FOCUS_MODE.FIND_ONLY) {
    try {
      await chrome.tabs.reload(keeper.id, { bypassCache: false })
      reloaded = true
      // A reload builds a new document, so every snapshot ref for this tab is dead.
      await clearSnapshot(keeper.id)
    } catch (_err) {
      reloaded = false
    }
  }

  if (activate) {
    await chrome.tabs.update(keeper.id, { active: true })
    try {
      await chrome.windows.update(keeper.windowId, { focused: true })
    } catch (_err) {
      /* a minimized window still leaves the tab active inside it */
    }
  }

  return withSummary({
    ok: true,
    action: 'reused',
    mode,
    [RAW_TAB_ID_FIELD]: keeper.id,
    windowId: keeper.windowId,
    url: keeper.url || url,
    match: plan.match,
    fromIndex,
    toIndex,
    moved,
    pinned: !!keeper.pinned,
    reloaded,
    closed: closed.length,
    kept: plan.kept.length,
    activated: activate,
  })
}

/** Attach the one-line answer, built by the contract so every caller says the same sentence. */
function withSummary(result) {
  return { ...result, summary: describeOpenOrFocus(result) }
}

/* -------------------------------------------------------------------------- */
/* reloadExtension                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Reload this extension, so a new release reaches this profile with nobody
 * clicking anything.
 *
 * Chromium reads an unpacked extension's code once, when it loads it. Pulling
 * new code into the install folder changes nothing in a running browser, and
 * the only thing that picks it up is the Reload button on the extensions page,
 * per profile. chrome.runtime.reload() is that button, callable from inside the
 * extension - but only by the code that is already loaded, which is why the
 * release that ADDS this operation still needs the click once, and no release
 * after it does.
 *
 * Two mechanics matter, and both are the reason this function is shaped like
 * this rather than simply calling reload():
 *
 *   THE ANSWER HAS TO LEAVE FIRST. reload() tears down the service worker, and
 *   with it the native-messaging port this result would travel on. Calling it
 *   inline would drop the reply and the caller would see a dropped connection
 *   instead of an acknowledgement. So the result is returned and the reload is
 *   scheduled behind a short timer, which lets the dispatcher serialize and
 *   post the frame first.
 *
 *   THE ACKNOWLEDGEMENT IS NOT PROOF. It says the extension was asked, and
 *   nothing more. What proves a reload landed is the profile coming back on the
 *   bridge reporting a different version, which the caller waits for; the
 *   contract's describeExtensionReload draws exactly that distinction in the
 *   sentence it builds.
 *
 * No version check here on purpose. An extension cannot see the folder it was
 * loaded from - getManifest() returns the manifest it is RUNNING - so it cannot
 * tell whether there is new code to load. The broker can, and does, and refuses
 * the request when there is not.
 */
async function reloadExtension() {
  const version = chrome.runtime.getManifest().version

  // Long enough for the dispatcher to post the result frame, short enough that
  // nobody waits on it. A worker evicted inside this window loses the reload,
  // not the answer, and the caller's verification step reports it honestly as
  // a profile that did not come back on a new version.
  setTimeout(() => {
    chrome.runtime.reload()
  }, RELOAD_DELAY_MS)

  return {
    ok: true,
    reloading: true,
    version,
    delayMs: RELOAD_DELAY_MS,
  }
}

/**
 * The gap between answering and reloading. 200 ms is two orders of magnitude
 * more than the native-messaging post needs and small enough that a caller
 * polling for the profile to come back never notices it.
 */
const RELOAD_DELAY_MS = 200

/**
 * chrome.tabs.get without the throw.
 *
 * getTab() above turns a missing tab into a typed failure, which is right when
 * the caller NAMED that tab. openOrFocus works from a list it read a moment
 * ago, where a tab having closed since is ordinary and means "skip it", not
 * "fail the operation".
 */
async function tryGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId)
  } catch (_err) {
    return null
  }
}

/**
 * The profile's most recently focused ordinary window, or null.
 *
 * getLastFocused can hand back a popup, a devtools window or an app window,
 * none of which is somewhere a page belongs, so the type is checked and the
 * fallback walks the window list itself. Null is a legitimate answer: with no
 * window to aim at, chrome.tabs.create opens one.
 */
async function lastFocusedNormalWindow() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false })
    if (win && win.type === 'normal' && Number.isInteger(win.id)) return win.id
  } catch (_err) {
    /* fall through to the scan */
  }
  try {
    const all = await chrome.windows.getAll({ populate: false })
    const normal = all.filter((w) => w && w.type === 'normal' && Number.isInteger(w.id))
    const focused = normal.find((w) => w.focused === true)
    if (focused) return focused.id
    const visible = normal.filter((w) => w.state !== 'minimized')
    const pool = visible.length > 0 ? visible : normal
    return pool.length > 0 ? pool[pool.length - 1].id : null
  } catch (_err) {
    return null
  }
}

/**
 * The opened-by-us ledger: { [tabId]: url } for tabs openOrFocus created.
 *
 * chrome.storage.session is the right home and not a convenience. The keys are
 * raw Chrome tab ids, which only mean anything inside ONE browser session, and
 * session storage dies at exactly the moment they stop meaning anything.
 * Surviving a browser restart would be a liability rather than a feature: tab
 * 41 in the next session is somebody else's page, and a ledger that outlived
 * its ids would hand this operation permission to close a tab the operator
 * opened by hand.
 *
 * Every read prunes ids that no longer exist, so a long session cannot grow the
 * ledger without bound and a recycled id cannot inherit an old entry.
 */
const OPENED_KEY = 'openOrFocus.opened'

async function readOpenedLedger(liveTabIds) {
  let ledger
  try {
    const stored = await chrome.storage.session.get(OPENED_KEY)
    ledger = stored && stored[OPENED_KEY] ? stored[OPENED_KEY] : {}
  } catch (_err) {
    return {}
  }
  const live = new Set(liveTabIds)
  const pruned = {}
  let dropped = false
  for (const [id, url] of Object.entries(ledger)) {
    if (live.has(Number(id))) pruned[id] = url
    else dropped = true
  }
  if (dropped) await writeOpenedLedger(pruned)
  return pruned
}

async function writeOpenedLedger(ledger) {
  try {
    await chrome.storage.session.set({ [OPENED_KEY]: ledger })
  } catch (_err) {
    // A ledger that cannot be written means the next call treats this tab as
    // the operator's own and refuses to close it. That is the safe direction to
    // fail in, so it is not an error worth failing the operation for.
  }
}

async function rememberOpened(tabId, url) {
  if (!Number.isInteger(tabId)) return
  let ledger = {}
  try {
    const stored = await chrome.storage.session.get(OPENED_KEY)
    ledger = stored && stored[OPENED_KEY] ? stored[OPENED_KEY] : {}
  } catch (_err) {
    ledger = {}
  }
  ledger[String(tabId)] = url
  await writeOpenedLedger(ledger)
}

async function renewOpened(oldId, newId) {
  let ledger = {}
  try {
    const stored = await chrome.storage.session.get(OPENED_KEY)
    ledger = stored && stored[OPENED_KEY] ? stored[OPENED_KEY] : {}
  } catch (_err) {
    return
  }
  if (!(String(oldId) in ledger)) return
  ledger[String(newId)] = ledger[String(oldId)]
  delete ledger[String(oldId)]
  await writeOpenedLedger(ledger)
}

async function forgetOpened(tabIds) {
  let ledger = {}
  try {
    const stored = await chrome.storage.session.get(OPENED_KEY)
    ledger = stored && stored[OPENED_KEY] ? stored[OPENED_KEY] : {}
  } catch (_err) {
    return
  }
  for (const id of tabIds) delete ledger[String(id)]
  await writeOpenedLedger(ledger)
}

async function click(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)
  const selector = await requireSelector(tabId, args)
  const trusted = args && args.trusted === true

  if (!trusted) {
    const result = await runInPage(tabId, inject.pageClick, {
      selector,
      scrollIntoView: !(args && args.scrollIntoView === false),
    })
    return { ...assertPageOk(result, 'click'), tier: 1, trusted: false }
  }

  // Tier 2. The geometry still comes from tier 1 because CDP takes viewport
  // coordinates and the page is the only thing that knows where the element is.
  if (!debuggerAvailable()) throw unsupported('A trusted click was requested.')
  const rect = assertPageOk(await runInPage(tabId, inject.pageRect, { selector }), 'click rect')

  await withDebugger(tabId, async () => {
    const base = { x: rect.cx, y: rect.cy, button: 'left', clickCount: 1 }
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.cx, y: rect.cy, button: 'none', buttons: 0 })
    await cdp(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 })
    await cdp(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 })
  })

  return { ok: true, selector, tier: 2, trusted: true, x: Math.round(rect.cx), y: Math.round(rect.cy), tag: rect.tag }
}

/**
 * The password guard, checked before a fill or a key press types anything.
 *
 * The page says what the field is (inject.pageFieldKind); the contract's
 * secretFieldVerdict decides, with the grant the BROKER wrote from the
 * session's account-word receipt (it strips any grant a caller sent). A
 * password or one-time-code field with no grant for this site is refused with
 * E_SECRET_FIELD. A probe that cannot find the element fails the call here, so
 * the guard can never be skipped by an element that appears a moment later.
 * The site is the document the probe ran in, not the tab address read before
 * it, so a redirect in between is judged as the page it landed on.
 *
 * A trusted key types into whatever has focus when it lands, and focus moves,
 * so the trusted paths check again before every key (guardFocus). `shallow`
 * is for untrusted key events, which are sent to the top document's focused
 * element and can never type, inside a frame or anywhere else.
 *
 * @returns {{receipt?: string}} the receipt's file name when it let a secret field through
 */
async function guardSecretField(tabId, tab, selector, args, { shallow = false, seq = null } = {}) {
  const probe =
    selector || shallow
      ? assertPageOk(await runInPage(tabId, inject.pageFieldKind, { selector, shallow }), 'field check')
      : await probeFocusedField(tabId)
  const url = typeof probe.url === 'string' && probe.url ? probe.url : tab.url || tab.pendingUrl || ''
  const verdict = secretFieldVerdict({
    field: probe.field,
    grant: args && args.accountWordGrant ? args.accountWordGrant : null,
    url,
  })
  if (!verdict.allowed) throw new OpError(ERR.SECRET_FIELD, verdict.message)
  if (seq) {
    // Once a sequence has typed into a granted secret field, the rest of it
    // stays on that site: a frame or a page script that takes focus elsewhere
    // would otherwise receive the rest of the password as ordinary text.
    const host = hostOf(url)
    if (seq.site && host !== seq.site) {
      throw new OpError(
        ERR.SECRET_FIELD,
        `The keys after a password stay on the site its recorded yes names (${seq.site}); focus moved to ${host || 'a page with no host'}, so the bridge stopped.`
      )
    }
    if (verdict.secret && !seq.site) seq.site = host
  }
  return verdict.secret ? { receipt: verdict.receipt } : {}
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname
  } catch (_err) {
    return ''
  }
}

/**
 * What the next trusted key lands in: the focused element, followed into
 * another site's frame by asking every frame (the extension may script all of
 * them) and taking the one that holds focus and is not itself a frame's host.
 * That frame's own address judges the grant. A frame that answers nothing (a
 * sandbox, a browser page) stays opaque, which the contract refuses.
 */
async function probeFocusedField(tabId) {
  const top = assertPageOk(await runInPage(tabId, inject.pageFieldKind, { selector: null }), 'field check')
  if (!top.field || top.field.frame !== true) return top
  let frames = []
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'ISOLATED',
      func: inject.pageFieldKind,
      args: [{ selector: null }],
    })
  } catch (_err) {
    frames = []
  }
  // A same-site frame nested in the focused one is walked into by its parent
  // too, so the same field can come back twice: it is one field.
  const inner = new Map()
  for (const f of Array.isArray(frames) ? frames : []) {
    const r = f && f.frameId !== 0 ? f.result : null
    if (r && r.ok === true && r.focused === true && r.field && r.field.frame !== true) {
      inner.set(JSON.stringify([r.url, r.field]), r)
    }
  }
  return inner.size === 1 ? [...inner.values()][0] : top
}

/** How long a check waits for a page the previous key sent navigating. */
const FOCUS_CHECK_TRIES = 8
const FOCUS_CHECK_WAIT_MS = 250
/** After an Enter, how long before the tab is asked whether it started loading. */
const ENTER_SETTLE_MS = 150
/** A key-by-key operation stops this long before its deadline. */
const DEADLINE_MARGIN_MS = 500

/**
 * After an Enter the page being left is still readable, with its old field
 * focused, until the navigation commits: wait for the tab to stop loading, so
 * the check judges the page the next key will reach. A tab still loading after
 * the wait stops the sequence rather than type into a page nobody has seen.
 */
async function settleAfterEnter(tabId, seq) {
  await sleep(ENTER_SETTLE_MS)
  for (let attempt = 0; attempt < FOCUS_CHECK_TRIES; attempt++) {
    const now = await getTab(tabId)
    if (!now || now.status !== 'loading') return
    await sleep(FOCUS_CHECK_WAIT_MS)
  }
  throw new OpError(
    ERR.TIMEOUT,
    `Stopped after ${seq.sent} ${seq.unit || 'key(s)'}: the page was still loading after an Enter, so the field the next key would land in could not be checked.`,
    { sent: seq.sent }
  )
}

/**
 * Check the FOCUSED element, where the next trusted key lands, and fold a
 * receipt it needed into `secret`. Run after focusing a selector (an element
 * that cannot take focus leaves it on the field that had it) and before every
 * key after the first: Tab and Enter move focus, and so do page scripts on a
 * plain character (auto-advance) or a moment after an Enter. One probe a key
 * is the price; a key list is short and a typed value is capped.
 *
 * After an Enter it waits for the navigation (settleAfterEnter); a page that
 * cannot be read for a moment is retried (about two seconds) rather than typed
 * into unseen, and a page that never answers stops the sequence. The sequence
 * also stops at its deadline, so it never types on after the caller was told it
 * timed out. Every refusal says how many keys were already sent, never which
 * ones, and never quotes the browser's error, which can carry the page address:
 * a typed value is not repeated into an error.
 *
 * `seq` is the sequence's state: `sent` (keys sent so far), `enter` (the last
 * key was an Enter), `site` (the site of a granted secret field, once typed into).
 */
async function guardFocus(tabId, tab, args, secret, seq) {
  const stamp = (err) => {
    if (err instanceof OpError && seq.sent > 0) err.data = { ...(err.data || {}), sent: seq.sent }
    return err
  }
  if (args && Number.isFinite(args.deadlineAt) && Date.now() >= args.deadlineAt - DEADLINE_MARGIN_MS) {
    throw new OpError(ERR.TIMEOUT, `Stopped after ${seq.sent} ${seq.unit || 'key(s)'}: the operation's time ran out before the next key.`, {
      sent: seq.sent,
    })
  }
  if (seq.enter) {
    seq.enter = false
    await settleAfterEnter(tabId, seq)
  }
  let last = null
  for (let attempt = 0; attempt < FOCUS_CHECK_TRIES; attempt++) {
    if (attempt > 0) await sleep(FOCUS_CHECK_WAIT_MS)
    try {
      Object.assign(secret, await guardSecretField(tabId, tab, null, args, { seq }))
      return
    } catch (err) {
      if (!(err instanceof OpError) || err.code === ERR.SECRET_FIELD || err.code === ERR.TAB_GONE) throw stamp(err)
      last = err
    }
  }
  throw new OpError(
    last.code,
    `Stopped after ${seq.sent} ${seq.unit || 'key(s)'}: the page changed and the field the next key would land in could not be checked (${last.code}).`,
    { sent: seq.sent }
  )
}

async function fill(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)
  const mode = String((args && args.mode) || 'set').toLowerCase()
  if (mode === RICH_TEXT.MODE) return fillRich(args || {}, tabId, tab)
  const selector = await requireSelector(tabId, args)
  const value = args && args.value !== undefined ? args.value : ''
  const seq = { sent: 0, enter: false, site: null }
  const secret = await guardSecretField(tabId, tab, selector, args, { seq })

  if (mode === 'set') {
    const result = await runInPage(tabId, inject.pageFill, {
      selector,
      value,
      blurAfter: !!(args && args.blurAfter),
    })
    const filled = { ...assertPageOk(result, 'fill'), tier: 1, mode: 'set', ...secret }
    // The page function knows a password box by its type alone; the guard's
    // verdict also knows one that is showing its text.
    return 'receipt' in secret ? { ...filled, value: null, masked: true } : filled
  }

  if (mode !== 'type') throw new OpError(ERR.BAD_REQUEST, `Unknown mode "${mode}". Use "set", "type" or "${RICH_TEXT.MODE}".`)

  // Mode "type" exists for consoles that only enable Save on real keystrokes.
  // Nothing below tier 2 can produce a trusted key event.
  const text = String(value)
  if (text.length > TYPE_MAX_CHARS) {
    throw new OpError(
      ERR.BAD_REQUEST,
      `Mode "type" sends one key event per character and is capped at ${TYPE_MAX_CHARS}; this value is ${text.length}. Use mode "set".`
    )
  }
  if (!debuggerAvailable()) throw unsupported('Mode "type" was requested.')

  const focus = assertPageOk(await runInPage(tabId, inject.pageFocusSelect, { selector, select: true }), 'fill focus')
  await guardFocus(tabId, tab, args, secret, seq)

  await withDebugger(tabId, async () => {
    for (const ch of Array.from(text)) {
      if (seq.sent > 0) await guardFocus(tabId, tab, args, secret, seq)
      seq.sent += 1
      seq.enter = ch === '\n'
      if (ch === '\n') {
        await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        continue
      }
      // keyDown carrying `text` emits the character event itself; sending a
      // separate 'char' as well would insert every character twice.
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch })
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch })
    }
  })

  return { ok: true, selector, tier: 2, mode: 'type', typed: text.length, focused: focus.focused, tag: focus.tag, ...secret }
}

/** Fill mode "html": how long an editor gets to show what it did with an insert. */
const RICH_PLACE_WAIT_MS = 250
const RICH_POLL_MS = 150
const RICH_STABLE_MS = 450
const RICH_QUIET_DEFAULT_MS = 1_500
const RICH_MAX_MS = 10_000

/**
 * Fill mode "html": formatted content into a rich text editor, the way a
 * person's paste would put it there, and what the editor kept.
 *
 * The caller's HTML is reduced to the contract's allowlist HERE, before
 * anything reaches the page (sanitizeRichHtml), so the page only ever receives
 * markup this extension wrote. The target is probed first and judged by the
 * password guard with NO grant, whatever the call carried: formatted text
 * never goes into a password or one-time-code field. A target that is not an
 * editable region is refused; browser_fill's "set" is the way for an input.
 *
 * Each method places the caret, waits for the editor to read the selection,
 * inserts, then reads the editor's counts until they stop changing (or, when
 * nothing changes, for the quiet window). "auto" tries RICH_TEXT.AUTO_ORDER and
 * stops at the first method the page took (a cancelled paste, an execCommand
 * that acted) or that changed the editor, formatted or not: moving on after
 * one would insert the content twice. No method starts after the deadline. The
 * answer says which method landed, whether the formatting was kept, and the
 * counts expected, kept and added, so the caller verifies without a second read.
 */
async function fillRich(args, tabId, tab) {
  const method = typeof args.method === 'string' && args.method ? args.method : 'auto'
  if (!RICH_TEXT.METHODS.includes(method)) {
    throw new OpError(ERR.BAD_REQUEST, `Unknown method "${method}". Use one of: ${RICH_TEXT.METHODS.join(', ')}.`)
  }
  const at = typeof args.at === 'string' && args.at ? args.at : 'selection'
  if (!RICH_TEXT.AT.includes(at)) {
    throw new OpError(ERR.BAD_REQUEST, `Unknown position "${at}". Use one of: ${RICH_TEXT.AT.join(', ')}.`)
  }
  if (typeof args.html !== 'string' || !args.html.trim()) {
    throw new OpError(ERR.BAD_REQUEST, '"html" is required: the formatted content to insert.')
  }
  const clean = sanitizeRichHtml(args.html)
  if (!clean.ok) {
    throw new OpError(
      ERR.BAD_REQUEST,
      clean.reason === 'too_large' ? `"html" is over ${RICH_TEXT.MAX_HTML_CHARS} characters.` : `"html" was refused (${clean.reason}).`
    )
  }
  if (!clean.counts.chars) {
    throw new OpError(ERR.BAD_REQUEST, 'Nothing is left to insert: the HTML holds no text once reduced to the formatting tags the bridge keeps.')
  }
  const text = typeof args.text === 'string' && args.text.trim() ? args.text : clean.text
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  if (method === 'insertText') richLinesFit(lines.length, args.deadlineAt, true)
  const frame = typeof args.frame === 'string' && args.frame.trim() ? args.frame.trim() : null
  const hasSelector = typeof args.selector === 'string' && args.selector.trim()
  const hasRef = typeof args.ref === 'string' && args.ref.trim()
  if (frame && hasRef && !hasSelector) {
    throw new OpError(ERR.BAD_REQUEST, 'A ref names an element of the top document. Inside a frame, name the target with "selector".')
  }
  const selector = hasSelector || hasRef ? (frame ? args.selector.trim() : await requireSelector(tabId, args)) : null
  const quietMs = clampInt(args.waitMs, 200, RICH_MAX_MS, RICH_QUIET_DEFAULT_MS)
  const base = { selector, frame, at }

  const probe = assertPageOk(await runInPage(tabId, inject.pageRichText, { ...base, phase: 'probe' }), 'insert check')
  const verdict = secretFieldVerdict({ field: probe.field, grant: null, url: probe.url || tab.url || tab.pendingUrl || '' })
  if (!verdict.allowed) throw new OpError(ERR.SECRET_FIELD, verdict.message)
  if (!probe.editable) {
    throw new OpError(
      ERR.BAD_REQUEST,
      `The target is not an editable region (a contenteditable editor)${selector ? ` (${selector})` : ''}. Use browser_fill for an input or a textarea, or name the editor's element.`
    )
  }

  const order = method === 'auto' ? RICH_TEXT.AUTO_ORDER : [method]
  const started = Date.now()
  const deadline = Number.isFinite(args.deadlineAt) ? args.deadlineAt - DEADLINE_MARGIN_MS : Infinity
  const tried = []
  let last = null
  for (const m of order) {
    // Never start a method after the caller was told the operation timed out.
    if (Date.now() >= deadline) {
      throw new OpError(ERR.TIMEOUT, `The insert's time ran out before method "${m}"; nothing more was written.`, { tried })
    }
    if (m === 'insertText' && !debuggerAvailable()) {
      if (method !== 'auto') throw unsupported('Method "insertText" was requested.')
      tried.push({ method: m, landed: false, formatted: false, skipped: 'chrome.debugger is unavailable' })
      break
    }
    if (m === 'insertText' && method === 'auto') {
      const fits = richLinesFit(lines.length, args.deadlineAt, false)
      if (fits) {
        tried.push({ method: m, landed: false, formatted: false, skipped: fits })
        break
      }
    }
    const t0 = Date.now()
    const placed = assertPageOk(await runInPage(tabId, inject.pageRichText, { ...base, phase: 'place' }), 'insert caret')
    await sleep(RICH_PLACE_WAIT_MS)
    let first = null
    let claimed = false
    if (m === 'insertText') {
      await insertPlainLines(tabId, tab, args, lines, base)
    } else {
      const wrote = await runInPage(tabId, inject.pageRichText, { ...base, phase: 'write', method: m, html: clean.html, text })
      if (wrote && wrote.ok === false && wrote.reason === 'focus_left_editor') {
        throw new OpError(
          ERR.EXT_ERROR,
          `Nothing was written by "${m}": focus or the selection left the editor between placing the caret and the write (${wrote.why}). Click nothing else in the tab and retry.`,
          { tried }
        )
      }
      assertPageOk(wrote, 'insert')
      first = wrote.after || null
      // The page took it: an editor cancelled the paste to handle it, or
      // execCommand acted. No further method runs after that, whatever the
      // counts say, so the content never goes in twice.
      claimed = Boolean(wrote.pasteTaken || wrote.beforeInputTaken || wrote.execCommand)
    }
    const after = await settleRich(tabId, base, placed.before, first, claimed ? RICH_MAX_MS : quietMs, deadline)
    const v = richVerdict(clean.counts, placed.before, after, at === 'replace' ? placed.target : null)
    last = { method: m, after, v }
    tried.push({ method: m, landed: v.landed, formatted: v.formatted, claimed, ms: Date.now() - t0 })
    if (v.landed || claimed) break
  }

  const landed = Boolean(last && last.v.landed)
  return {
    ok: true,
    mode: RICH_TEXT.MODE,
    tier: landed && last.method === 'insertText' ? 2 : 1,
    method: landed ? last.method : null,
    landed,
    formatted: Boolean(last && last.v.formatted),
    family: probe.family || null,
    selector,
    frame,
    at,
    tried,
    expected: clean.counts,
    dropped: clean.dropped,
    kept: last ? last.after : null,
    added: last ? last.v.added : null,
    ms: Date.now() - started,
  }
}

/**
 * Read the editor's counts until they settle: a change, then no further change
 * for RICH_STABLE_MS; or no change at all for the quiet window, which is an
 * editor that ignored the insert. The wait runs here, on the service worker's
 * clock, because a background tab's own timers fire at most once a second.
 */
async function settleRich(tabId, base, before, first, quietMs, deadline = Infinity) {
  const key = (c) => JSON.stringify(c || null)
  const start = Date.now()
  let last = first
  let changedAt = first && key(first) !== key(before) ? start : null
  if (!last) {
    last = assertPageOk(await runInPage(tabId, inject.pageRichText, { ...base, phase: 'count' }), 'insert read-back').after
    if (key(last) !== key(before)) changedAt = Date.now()
  }
  while (Date.now() - start < RICH_MAX_MS && Date.now() < deadline) {
    if (changedAt === null && Date.now() - start >= quietMs) break
    if (changedAt !== null && Date.now() - changedAt >= RICH_STABLE_MS) break
    await sleep(RICH_POLL_MS)
    const now = assertPageOk(await runInPage(tabId, inject.pageRichText, { ...base, phase: 'count' }), 'insert read-back').after
    if (key(now) !== key(last)) {
      last = now
      changedAt = Date.now()
    }
  }
  return last
}

/**
 * The "insertText" method: the plain text through CDP Input.insertText, one
 * line at a time with an Enter between, each a trusted input event. The
 * focused field is checked before every line and every Enter, with no grant,
 * as mode "type" checks before every key: focus can move while text goes in.
 */
async function insertPlainLines(tabId, tab, args, lines, base) {
  const guarded = { ...args, accountWordGrant: null }
  const seq = { sent: 0, enter: false, site: null, unit: 'line(s) and Enter(s)' }
  const secret = {}
  // Before every trusted line and Enter: the focused field is no secret field
  // (guardFocus), and focus is still in THIS editor, since a trusted Enter on
  // a dialog's default button or a chat box would press it or send a line.
  const check = async () => {
    await guardFocus(tabId, tab, guarded, secret, seq)
    const here = assertPageOk(await runInPage(tabId, inject.pageRichText, { ...base, phase: 'focus' }), 'insert focus check')
    if (!here.inside) {
      throw new OpError(
        ERR.EXT_ERROR,
        `Stopped after ${seq.sent} ${seq.unit}: focus is not in the editor (${here.why}), so the next trusted key would land elsewhere.`,
        { sent: seq.sent }
      )
    }
  }
  await check()
  await withDebugger(tabId, async () => {
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        if (seq.sent > 0) await check()
        seq.sent += 1
        seq.enter = true
        // keyDown carrying '\r' is what makes an editor start a new paragraph
        // (a rawKeyDown alone sends no character), as a person's Enter does.
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
        await cdp(tabId, 'Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' })
        await cdp(tabId, 'Input.dispatchKeyEvent', { ...enter, type: 'keyUp' })
      }
      if (!lines[i]) continue
      if (seq.sent > 0) await check()
      seq.sent += 1
      seq.enter = false
      await cdp(tabId, 'Input.insertText', { text: lines[i] })
    }
  })
}

/**
 * Whether "insertText" can finish `count` lines before the deadline: null when
 * it can, else why not. `strict` (the method named outright) throws instead.
 * A typing run that cannot finish never starts, so it never leaves half a
 * document behind.
 */
function richLinesFit(count, deadlineAt, strict) {
  let why = null
  let code = ERR.BAD_REQUEST
  if (count > RICH_TEXT.MAX_TEXT_LINES) {
    why = `the plain text has ${count} lines; "insertText" takes at most ${RICH_TEXT.MAX_TEXT_LINES}`
  } else if (Number.isFinite(deadlineAt) && deadlineAt - DEADLINE_MARGIN_MS - Date.now() < count * RICH_TEXT.LINE_MS) {
    why = `${count} lines need about ${Math.ceil((count * RICH_TEXT.LINE_MS) / 1000)} s and less is left before the deadline`
    code = ERR.TIMEOUT
  }
  if (why && strict) throw new OpError(code, `Nothing was typed: ${why}.`)
  return why
}

/**
 * The guarded upload's last step: put files into a page's file input.
 *
 * Every rail is the broker's and has passed before this runs: the profile is
 * armed, the files were read from the one upload folder, and the audit log can
 * take the line. What arrives is bytes under bare names, never a path, so this
 * cannot read a file from the disk and does not try. Main frame only, on a page
 * the bridge may script, like every other tier 1 operation.
 */
async function uploadFile(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)
  const selector = await requireSelector(tabId, args)
  const files = Array.isArray(args && args.files) ? args.files : []
  const usable = (f) => f && typeof f.name === 'string' && f.name && typeof f.data === 'string'
  if (files.length === 0 || !files.every(usable)) {
    throw new OpError(
      ERR.BAD_REQUEST,
      'An upload arrives carrying the files the broker read from the upload folder; this one carried none it could use.'
    )
  }
  const result = await runInPage(tabId, inject.pageSetFiles, { selector, files })
  return { ...assertPageOk(result, 'upload'), tier: 1 }
}

async function pressKeys(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)

  const keys = args ? args.keys : null
  if (!keys || (Array.isArray(keys) && keys.length === 0)) {
    throw new OpError(ERR.BAD_REQUEST, '"keys" is required, as a string ("Control+a") or an array of them.')
  }
  const list = Array.isArray(keys) ? keys.map(String) : String(keys).trim().split(/\s+/).filter(Boolean)

  let selector = null
  if (args && (args.ref || args.selector)) selector = await requireSelector(tabId, args)
  const trusted = Boolean(args && args.trusted === true)
  const seq = { sent: 0, enter: false, site: null }
  const secret = await guardSecretField(tabId, tab, selector, args, { shallow: !trusted, seq })

  if (!trusted) {
    const result = await runInPage(tabId, inject.pagePressKeys, { selector, keys: list })
    return { ...assertPageOk(result, 'pressKeys'), tier: 1, trusted: false, ...secret }
  }

  if (!debuggerAvailable()) throw unsupported('Trusted key events were requested.')
  if (selector) {
    await runInPage(tabId, inject.pageFocusSelect, { selector, select: false })
    await guardFocus(tabId, tab, args, secret, seq)
  }

  const VK = {
    enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    tab: { key: 'Tab', code: 'Tab', vk: 9 },
    escape: { key: 'Escape', code: 'Escape', vk: 27 },
    esc: { key: 'Escape', code: 'Escape', vk: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    delete: { key: 'Delete', code: 'Delete', vk: 46 },
    space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    home: { key: 'Home', code: 'Home', vk: 36 },
    end: { key: 'End', code: 'End', vk: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  }
  // CDP modifier bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8.
  const MOD = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, shift: 8 }

  const dispatched = []
  await withDebugger(tabId, async () => {
    for (const spec of list) {
      if (seq.sent > 0) await guardFocus(tabId, tab, args, secret, seq)
      let modifiers = 0
      let base = ''
      for (const part of String(spec).split('+').map((s) => s.trim()).filter(Boolean)) {
        const bit = MOD[part.toLowerCase()]
        if (bit) modifiers |= bit
        else base = part
      }
      const named = VK[base.toLowerCase()]
      const key = named ? named.key : base
      const code = named ? named.code : base.length === 1 && /[a-z]/i.test(base) ? 'Key' + base.toUpperCase() : base
      const vk = named ? named.vk : base.length === 1 ? base.toUpperCase().charCodeAt(0) : 0
      const text = named ? named.text : base.length === 1 && modifiers === 0 ? base : undefined

      const down = { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers }
      if (text) down.text = text
      await cdp(tabId, 'Input.dispatchKeyEvent', down)
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers })
      dispatched.push(spec)
      seq.sent += 1
      seq.enter = key === 'Enter'
    }
  })

  return { ok: true, tier: 2, trusted: true, dispatched, ...secret }
}

async function waitFor(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)

  const selector = args && typeof args.selector === 'string' ? args.selector : null
  const text = args && typeof args.text === 'string' ? args.text : null
  if (!selector && !text) throw new OpError(ERR.BAD_REQUEST, 'waitFor needs either "selector" or "text".')

  const timeoutMs = clampInt(args && args.timeoutMs, 100, TIMING.OP_TIMEOUT_MAX, 10_000)
  const pollMs = clampInt(args && args.pollMs, 50, 2_000, 250)
  const started = Date.now()
  const deadline = started + timeoutMs
  let polls = 0
  let last = null

  for (;;) {
    polls += 1
    try {
      last = await runInPage(tabId, inject.pageWaitCheck, {
        selector,
        text,
        visible: !(args && args.visible === false),
      })
      if (last && last.found) {
        return { ok: true, found: true, waitedMs: Date.now() - started, polls, ...last }
      }
    } catch (err) {
      // A navigation mid-wait tears down the injected context. That is a normal
      // thing to be waiting THROUGH, so it is not a failure until the deadline.
      if (err instanceof OpError && err.code === ERR.TAB_GONE) throw err
      last = { found: false, transient: err instanceof Error ? err.message : String(err) }
    }
    if (Date.now() + pollMs >= deadline) break
    await sleep(pollMs)
  }

  return {
    ok: false,
    found: false,
    waitedMs: Date.now() - started,
    polls,
    timedOut: true,
    matcher: selector ? { selector } : { text },
    last,
  }
}

/* -------------------------------------------------------------------------- */
/* Screenshots                                                                 */
/* -------------------------------------------------------------------------- */

async function screenshot(args) {
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)

  const fullPage = !!(args && args.fullPage)
  const maxWidth = clampInt(args && args.maxWidth, 200, 4096, null)

  let source = null
  let degraded = null

  if (fullPage || !tab.active) {
    if (debuggerAvailable()) {
      try {
        source = await captureViaDebugger(tabId, { fullPage })
      } catch (err) {
        // Falling back beats failing: a viewport shot of the right page is
        // worth more than a typed error about the page being in the background.
        degraded = err instanceof OpError ? err.message : String(err)
      }
    } else {
      degraded = 'chrome.debugger is unavailable.'
    }
  }

  if (!source) {
    source = await captureVisible(tabId, tab)
  }

  const encoded = await encodeWithinBudget(source.bytes, source.mime, maxWidth)
  return {
    ok: true,
    [RAW_TAB_ID_FIELD]: tabId,
    url: tab.url ? originOf(tab.url) : null,
    title: tab.title || '',
    via: source.via,
    fullPage: source.fullPage,
    degraded,
    ...encoded,
  }
}

/**
 * Tier 1 capture. captureVisibleTab takes a WINDOW id, not a tab id, and only
 * ever captures that window's ACTIVE tab - so the tab has to be activated
 * first or the image is silently of the wrong page.
 */
async function captureVisible(tabId, tab) {
  let activated = false
  if (!tab.active) {
    await activateTab({ tabId })
    activated = true
    await sleep(120) // one paint after the switch
  }
  await respectCaptureRate()
  let dataUrl
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
  } catch (err) {
    throw new OpError(ERR.EXT_ERROR, `captureVisibleTab failed: ${err && err.message ? err.message : String(err)}`)
  }
  if (typeof dataUrl !== 'string' || dataUrl.indexOf(',') < 0) {
    throw new OpError(ERR.EXT_ERROR, 'captureVisibleTab returned no image.')
  }
  return {
    bytes: base64ToBytes(dataUrl.slice(dataUrl.indexOf(',') + 1)),
    mime: 'image/png',
    via: activated ? 'captureVisibleTab (tab activated)' : 'captureVisibleTab',
    fullPage: false,
  }
}

async function respectCaptureRate() {
  let last = 0
  try {
    const bag = await chrome.storage.session.get(CAPTURE_AT_KEY)
    last = (bag && bag[CAPTURE_AT_KEY]) || 0
  } catch (_err) {
    /* ignore */
  }
  const wait = CAPTURE_MIN_GAP_MS - (Date.now() - last)
  if (wait > 0) await sleep(wait)
  try {
    await chrome.storage.session.set({ [CAPTURE_AT_KEY]: Date.now() })
  } catch (_err) {
    /* ignore */
  }
}

/** Tier 2 capture: full page, or a tab we would rather not disturb. */
async function captureViaDebugger(tabId, { fullPage }) {
  return withDebugger(tabId, async () => {
    await cdp(tabId, 'Page.enable')
    // A background tab may not be compositing frames, so the capture can come
    // back blank without this.
    await cdp(tabId, 'Page.bringToFront')

    const params = { format: 'png', captureBeyondViewport: true }
    if (fullPage) {
      const metrics = await cdp(tabId, 'Page.getLayoutMetrics')
      const size = (metrics && (metrics.cssContentSize || metrics.contentSize)) || null
      if (size) {
        params.clip = {
          x: 0,
          y: 0,
          width: Math.ceil(size.width),
          // Chromium refuses a texture taller than 16384px; asking for more
          // returns an error rather than a truncated image.
          height: Math.min(Math.ceil(size.height), 16_384),
          scale: 1,
        }
      }
    }

    const shot = await cdp(tabId, 'Page.captureScreenshot', params)
    if (!shot || typeof shot.data !== 'string') {
      throw new OpError(ERR.EXT_ERROR, 'Page.captureScreenshot returned no data.')
    }
    return {
      bytes: base64ToBytes(shot.data),
      mime: 'image/png',
      via: fullPage ? 'CDP Page.captureScreenshot (full page)' : 'CDP Page.captureScreenshot',
      fullPage: !!fullPage,
    }
  })
}

/**
 * The budget loop from DESIGN.md section 9: quality 0.72, then 0.60, then 0.50,
 * then halve the width. At most four attempts, and whatever it lands on is
 * returned with its real numbers so the MCP server can report them and the
 * model can adapt its next request.
 *
 * Re-encoding happens here in the service worker using OffscreenCanvas, which
 * is available in a worker context. DESIGN.md section 11 notes an offscreen
 * DOCUMENT under reasons:['BLOBS'] as the eventual home for this pixel work, to
 * keep it off the worker's request budget; that is an optimization, not a
 * correctness requirement, and it would need an extra permission and an extra
 * file this component does not own.
 */
async function encodeWithinBudget(bytes, mime, maxWidth) {
  const blob = new Blob([bytes], { type: mime })
  let bitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch (err) {
    throw new OpError(ERR.EXT_ERROR, `Could not decode the capture: ${err && err.message ? err.message : String(err)}`)
  }

  // Read the source dimensions BEFORE closing: an ImageBitmap reports 0 for
  // both once close() has released it.
  const sourceWidth = bitmap.width
  const sourceHeight = bitmap.height
  const baseWidth = maxWidth ? Math.min(maxWidth, sourceWidth) : sourceWidth
  let best = null
  let attempts = 0

  try {
    for (const step of SHOT_PLAN) {
      attempts += 1
      const width = Math.max(200, Math.round(baseWidth * step.scale))
      best = await encodeJpeg(bitmap, width, step.quality)
      if (best.b64.length <= SHOT_BUDGET_B64_CHARS) break
    }
  } finally {
    if (typeof bitmap.close === 'function') bitmap.close()
  }

  return {
    b64: best.b64,
    mime: 'image/jpeg',
    width: best.width,
    height: best.height,
    bytes: best.bytes,
    b64Chars: best.b64.length,
    attempts,
    budget: SHOT_BUDGET_B64_CHARS,
    overBudget: best.b64.length > SHOT_BUDGET_B64_CHARS,
    sourceWidth,
    sourceHeight,
  }
}

async function encodeJpeg(bitmap, targetWidth, quality) {
  const scale = targetWidth / bitmap.width
  const w = Math.max(1, Math.round(bitmap.width * scale))
  const h = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, w, h)
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality })
  const buf = new Uint8Array(await out.arrayBuffer())
  return { b64: bytesToBase64(buf), width: w, height: h, bytes: buf.length }
}

function base64ToBytes(b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes) {
  // Chunked because String.fromCharCode.apply blows the argument limit on
  // anything the size of a screenshot.
  let s = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  return btoa(s)
}

/* -------------------------------------------------------------------------- */
/* Armed tier and housekeeping                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Arbitrary JS in an authenticated session. Two paths, tried in order:
 *
 *   1. MAIN-world executeScript. The injected wrapper itself is compiled by the
 *      extension and bypasses the page CSP, but the STRING it evaluates does
 *      not: `new Function(src)` runs in the page realm, so a page whose
 *      script-src omits unsafe-eval throws an EvalError. Most pages allow it,
 *      and it needs no debugger.
 *   2. CDP Runtime.evaluate, which the page CSP does not govern. This is the
 *      path that works on a locked-down console, and it is why evalJs is
 *      reachable at all when tier 1 is refused.
 *
 * Arming is the broker's gate, not this module's.
 *
 * What a password box holds is taken out of the answer, and out of an error's
 * words, on both paths. The boxes are read before the expression runs (it may
 * empty one) and after it (it may fill one). An expression that rebuilds the
 * value in another form (reversed, split into letters) is not caught: this
 * closes the read nobody meant, and arming stays the gate for the rest.
 */
async function evalJs(args) {
  const expression = args ? args.expression : null
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new OpError(ERR.BAD_REQUEST, '"expression" is required.')
  }
  const tabId = await requireTabId(args)
  const tab = await getTab(tabId)
  assertNotRestricted(tab)
  const world = String((args && args.world) || 'MAIN').toUpperCase() === 'ISOLATED' ? 'ISOLATED' : 'MAIN'

  const secrets = new Set(await passwordBoxValues(tabId))
  const hide = async (answer) => {
    // The expression may have navigated or closed the tab: then what was read before it stands.
    for (const v of await passwordBoxValues(tabId).catch(() => [])) secrets.add(v)
    return hideSecrets(answer, secrets)
  }

  let pageThrew = null
  let mainWorldFailure = null
  try {
    const r = await runInPage(tabId, inject.pageEval, { source: expression }, { world })
    if (r && r.ok) return { ok: true, value: await hide(r.value), type: r.type, via: 'scripting', world, tier: 1 }
    if (r && r.reason === 'threw') pageThrew = r.error
    else mainWorldFailure = (r && r.error) || 'the page CSP blocked eval in the MAIN world'
  } catch (err) {
    // A page that cannot be scripted at all, or a tab that vanished, is the
    // answer - escalating to CDP would not change either outcome.
    if (err instanceof OpError && (err.code === ERR.RESTRICTED_URL || err.code === ERR.TAB_GONE)) throw err
    mainWorldFailure = err && err.message ? err.message : String(err)
  }

  // The expression ran and threw. That is the caller's result, not a reason to
  // escalate: running it again through CDP would throw exactly the same way.
  if (pageThrew) throw new OpError(ERR.EXT_ERROR, `Expression threw: ${await hide(pageThrew)}`)

  if (!debuggerAvailable()) {
    throw unsupported(`Evaluation in the MAIN world failed (${mainWorldFailure}).`)
  }

  const result = await withDebugger(tabId, async () => {
    let r = await cdp(tabId, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r && r.exceptionDetails) {
      const text = r.exceptionDetails.text || ''
      const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || ''
      throw new OpError(ERR.EXT_ERROR, `Expression threw: ${await hide(`${text} ${desc}`)}`.trim())
    }
    if (r && r.result && r.result.value === undefined && r.result.type === 'object') {
      // Not serializable by value; take the description rather than nothing.
      r = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: false, awaitPromise: true })
      return { value: (r.result && r.result.description) || null, type: r.result && r.result.type, serialized: false }
    }
    return { value: r && r.result ? (r.result.value ?? null) : null, type: r && r.result ? r.result.type : 'undefined', serialized: true }
  })

  return { ok: true, ...result, value: await hide(result.value), via: 'cdp', world: 'MAIN', tier: 2, cspFallback: true }
}

/** What the page's password boxes hold, read in the extension's world and never handed to a caller. */
async function passwordBoxValues(tabId) {
  const got = await runInPage(tabId, inject.pageSecretValues, { rules: SECRET_FIELD_RULES })
  return assertPageOk(got, 'password box check').values || []
}

const HIDDEN = '[hidden: password box]'

/**
 * An answer with every spelling of the given values taken out: a value that IS
 * one of them whatever its length, and one of four characters or more wherever
 * it stands inside a longer text (a shorter one is in every page).
 */
function hideSecrets(answer, secrets) {
  if (!secrets.size) return answer
  const inside = new Set()
  for (const v of secrets) {
    if (v.length < 4) continue
    const html = v.replace(/&/g, '&amp;')
    for (const form of [v, html, html.replace(/"/g, '&quot;'), html.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      html.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), JSON.stringify(v).slice(1, -1)]) inside.add(form)
    const json = JSON.stringify(v).slice(1, -1)
    const hex = (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
    inside.add(json.replace(/[<>&']/g, hex)).add(json.replace(/[<>&']/g, (c) => '\\u' + hex(c).slice(2).toUpperCase()))
    try {
      inside.add(encodeURIComponent(v)).add(new URLSearchParams([['', v]]).toString().slice(1))
    } catch (_e) {
      /* a lone surrogate has no encoded form */
    }
  }
  // The longest first, so one box's value inside another's leaves no tail behind.
  const forms = [...inside].sort((a, b) => b.length - a.length)
  const CUT = '...[truncated]' // pageEval's own mark on a text it cut short, which can end inside a value
  const half = (s) => {
    if (!s.endsWith(CUT)) return s
    const body = s.slice(0, -CUT.length)
    for (const form of forms) {
      for (let n = form.length - 1; n > 0; n -= 1) {
        if (body.endsWith(form.slice(0, n))) return body.slice(0, -n) + HIDDEN + CUT
      }
    }
    return s
  }
  // Three characters, a card's security code, are hidden inside a text where they stand in quotes.
  const quoted = [...secrets].filter((v) => v.length === 3).map((v) => `"${v}"`)
  const inText = (s) => quoted.reduce((t, q) => t.split(q).join(`"${HIDDEN}"`), forms.reduce((t, form) => t.split(form).join(HIDDEN), s))
  const clean = (v) => {
    if (typeof v === 'number') return String(v).length >= 4 && secrets.has(String(v)) ? HIDDEN : v
    if (typeof v === 'string') return secrets.has(v) ? HIDDEN : half(inText(v))
    if (Array.isArray(v)) return v.map(clean)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), clean(x)]))
    return v
  }
  return clean(answer)
}

/**
 * Store the human label for this profile.
 *
 * The broker owns the authoritative label (it has to, since it arbitrates
 * collisions across many profiles). This copy exists so the popup can name the
 * profile without a round trip, and so a label survives a broker restart in the
 * UI even before the next REGISTER_ACK.
 */
async function setLabel(args) {
  const label = args ? args.label : null
  if (typeof label !== 'string' || !label.trim()) throw new OpError(ERR.BAD_REQUEST, '"label" is required.')
  const clean = label.trim().slice(0, 64)
  await chrome.storage.local.set({ label: clean })
  return { ok: true, label: clean }
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Sort one window, or every window, oldest tab on the left.
 *
 * The planning rule is planWindowSort in the contract; lib/tab-ages.js reads the
 * ages and makes the moves. This only checks the request. `ages` arrives as raw
 * tab id -> epoch ms: the broker turned the caller's handles into ids for this
 * profile and refused any handle that is not this profile's.
 */
async function sortWindow(args) {
  const all = Boolean(args && args.all === true)
  const hasWindow = args && args.window !== undefined && args.window !== null
  if (all && hasWindow) {
    throw new OpError(ERR.BAD_REQUEST, 'Name one window, or ask for all of them, not both.')
  }
  if (!all && !hasWindow) {
    throw new OpError(
      ERR.BAD_REQUEST,
      'Name the window to sort ("window": the windowId browser_list_tabs reports) or sort every window ("all": true).'
    )
  }
  const ages = {}
  const given = args && args.ages && typeof args.ages === 'object' ? args.ages : {}
  for (const [id, at] of Object.entries(given)) {
    const tabId = Number(id)
    const time = Number(at)
    if (Number.isInteger(tabId) && Number.isFinite(time) && time > 0) ages[tabId] = time
  }
  if (all) return sortWindowsByAge({ all: true, ages })

  const windowId = Number(args.window)
  let win = null
  try {
    win = Number.isInteger(windowId) ? await chrome.windows.get(windowId) : null
  } catch (_err) {
    win = null
  }
  if (!win) throw new OpError(ERR.BAD_REQUEST, `There is no window ${args.window} in this profile. browser_list_tabs lists each tab's windowId.`)
  if (win.type !== 'normal') throw new OpError(ERR.BAD_REQUEST, `Window ${windowId} is a ${win.type} window; only normal windows are sorted.`)
  return sortWindowsByAge({ windowId, ages })
}

/**
 * The tab group operations. lib/tab-groups.js does the work and throws a
 * GroupError with a protocol code; the service worker reports only an OpError
 * by its code, so the error is carried across here.
 */
function groupOp(fn) {
  return async (args) => {
    try {
      return await fn(args)
    } catch (err) {
      if (err instanceof tabGroups.GroupError) throw new OpError(err.code, err.message)
      throw err
    }
  }
}

const HANDLERS = Object.freeze({
  [OPS.LIST_TABS]: listTabs,
  [OPS.READ_PAGE]: readPage,
  [OPS.SCREENSHOT]: screenshot,
  [OPS.SCROLL]: scroll,
  [OPS.NAVIGATE]: navigate,
  [OPS.OPEN_TAB]: openTab,
  [OPS.OPEN_OR_FOCUS]: openOrFocus,
  [OPS.CLOSE_TAB]: closeTab,
  [OPS.ACTIVATE_TAB]: activateTab,
  [OPS.DISCARD_TAB]: discardTab,
  [OPS.CLICK]: click,
  [OPS.FILL]: fill,
  [OPS.PRESS_KEYS]: pressKeys,
  [OPS.WAIT_FOR]: waitFor,
  [OPS.EVAL_JS]: evalJs,
  [OPS.UPLOAD_FILE]: uploadFile,
  [OPS.RELOAD_EXTENSION]: reloadExtension,
  [OPS.SORT_WINDOW]: sortWindow,
  // The list says which window was used last, so a caller can gather into it.
  [OPS.LIST_GROUPS]: groupOp(async (args) => ({ ...(await tabGroups.listGroups(args)), lastFocusedWindowId: await lastFocusedNormalWindow() })),
  [OPS.GROUP_TABS]: groupOp(tabGroups.groupTabs),
  [OPS.UPDATE_GROUP]: groupOp(tabGroups.updateGroup),
  [OPS.MOVE_GROUP]: groupOp(tabGroups.moveGroup),
  [OPS.UNGROUP_TABS]: groupOp(tabGroups.ungroupTabs),
  [OPS.GATHER_GROUP]: groupOp(tabGroups.gatherGroup),
  [OPS.SET_LABEL]: setLabel,
})

/** Every op this extension can serve. Used by REGISTER so the broker knows. */
export const SUPPORTED_OPS = Object.freeze(Object.keys(HANDLERS))

export async function runOp(op, args) {
  const handler = HANDLERS[op]
  if (!handler) {
    throw new OpError(
      ERR.UNSUPPORTED,
      `Unknown operation "${op}". This extension serves: ${SUPPORTED_OPS.join(', ')}.`
    )
  }
  return handler(args || {})
}
