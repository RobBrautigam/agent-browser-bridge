/**
 * Protocol contract.
 *
 * Every process in the system imports THIS file for message shapes, operation
 * names and error codes. Nothing invents its own string literal. If a value is
 * not here, it is not part of the protocol.
 *
 * Topology (see docs/DESIGN.md section 2):
 *
 *   extension SW  --native messaging-->  host  --named pipe-->  broker
 *   mcp server    --named pipe-------------------------------->  broker
 *
 * The host is a byte relay and does not interpret messages except HELLO.
 */

export const PROTOCOL_VERSION = 1

/**
 * Product identity comes from bridge.config.json (see shared/config.mjs).
 * PIPE_NAME is the broker's local endpoint - a named pipe on Windows, a Unix
 * socket file elsewhere - and is computed in paths.mjs; it is re-exported here
 * because every client imports it from the contract.
 */
import { PRODUCT_NAME, PRODUCT_TAGLINE, NATIVE_HOST_ID } from './config.mjs'
export { PRODUCT_NAME, PRODUCT_TAGLINE, NATIVE_HOST_ID }
export { PIPE_NAME } from './paths.mjs'

/**
 * Connection roles on the broker's pipe.
 * Enforced as a capability partition (see test/capabilities.test.mjs):
 * an `mcp` connection may issue ops and may never grant arming;
 * a `host` connection may return results and may never issue ops.
 */
export const ROLE = Object.freeze({
  MCP: 'mcp',
  HOST: 'host',
})

/** Message envelope types. */
export const MSG = Object.freeze({
  HELLO: 'hello',
  HELLO_ACK: 'hello_ack',
  REGISTER: 'register',
  REGISTER_ACK: 'register_ack',
  REQ: 'req',
  RES: 'res',
  EVENT: 'event',
  PING: 'ping',
  PONG: 'pong',
  CHUNK: 'chunk',
})

/**
 * Chunking, for the host -> browser direction only.
 *
 * Chromium caps that direction at 1 MiB (MAX_TO_BROWSER_BYTES in framing.mjs)
 * while the reverse direction allows 64 MiB, so only outbound command bodies
 * ever need splitting. The envelope lives HERE rather than in the host and the
 * extension separately: the first build had the two sides disagree on all three
 * field names, and chunked messages were silently dropped.
 *
 * Parts are raw UTF-8 slices of the serialized frame body, NOT base64. Slicing
 * a UTF-8 string by code units can split a multi-byte character, so parts are
 * cut on BYTE boundaries by the helper below and only re-joined as bytes.
 */
export const CHUNK_SLICE_BYTES = 384 * 1024

export function chunk({ id, seq, total, data }) {
  return { v: PROTOCOL_VERSION, type: MSG.CHUNK, id, seq, total, data }
}

/**
 * Split an already-serialized frame body into chunk messages.
 * @param {string} id correlation id shared by every part
 * @param {Buffer} body the UTF-8 bytes of the original message
 */
export function splitIntoChunks(id, body) {
  const total = Math.ceil(body.length / CHUNK_SLICE_BYTES) || 1
  const out = []
  for (let seq = 0; seq < total; seq++) {
    const slice = body.subarray(seq * CHUNK_SLICE_BYTES, (seq + 1) * CHUNK_SLICE_BYTES)
    // base64 so a slice can land mid-character without corrupting anything
    out.push(chunk({ id, seq, total, data: slice.toString('base64') }))
  }
  return out
}

/**
 * Reassemble parts collected by a receiver. Returns the parsed message.
 * Node-side only. The extension mirror implements the same thing with
 * atob + TextDecoder, because Buffer does not exist in a service worker.
 */
export function joinChunks(parts) {
  const buf = Buffer.concat(parts.map((p) => Buffer.from(p, 'base64')))
  return JSON.parse(buf.toString('utf8'))
}

/**
 * Operations the extension can perform. The `tier` decides policy:
 *   read  - always allowed
 *   write - allowed, always audited
 *   armed - refused unless the target profile is currently armed
 *   meta  - broker-local or extension-local housekeeping, never page-touching
 */
export const OPS = Object.freeze({
  LIST_TABS: 'listTabs',
  READ_PAGE: 'readPage',
  SCREENSHOT: 'screenshot',
  SCROLL: 'scroll',
  NAVIGATE: 'navigate',
  OPEN_TAB: 'openTab',
  OPEN_OR_FOCUS: 'openOrFocus',
  CLOSE_TAB: 'closeTab',
  ACTIVATE_TAB: 'activateTab',
  DISCARD_TAB: 'discardTab',
  CLICK: 'click',
  FILL: 'fill',
  PRESS_KEYS: 'pressKeys',
  WAIT_FOR: 'waitFor',
  EVAL_JS: 'evalJs',
  UPLOAD_FILE: 'uploadFile',
  RELOAD_EXTENSION: 'reloadExtension',
  SORT_WINDOW: 'sortWindow',
  LIST_GROUPS: 'listGroups',
  GROUP_TABS: 'groupTabs',
  UPDATE_GROUP: 'updateGroup',
  MOVE_GROUP: 'moveGroup',
  UNGROUP_TABS: 'ungroupTabs',
  GATHER_GROUP: 'gatherGroup',
  SET_LABEL: 'setLabel',
  CLAIM_PROFILE: 'claimProfile',
  GET_BOARD: 'getBoard',
  ARM: 'arm',
  DISARM: 'disarm',
  PANIC: 'panic',
  RESUME: 'resume',
  STATUS: 'status',
  RELAY_TOKEN: 'relayToken',
})

export const TIER = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  ARMED: 'armed',
  META: 'meta',
})

/** Single source of truth for which tier each operation belongs to. */
export const OP_TIER = Object.freeze({
  [OPS.LIST_TABS]: TIER.READ,
  [OPS.READ_PAGE]: TIER.READ,
  [OPS.SCREENSHOT]: TIER.READ,
  [OPS.SCROLL]: TIER.READ,
  // Which tab is in which group, and each group's title, color and state.
  // Nothing a tab list does not already show, and nothing changes.
  [OPS.LIST_GROUPS]: TIER.READ,

  [OPS.NAVIGATE]: TIER.WRITE,
  [OPS.OPEN_TAB]: TIER.WRITE,
  [OPS.OPEN_OR_FOCUS]: TIER.WRITE,
  [OPS.CLOSE_TAB]: TIER.WRITE,
  [OPS.ACTIVATE_TAB]: TIER.WRITE,
  [OPS.CLICK]: TIER.WRITE,
  [OPS.FILL]: TIER.WRITE,
  [OPS.PRESS_KEYS]: TIER.WRITE,
  [OPS.WAIT_FOR]: TIER.WRITE,

  // The one WRITE op that touches no page. It changes the BRIDGE: it asks one
  // profile's extension to reload itself, which is how a new release reaches a
  // browser without a human clicking Reload on the extensions page.
  //
  // WRITE rather than ARMED because a release that needed arming would need
  // the human it exists to save, and rather than META because META means
  // "never leaves the broker" and this one does. What bounds it is not a tier:
  // the broker refuses it unless the folder on disk holds a different version
  // from the one that profile is running, so it cannot be used as a way to kick
  // an extension, drop another session's tab handles, or make the bridge forget
  // which tabs it opened.
  [OPS.RELOAD_EXTENSION]: TIER.WRITE,

  // Moves tabs and never touches a page, so WRITE: the human's tab strip is
  // theirs, and the panic switch refuses it like every other write.
  [OPS.SORT_WINDOW]: TIER.WRITE,

  // Tab groups: the human's tab strip again, never a page, so WRITE for the
  // same two reasons as the sort. None of them can close, reload or navigate a
  // tab, and none of them moves a tab or a group to another window, except the
  // gather, which exists to: it brings every group of one title into one named
  // window and folds them into one, and has to be asked for by name.
  [OPS.GROUP_TABS]: TIER.WRITE,
  [OPS.UPDATE_GROUP]: TIER.WRITE,
  [OPS.MOVE_GROUP]: TIER.WRITE,
  [OPS.UNGROUP_TABS]: TIER.WRITE,
  [OPS.GATHER_GROUP]: TIER.WRITE,

  // Puts one named background tab to sleep: its page leaves memory and the tab
  // stays in the strip, reloading when it is next shown. WRITE because a page
  // with unsaved input loses it, so it is audited and the panic switch refuses
  // it. What bounds it is the extension's refusals: a tab id is required (the
  // browser's own call with no id picks a tab itself), and a window's active
  // tab, a tab playing sound, and a tab it cannot read are refused.
  [OPS.DISCARD_TAB]: TIER.WRITE,

  [OPS.EVAL_JS]: TIER.ARMED,
  // Sets a page's file input from a file on this machine: the one way local
  // bytes leave through a page. ARMED, so it runs only inside the window a
  // human opened, and the broker adds the folder rail and the audit rail
  // (bridged/upload.mjs). DESIGN.md section 3 has the reasoning.
  [OPS.UPLOAD_FILE]: TIER.ARMED,

  [OPS.SET_LABEL]: TIER.META,
  [OPS.CLAIM_PROFILE]: TIER.META,
  [OPS.GET_BOARD]: TIER.META,
  [OPS.ARM]: TIER.META,
  [OPS.DISARM]: TIER.META,
  [OPS.PANIC]: TIER.META,
  [OPS.RESUME]: TIER.META,
  [OPS.STATUS]: TIER.META,
  // The extension handing the broker a site's own session token for the one
  // file the operator named. META: it never touches a page and never leaves
  // the broker, and only the extension may ask (HOST_ONLY_OPS).
  [OPS.RELAY_TOKEN]: TIER.META,
})

/**
 * Operations that actually cross into the extension.
 *
 * This is an EXPLICIT list rather than a filter over OP_TIER. The first build
 * derived it as "not META, plus SET_LABEL", which made the META tier unusable
 * as a proxy for "never leaves the broker" and four implementers flagged it as
 * ambiguous. Tier answers "what policy applies"; this answers "who executes
 * it". They are different questions and now have different answers.
 */
export const BROWSER_OPS = Object.freeze([
  OPS.LIST_TABS,
  OPS.READ_PAGE,
  OPS.SCREENSHOT,
  OPS.SCROLL,
  OPS.NAVIGATE,
  OPS.OPEN_TAB,
  OPS.OPEN_OR_FOCUS,
  OPS.CLOSE_TAB,
  OPS.ACTIVATE_TAB,
  OPS.CLICK,
  OPS.FILL,
  OPS.PRESS_KEYS,
  OPS.WAIT_FOR,
  OPS.EVAL_JS,
  OPS.UPLOAD_FILE,
  OPS.RELOAD_EXTENSION,
  OPS.SORT_WINDOW,
  OPS.LIST_GROUPS,
  OPS.GROUP_TABS,
  OPS.UPDATE_GROUP,
  OPS.MOVE_GROUP,
  OPS.UNGROUP_TABS,
  OPS.GATHER_GROUP,
  OPS.DISCARD_TAB,
])

/** Operations the broker answers itself, without touching a browser. */
export const BROKER_OPS = Object.freeze([
  OPS.SET_LABEL,
  OPS.CLAIM_PROFILE,
  OPS.GET_BOARD,
  OPS.ARM,
  OPS.DISARM,
  OPS.PANIC,
  OPS.RESUME,
  OPS.STATUS,
  OPS.RELAY_TOKEN,
])

/**
 * Operations ONLY a host-role connection may originate, never an MCP one.
 *
 * RESUME clears the panic switch. A panic switch the model could clear is not
 * an emergency stop, so the only way to ask for it is the extension's own
 * popup, behind a press-and-hold, through the host. There is no MCP tool for it
 * and an MCP connection that sends it anyway is dropped as a capability
 * violation (bridged/policy.mjs canOriginate).
 */
export const HOST_ONLY_OPS = Object.freeze([OPS.RESUME, OPS.RELAY_TOKEN])

/**
 * Operations a HOST-role connection is allowed to originate.
 *
 * The capability partition says a host may never issue page operations - that
 * is what stops a compromised extension in one profile from driving another.
 * But the extension's own options page and popup are the UI for claiming,
 * renaming, arming and the panic switch, and they have to reach the broker
 * somehow. Rather than inventing a second request channel, the partition is
 * relaxed exactly this far: a host may issue REQ, but ONLY for these
 * broker-local operations, and never for anything in BROWSER_OPS.
 *
 * Arming from the board can target any line, not just the connection's own.
 * That is deliberate: the board is the operator's own UI and arming another line from it
 * is the point. The threat model already concedes same-user code (see
 * docs/DESIGN.md section 5), so the alternative would buy nothing real and cost
 * the feature.
 */
export const HOST_REQ_ALLOWED_OPS = Object.freeze([
  OPS.SET_LABEL,
  OPS.CLAIM_PROFILE,
  OPS.GET_BOARD,
  OPS.ARM,
  OPS.DISARM,
  OPS.PANIC,
  OPS.RESUME,
  OPS.STATUS,
  OPS.RELAY_TOKEN,
])

/** Hard ceiling on an arm window, enforced by the broker and mirrored by the MCP schema. */
export const MAX_ARM_MINUTES = 60

/**
 * The guarded upload's limits. The bytes cross native messaging as base64 in
 * a host-chunked frame (64 MiB at most, see shared/framing.mjs), so the total
 * is held well under that; ten files covers a form that takes several.
 */
export const UPLOAD_LIMITS = Object.freeze({
  MAX_FILES: 10,
  MAX_TOTAL_BYTES: 20 * 1024 * 1024,
})

/** The three rails an upload passes, named in every refusal and in its data. */
export const UPLOAD_RAIL = Object.freeze({
  FOLDER: 'folder',
  ARM: 'arm',
  AUDIT: 'audit',
})

/** Typed error codes. Every failure the model can see is one of these. */
/**
 * The rule for a custom profile label: 1 to 32 characters of lowercase
 * letters, digits and hyphens, starting with a letter or digit. Owned here so
 * the broker's setLabel and the command-line rename check the same rule; a
 * client-side copy that drifted would refuse names the broker accepts, or send
 * names it refuses.
 */
export const LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

export const ERR = Object.freeze({
  NO_BROKER: 'E_NO_BROKER',
  UNAUTHORIZED: 'E_UNAUTHORIZED',
  BAD_REQUEST: 'E_BAD_REQUEST',
  UNKNOWN_PROFILE: 'E_UNKNOWN_PROFILE',
  PROFILE_STALE: 'E_PROFILE_STALE',
  PROFILE_UNCLAIMED: 'E_PROFILE_UNCLAIMED',
  BAD_TAB_HANDLE: 'E_BAD_TAB_HANDLE',
  TAB_GONE: 'E_TAB_GONE',
  NOT_ARMED: 'E_NOT_ARMED',
  PANIC: 'E_PANIC',
  TIMEOUT: 'E_TIMEOUT',
  EXT_ERROR: 'E_EXT_ERROR',
  UNSUPPORTED: 'E_UNSUPPORTED',
  RESTRICTED_URL: 'E_RESTRICTED_URL',
  // A fill or key press aimed at a password or one-time-code field without a
  // recorded yes for that site. See secretFieldVerdict below.
  SECRET_FIELD: 'E_SECRET_FIELD',
  // An upload refused by the folder rail or the audit rail; the message says
  // which. The arm rail answers E_NOT_ARMED like every armed operation.
  UPLOAD_REFUSED: 'E_UPLOAD_REFUSED',

  // Extension-page-local. These describe an options page or popup failing to
  // reach its OWN service worker, so they never cross the wire - but a human
  // reads them, so they belong in the shared vocabulary rather than being
  // minted as bare literals in two UI files.
  NO_EXTENSION: 'E_NO_EXTENSION',
  NO_WORKER: 'E_NO_WORKER',
  UNKNOWN: 'E_UNKNOWN',
})

/**
 * Notices the broker sends a HOST, as the name of an EVENT, for the host to act
 * on and never relay.
 *
 * REPLACED: a newer registration of the same profile took this connection's
 * route, and the socket closes right after. The host relays nothing and never
 * redials: its own browser port is one the extension has already let go of,
 * and a redial there only produced a connection that never registered, which
 * the broker refused at its deadline in a loop. It ends when the browser closes
 * that port, never on its own, because an extension before 1.1.1 still holding
 * the port reads the host going away as its live link dropping. A host that
 * predates this relays the event, and an extension ignores an event name it
 * does not know.
 */
export const HOST_NOTICE = Object.freeze({
  REPLACED: 'replaced',
})

/** Route link states, computed from the heartbeat clock and never from socket existence. */
export const LINK = Object.freeze({
  DOWN: 'down',
  CONNECTING: 'connecting',
  READY: 'ready',
  STALE: 'stale',
})

/** Timings, in milliseconds. One place, so the extension and broker cannot disagree. */
export const TIMING = Object.freeze({
  HELLO_ACK_TIMEOUT: 5_000,
  HOST_HELLO_DEADLINE: 10_000,
  HEARTBEAT_INTERVAL: 15_000,
  STALE_AFTER_MISSED: 3,
  EVICT_AFTER_MISSED: 6,
  OP_TIMEOUT_DEFAULT: 30_000,
  OP_TIMEOUT_MAX: 120_000,
  RECONNECT_BASE: 250,
  RECONNECT_FACTOR: 1.7,
  RECONNECT_CAP: 15_000,
  EXT_RECONNECT_BASE: 500,
  EXT_RECONNECT_FACTOR: 2,
  EXT_RECONNECT_CAP: 30_000,
  ALARM_PERIOD_MINUTES: 0.25,
  DEFAULT_ARM_MINUTES: 15,
  // How often a task-launched broker checks that its launcher is still there.
  // Only an operator running schtasks /end produces the condition, so this can
  // be lazy; the cost of noticing late is one idle minute, and the cost of
  // never noticing is an unsupervised broker plus a no-op relaunch every
  // minute forever.
  PARENT_WATCH_INTERVAL: 15_000,
})

/**
 * URL schemes the extension must refuse before it ever reaches a browser API.
 * Chromium blocks scripting on these anyway; refusing early turns a confusing
 * permission error into a typed one.
 */
export const RESTRICTED_URL_PREFIXES = Object.freeze([
  'chrome://',
  'chrome-untrusted://',
  'brave://',
  'edge://',
  'about:',
  'devtools://',
  'view-source:',
  'chrome-extension://',
  // file:// is refused because browser_navigate is WRITE tier and
  // browser_read_page is READ tier, so without this a prompt injection could
  // compose them into an unarmed local-file read primitive - navigating to
  // file:///C:/Users/alice/.secrets.env and reading it back. Chrome
  // also requires a per-extension "allow access to file URLs" opt-in, but the
  // refusal belongs here rather than resting on a browser setting.
  'file://',
  // javascript: is arbitrary script in the page, which is what browser_eval_js
  // is armed for, and navigating needs no arm. Chromium refuses it in extension
  // API navigations today; the broker refuses it too rather than resting on that.
  'javascript:',
  'https://chromewebstore.google.com/',
  'https://chrome.google.com/webstore',
])

/** An empty or non-string URL is restricted: callers must never treat it as navigable. */
/**
 * The same refusals, judged as SCHEMES rather than as text prefixes.
 *
 * Derived from the list above rather than written out again, so the two can
 * never disagree about which schemes are refused.
 *
 * This exists because a prefix rule is a rule about SLASHES, and the number of
 * slashes in a URL is not load-bearing. `file:` is a special scheme in the URL
 * Standard, so `file:/C:/Users/someone/.env` and `file:\\\\server\\share\\x` both
 * normalize to ordinary `file://` URLs that Chromium navigates to happily, and
 * neither one starts with the seven characters `file://`. Checked against a
 * real browser before this was written: `browser_navigate` accepted the
 * one-slash form, Chromium canonicalized it, and the tab rendered the local
 * file. That is the unarmed local-file primitive this refusal exists to
 * prevent, reachable by deleting two characters.
 */
const RESTRICTED_SCHEMES = new Set(
  RESTRICTED_URL_PREFIXES
    // Only the entries that ARE a scheme. Two entries on that list name a host
    // and a path (the Web Store), and those are prefix rules about a specific
    // site rather than about a scheme, so they stay with the prefix check.
    .map((prefix) => /^([a-z][a-z0-9+.-]*):(?:\/\/)?$/.exec(prefix.toLowerCase()))
    .filter(Boolean)
    .map((m) => `${m[1]}:`)
)

/**
 * A C0 control or DEL anywhere in an address, which is refused outright.
 *
 * This is the rule that makes every other URL rule in this file mean what it
 * says. The URL parser DELETES ASCII tab, LF and CR from its input wherever they
 * appear, INCLUDING INSIDE THE SCHEME: "fi<TAB>le:///C:/Users/me/.env" parses as
 * an ordinary file: URL and matches no rule written about the text "file:", and
 * so does "ch<TAB>rome://settings". Found by the adversarial review of 0.4.0 and
 * reproduced in Node's own WHATWG parser, which implements the same
 * specification Chromium does.
 *
 * Nothing legitimate needs a raw control character in an address. A URL that
 * wants one percent-encodes it, and a percent-encoded one is not removed by the
 * parser and so cannot change the scheme.
 *
 * Applied to the RAW string, before any trim, and by openOrFocusMode as well, so
 * that no code path in this system is more permissive about the shape of an
 * address than any other.
 */
const URL_CONTROL_CHARS = /[\u0000-\u001f\u007f]/

export function isRestrictedUrl(url) {
  if (typeof url !== 'string') return true
  if (URL_CONTROL_CHARS.test(url)) return true

  const u = url.trim().toLowerCase()
  if (u === '') return true
  if (RESTRICTED_URL_PREFIXES.some((p) => u.startsWith(p.toLowerCase()))) return true
  // A scheme this refuses, however many slashes follow it. An address with no
  // scheme at all is not refused here: it is not a destination this system ever
  // hands to a browser, and the operations that take a URL require an absolute
  // one.
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(u)
  return scheme ? RESTRICTED_SCHEMES.has(`${scheme[1]}:`) : false
}

/* -------------------------------------------------------------------------- */
/* openOrFocus: one page, one tab, at the far right                            */
/* -------------------------------------------------------------------------- */

/**
 * The file extensions openOrFocus will accept behind a `file:` URL.
 *
 * THIS IS THE ONLY CARVE-OUT FROM RESTRICTED_URL_PREFIXES IN THE SYSTEM, so the
 * reasoning belongs where the rule is.
 *
 * `file:` is refused everywhere else because navigate is WRITE tier and readPage
 * is READ tier, so without the refusal the two compose into an unarmed
 * local-file read primitive: point a tab at file:///.../secrets.env, then read
 * it back. openOrFocus exists to put a GENERATED PAGE in front of the human who
 * asked for it, and those pages are local HTML files, so a blanket refusal would
 * make the capability useless for the one job it has.
 *
 * The carve-out is therefore exactly as wide as that job and no wider: a `file:`
 * URL whose path ends in .html or .htm. Every other local file keeps its
 * refusal, which is what stops the read primitive from coming back: there is no
 * arbitrary local file to aim a tab at.
 *
 * Two further limits are worth stating next to the rule rather than only in
 * SECURITY.md. Chromium refuses content-script injection into `file:` URLs
 * unless the operator turns on this extension's "Allow access to file URLs"
 * toggle, which nothing in this repository requests, sets or asks for, so
 * readPage against such a tab fails on a default install. And the audit log
 * records origin only, which for a `file:` URL is the scheme and an opaque
 * marker: the path of a page opened this way never reaches the log.
 */
export const LOCAL_PAGE_EXTENSIONS = Object.freeze(['.html', '.htm'])

/**
 * True for a `file:` URL that points at a local HTML page, and nothing else.
 *
 * Four refusals below are not defensive padding. Each one is a way a string
 * that ENDS IN .html names something that is not a local HTML page, and each
 * would quietly widen the one carve-out this system has.
 */
export function isLocalPageUrl(url) {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!/^file:\/\//i.test(trimmed)) return false
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }

  // A `file:` URL with a HOST is a network path, not a local file:
  // file://server/share/page.html makes Windows open an SMB connection to
  // `server`, which is an outbound credential-carrying fetch wearing a local
  // page's clothes. Nothing legitimate needs it here, because the whole point
  // of this operation is showing a file that is already on the machine.
  if (parsed.host !== '') return false

  // Judge the DECODED path: %2E%68%74%6D%6C is the same file as .html, and a
  // rule that only reads the raw form would refuse a legitimate page while a
  // percent-encoded one sailed past a check written the other way round.
  let decoded = parsed.pathname
  try {
    decoded = decodeURIComponent(parsed.pathname)
  } catch {
    /* a malformed escape widens nothing: judge the raw path instead */
  }
  const path = decoded.replace(/\\/g, '/')

  // file:////server/share/page.html reaches the same network share with an
  // empty host, so the leading double slash is refused as well.
  if (path.startsWith('//')) return false

  // A control character, and a NUL in particular, is a truncation attack: the
  // rule reads ".../secrets.env\0.html" and the filesystem opens secrets.env.
  if (/[ -]/.test(path)) return false

  const lower = path.toLowerCase()

  // An NTFS alternate data stream, "secrets.env:page.html", ends in .html while
  // naming a completely different file. The only colon a local path may carry
  // is the drive letter's.
  if (lower.replace(/^\/[a-z]:/, '').includes(':')) return false

  return LOCAL_PAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/**
 * The URLs openOrFocus may OPEN or RELOAD: anything navigable, plus a local
 * HTML page. Unchanged, and deliberately so - this is the predicate SECURITY.md
 * documents, the broker enforces and the extension mirrors, and the carve-out it
 * draws is exactly .html and .htm.
 */
export function isOpenOrFocusUrl(url) {
  if (isLocalPageUrl(url)) return true
  return !isRestrictedUrl(url)
}

/** What openOrFocus is allowed to do with the address it was handed. */
export const OPEN_OR_FOCUS_MODE = Object.freeze({
  FULL: 'full',
  FIND_ONLY: 'find-only',
})

/**
 * Which of the two modes an address gets, or null when it is refused outright.
 *
 * FULL is the behavior 0.3.0 shipped: find the tab or open one, move it to the
 * far right of its window, reload it.
 *
 * FIND_ONLY exists for the local files that are NOT .html or .htm - a PDF a
 * report was exported to, an image, a CSV a session just wrote. In this mode the
 * operation may FIND a tab by its address and MOVE it, and may do nothing else:
 * it never opens a tab and never reloads one.
 *
 * WHY THAT IS NOT A WIDENING OF THE FILE RULE, which is the only question that
 * matters here. The `file:` refusal exists because navigate (WRITE) and readPage
 * (READ) compose into an unarmed local-file read primitive. Finding a tab and
 * moving it performs no navigation and no read, so it cannot be half of that
 * composition: there is no step at which a local file is fetched, rendered or
 * returned. The address is not new information either, because READ-tier
 * browser_list_tabs already reports the URL of every open tab. What stays
 * refused is the part that would matter - opening and reloading - so this system
 * still points a tab at no arbitrary local file, ever.
 *
 * The practical effect, and the reason it is worth the paragraph: a launcher can
 * call this for a PDF, be told "moved the tab you already have" when one exists,
 * and be told plainly to open the file itself when none does. One page, one tab,
 * without the carve-out growing by a single extension.
 *
 * @param {string} url
 * @returns {string|null} an OPEN_OR_FOCUS_MODE value, or null when refused
 */
export function openOrFocusMode(url) {
  if (typeof url !== 'string') return null
  // The character rule first, on the raw string, for the reason written on
  // URL_CONTROL_CHARS: a tab inside the scheme makes the text of an address lie
  // about what it parses to, and find-only must not be the one path that accepts
  // such a thing merely because the text begins with "file:".
  if (URL_CONTROL_CHARS.test(url)) return null
  const trimmed = url.trim()

  // An address the URL parser refuses is refused here, with a typed error rather
  // than whatever chrome.tabs.create throws at it. Several near-miss spellings of
  // a refused scheme land here and nowhere else: a full-width colon, an fi
  // ligature, a zero-width space, a space before the colon. None of them is a
  // scheme, so none of them is a destination.
  try {
    new URL(trimmed)
  } catch {
    return null
  }

  if (isOpenOrFocusUrl(trimmed)) return OPEN_OR_FOCUS_MODE.FULL
  // Every other `file:` form, including the four that end in .html while naming
  // something that is not a local page. They stay unopenable and unreloadable; a
  // tab already showing one may still be found and moved, because moving it does
  // nothing a tab list has not already done.
  if (/^file:/i.test(trimmed)) return OPEN_OR_FOCUS_MODE.FIND_ONLY
  return null
}

/**
 * How a tab's address matched the one openOrFocus was asked for, best first.
 *
 * SAME_FILE_NAME is off unless the caller asks for it, because two git
 * worktrees hold the same file name under different folders and they are
 * routinely DIFFERENT versions of the page. Reusing across them silently
 * would show a human yesterday's document and call it today's.
 */
export const OPEN_OR_FOCUS_MATCH = Object.freeze({
  EXACT: 'exact',
  SAME_PAGE: 'same-page',
  SAME_FILE_NAME: 'same-file-name',
})

/** Best first. The planner only ever acts on the best tier present. */
const MATCH_RANK = Object.freeze([
  OPEN_OR_FOCUS_MATCH.EXACT,
  OPEN_OR_FOCUS_MATCH.SAME_PAGE,
  OPEN_OR_FOCUS_MATCH.SAME_FILE_NAME,
])

/**
 * The comparable parts of a URL, or null when it is not a URL at all.
 *
 * `file:` paths are lowercased and backslashes folded, because Windows paths
 * are case-insensitive and reach this code in both spellings: the same page
 * arrives as C:/work/x.html from one caller and c:\work\x.html from another, and
 * a comparison that called those two different pages would open a second tab
 * for a page already on screen, which is the whole defect this capability
 * exists to fix. Nothing else is case-folded: an http path genuinely is
 * case-sensitive.
 */
function comparableUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return null
  let u
  try {
    u = new URL(url.trim())
  } catch {
    return null
  }
  const isFile = u.protocol === 'file:'
  let pathname = u.pathname
  try {
    pathname = decodeURIComponent(pathname)
  } catch {
    /* keep the raw form rather than failing the comparison */
  }
  if (isFile) pathname = pathname.replace(/\\/g, '/').toLowerCase()
  return {
    protocol: u.protocol.toLowerCase(),
    host: u.host.toLowerCase(),
    pathname,
    search: u.search,
    hash: u.hash,
    isFile,
    fileName: pathname.slice(pathname.lastIndexOf('/') + 1),
  }
}

/**
 * Does `tabUrl` show the page `targetUrl` names?
 *
 * @param {string} targetUrl
 * @param {string} tabUrl
 * @param {{allowFileName?: boolean}} [opts]
 * @returns {string|null} one of OPEN_OR_FOCUS_MATCH, or null for no match
 */
export function openOrFocusMatch(targetUrl, tabUrl, { allowFileName = false } = {}) {
  const a = comparableUrl(targetUrl)
  const b = comparableUrl(tabUrl)
  if (!a || !b) return null
  if (a.protocol !== b.protocol || a.host !== b.host) return null
  if (a.pathname === b.pathname) {
    return a.search === b.search && a.hash === b.hash
      ? OPEN_OR_FOCUS_MATCH.EXACT
      : OPEN_OR_FOCUS_MATCH.SAME_PAGE
  }
  if (allowFileName && a.isFile && b.isFile && a.fileName !== '' && a.fileName === b.fileName) {
    return OPEN_OR_FOCUS_MATCH.SAME_FILE_NAME
  }
  return null
}

/**
 * Decide what openOrFocus should DO, with no browser anywhere near it.
 *
 * Kept pure and in the contract on purpose. The extension executes this plan
 * and the tests prove it, so the rule that decides whether a human's tab gets
 * closed is checked without driving a browser - which is the only way that rule
 * gets checked often enough to stay true.
 *
 * @param {object} spec
 * @param {string} spec.url                        the page being asked for
 * @param {Array<{tabId:number,url:string,windowId:number,index:number,active:boolean,pinned:boolean}>} spec.tabs
 * @param {number|null} [spec.lastFocusedWindowId] the profile's most recently focused window
 * @param {boolean} [spec.allowFileName]           allow the SAME_FILE_NAME tier
 * @param {number[]} [spec.openedByUs]             tab ids this capability opened
 * @returns {{action:'open',windowId:number|null}
 *          |{action:'reuse',match:string,keeper:object,close:object[],kept:object[]}}
 */
export function planOpenOrFocus({
  url,
  tabs = [],
  lastFocusedWindowId = null,
  allowFileName = false,
  openedByUs = [],
}) {
  const ours = new Set(openedByUs)
  const matches = []
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!tab || !Number.isInteger(tab.tabId)) continue
    const match = openOrFocusMatch(url, tab.url, { allowFileName })
    if (match) matches.push({ ...tab, match })
  }
  if (matches.length === 0) {
    return { action: 'open', windowId: Number.isInteger(lastFocusedWindowId) ? lastFocusedWindowId : null }
  }

  const best = MATCH_RANK.find((rank) => matches.some((t) => t.match === rank))
  const atBest = matches.filter((t) => t.match === best)
  const keeper = pickKeeper(atBest, lastFocusedWindowId)
  const rest = matches.filter((t) => t.tabId !== keeper.tabId)

  // The ledger is the ONLY thing that may authorize a close. A tab the operator
  // opened themselves is left exactly where it is, whatever it is showing: the
  // cost of an extra tab is nothing and the cost of closing someone's work is
  // unrecoverable.
  return {
    action: 'reuse',
    match: best,
    keeper,
    close: rest.filter((t) => ours.has(t.tabId)),
    kept: rest.filter((t) => !ours.has(t.tabId)),
  }
}

/**
 * Which matching tab survives: the one in the window the operator used last,
 * preferring the one they are actually looking at, and falling back to the
 * lowest tab id so that repeated calls converge on ONE tab instead of walking
 * across the duplicates.
 */
function pickKeeper(candidates, lastFocusedWindowId) {
  const inFocused = Number.isInteger(lastFocusedWindowId)
    ? candidates.filter((t) => t.windowId === lastFocusedWindowId)
    : []
  const pool = inFocused.length > 0 ? inFocused : candidates
  const active = pool.filter((t) => t.active === true)
  const ranked = (active.length > 0 ? active : pool).slice().sort((x, y) => x.tabId - y.tabId)
  return ranked[0]
}

/**
 * The one line openOrFocus answers with, built from the result so the MCP tool,
 * the command line and the extension all say the same sentence about the same
 * action. A caller that wants the profile in front of it prefixes its own.
 */
export function describeOpenOrFocus(result) {
  if (!result || typeof result !== 'object') return 'openOrFocus returned nothing.'
  const where = Number.isInteger(result.windowId) ? ` of window ${result.windowId}` : ''

  if (result.action === 'opened') {
    return `Opened a new tab at index ${result.toIndex}${where}, the far right of that window.`
  }

  const parts = []
  parts.push(
    result.match === OPEN_OR_FOCUS_MATCH.EXACT
      ? 'Reused the tab already showing it'
      : `Reused a tab showing it (matched ${result.match})`
  )
  if (result.pinned) parts.push(`left at index ${result.toIndex}${where} because that tab is pinned`)
  else if (result.moved) parts.push(`moved from index ${result.fromIndex} to ${result.toIndex}${where}`)
  else parts.push(`already at index ${result.toIndex}${where}`)
  if (result.mode === OPEN_OR_FOCUS_MODE.FIND_ONLY) {
    // Say the RULE, not just the outcome. A caller that reads "not reloaded"
    // alone cannot tell whether the reload failed or was never allowed, and the
    // difference decides whether it should open the file itself.
    parts.push('not reloaded, because only a local .html or .htm page may be opened or reloaded')
  } else {
    parts.push(result.reloaded ? 'reloaded' : 'not reloaded')
  }
  if (result.closed > 0) {
    parts.push(`closed ${plural(result.closed, 'duplicate')} this capability had opened`)
  }
  if (result.kept > 0) {
    parts.push(`left ${plural(result.kept, 'other matching tab')} alone, not opened by this capability`)
  }
  if (result.activated) parts.push('brought to the front')
  return `${parts.join(', ')}.`
}

function plural(n, noun) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

/**
 * May this profile's extension be told to reload itself?
 *
 * ONLY when the install folder holds a different version from the one the
 * profile is running. That single condition is what keeps a WRITE-tier
 * self-reload bounded, and it lives here, pure, for the same reason
 * planOpenOrFocus does: it is a rule worth checking on every commit rather than
 * a code path exercised by hand once.
 *
 * Only the BROKER can evaluate it, which is why the operation is gated there
 * rather than in the extension. An extension cannot see the folder it was
 * loaded from - getManifest() returns the manifest it is RUNNING, not the file
 * on disk - so it has no way to know whether there is new code to load.
 *
 * What the gate protects, because "why not just let it reload" is the obvious
 * question. A reload is not free. It clears chrome.storage.session, which holds
 * openOrFocus's opened-by-us ledger, so afterwards the bridge no longer knows
 * which tabs it opened and will never close them; and it re-registers the
 * profile, which bumps the generation and kills every outstanding tab handle in
 * every other agent session driving that browser. Once per release that is a
 * fair price for not making a human click. On demand it is a way to disrupt
 * other sessions and make the bridge forget its own tabs.
 *
 * @param {{label?:string, installed?:string|null, running?:string|null}} spec
 * @returns {{code:string, message:string}|null} null means allowed
 */
export function reloadRefusal({ label = 'that profile', installed = null, running = null } = {}) {
  if (!installed) {
    return {
      code: ERR.UNSUPPORTED,
      message:
        'Cannot read the extension manifest in the install folder, so there is no way to tell whether ' +
        `"${label}" is behind. Nothing was reloaded. Check that the folder the extension was loaded ` +
        'from still exists and that its manifest.json is readable.',
    }
  }
  if (!running) {
    return {
      code: ERR.UNSUPPORTED,
      message:
        `"${label}" did not report an extension version when it connected, so there is no way to tell ` +
        `whether it is behind version ${installed}. Nothing was reloaded. Reload that profile's ` +
        "extension from the browser's extensions page once and it will report one.",
    }
  }
  if (running === installed) {
    return {
      code: ERR.UNSUPPORTED,
      message:
        `"${label}" is already running version ${installed}, the same version the install folder holds, ` +
        'so a reload would load nothing new and was refused. A reload is only allowed when there is a ' +
        'new version on disk, because it costs every session driving this profile its open tab handles.',
    }
  }
  return null
}

/**
 * The one line an extension reload answers with, built here so the MCP tool and
 * the command line say the same sentence about the same action.
 *
 * `verified` is the difference that matters to whoever reads it. The request
 * itself only proves the extension was ASKED: a reload tears down the native
 * port it would have answered on, so the acknowledgement necessarily arrives
 * before the reload happens. Only the profile coming back on a different version
 * proves it landed, and a caller that can wait for that says so.
 *
 * @param {{profile?:string|null, from?:string|null, to?:string|null, verified?:boolean, waitedMs?:number|null}} spec
 */
export function describeExtensionReload({
  profile = null,
  from = null,
  to = null,
  verified = false,
  waitedMs = null,
} = {}) {
  const who = profile ? `${profile}: ` : ''
  const was = from || 'an unreported version'
  const now = to || 'the installed version'
  if (verified) {
    const took = Number.isFinite(waitedMs)
      ? `, back on the bridge in ${(Math.round(waitedMs / 100) / 10).toFixed(1)}s`
      : ''
    return `${who}reloaded the extension, ${was} to ${now}${took}.`
  }
  return (
    `${who}asked the extension to reload itself, ${was} to ${now}. It drops off the bridge for a ` +
    'moment and comes back on the new code; the profile list is what confirms it.'
  )
}

/* -------------------------------------------------------------------------- */
/* sortWindow: oldest on the left, newest on the right                         */
/* -------------------------------------------------------------------------- */

/** Where a tab's age came from, best first. */
export const AGE_SOURCE = Object.freeze({
  GIVEN: 'given',
  LEDGER: 'ledger',
  LAST_ACCESSED: 'lastAccessed',
  NONE: 'none',
})

/** Chrome's id for "not in a group" and for "not in a split view". */
const NONE_ID = -1

function positiveTime(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function inGroup(tab) {
  return Number.isInteger(tab.groupId) && tab.groupId !== NONE_ID
}

function inSplit(tab) {
  return Number.isInteger(tab.splitViewId) && tab.splitViewId !== NONE_ID
}

/** The unit a tab moves with: its group, else its split view, else itself. */
function unitKeyOf(tab) {
  if (inGroup(tab)) return `g${tab.groupId}`
  if (inSplit(tab)) return `s${tab.splitViewId}`
  return `t${tab.tabId}`
}

/** A tab's age and where it came from, best first. */
function tabAge(tab, ages, opened) {
  const given = positiveTime(ages[tab.tabId])
  if (given !== null) return { age: given, source: AGE_SOURCE.GIVEN }
  const ledger = positiveTime(opened[tab.tabId])
  if (ledger !== null) return { age: ledger, source: AGE_SOURCE.LEDGER }
  const shown = positiveTime(tab.lastAccessed)
  if (shown !== null) return { age: shown, source: AGE_SOURCE.LAST_ACCESSED }
  return { age: null, source: AGE_SOURCE.NONE }
}

function compareUnits(a, b) {
  const x = a.age === null ? Infinity : a.age
  const y = b.age === null ? Infinity : b.age
  if (x !== y) return x < y ? -1 : 1
  return a.minTabId - b.minTabId
}

/**
 * Plan one window's sort by age, with no browser anywhere near it.
 *
 * Kept pure and in the contract for the reason planOpenOrFocus is: the rule
 * that rearranges a person's tab strip is checked by tests, not by driving a
 * browser.
 *
 * The strip is cut into UNITS that move as one: a tab group (all its tabs, in
 * their own order), a split view outside a group, or a single tab. Pinned tabs
 * are not units. They stay where they are, which is the left edge, because the
 * browser keeps every pinned tab ahead of every unpinned one anyway. A unit's
 * age is its OLDEST tab's age, so a group sits where its oldest tab belongs.
 *
 * A tab's age, best first: a time the caller gave for it (an agent that knows
 * when the tab was really opened), the open time the extension recorded when
 * the tab was created, or the last time the tab was shown (`lastAccessed`,
 * Chrome 121 and later). That last one equals the open time for a tab opened
 * and never revisited, and is later than it for any other, so an old tab looked
 * at recently sorts as newer than it is. A unit with no age at all sorts to the
 * right, in tab id order.
 *
 * The moves: every unit after the longest leading run already in place goes to
 * the end of the window, in order. A sorted window is zero moves, and the
 * result never depends on index arithmetic, which is where tab sorters go wrong
 * as tabs shift underneath them.
 *
 * @param {object} spec
 * @param {Array<{tabId:number,index:number,pinned?:boolean,groupId?:number,splitViewId?:number,lastAccessed?:number}>} spec.tabs  one window's tabs
 * @param {Object<string,number>} [spec.ages]    tab id to epoch ms, given by the caller
 * @param {Object<string,number>} [spec.opened]  tab id to epoch ms, from the open-time ledger
 * @returns {{units:object[], moves:object[], pinned:number, sources:Object<string,number>}}
 */
export function planWindowSort({ tabs = [], ages = {}, opened = {} } = {}) {
  const given = ages && typeof ages === 'object' ? ages : {}
  const ledger = opened && typeof opened === 'object' ? opened : {}
  const rows = (Array.isArray(tabs) ? tabs : [])
    .filter((t) => t && Number.isInteger(t.tabId))
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))

  const sources = {
    [AGE_SOURCE.GIVEN]: 0,
    [AGE_SOURCE.LEDGER]: 0,
    [AGE_SOURCE.LAST_ACCESSED]: 0,
    [AGE_SOURCE.NONE]: 0,
  }
  const byKey = new Map()
  const current = []
  let pinned = 0

  for (const tab of rows) {
    if (tab.pinned) {
      pinned += 1
      continue
    }
    const { age, source } = tabAge(tab, given, ledger)
    sources[source] += 1
    const key = unitKeyOf(tab)
    let unit = byKey.get(key)
    if (!unit) {
      unit = {
        key,
        kind: key[0] === 'g' ? 'group' : key[0] === 's' ? 'split' : 'tab',
        groupId: inGroup(tab) ? tab.groupId : null,
        tabIds: [],
        age: null,
        minTabId: tab.tabId,
      }
      byKey.set(key, unit)
      current.push(unit)
    }
    unit.tabIds.push(tab.tabId)
    if (age !== null && (unit.age === null || age < unit.age)) unit.age = age
    if (tab.tabId < unit.minTabId) unit.minTabId = tab.tabId
  }

  const units = current.slice().sort(compareUnits)
  let inPlace = 0
  while (inPlace < units.length && units[inPlace] === current[inPlace]) inPlace += 1
  return { units, moves: units.slice(inPlace), pinned, sources }
}

/**
 * The one line a sort answers with, so the MCP tool and the popup say the same
 * sentence about the same result.
 *
 * @param {{windows?: Array<{tabs:number,moved:number,pinned:number,failed?:number,sources?:object}>}} result
 */
export function describeWindowSort(result) {
  const windows = result && Array.isArray(result.windows) ? result.windows : []
  if (windows.length === 0) return 'There was no window to sort.'
  const sum = (pick) => windows.reduce((n, w) => n + (Number(pick(w)) || 0), 0)
  const tabs = sum((w) => w.tabs)
  const moved = sum((w) => w.moved)
  const pinned = sum((w) => w.pinned)
  const failed = sum((w) => w.failed)
  const from = (key) => sum((w) => (w.sources ? w.sources[key] : 0))

  const where = windows.length === 1 ? 'the window' : `${windows.length} windows, each on its own,`
  const parts = [
    `Sorted ${where} oldest on the left to newest on the right: ${plural(tabs, 'tab')}, ${moved === 0 ? 'nothing needed moving' : `${plural(moved, 'block')} moved`}`,
  ]
  if (pinned > 0) parts.push(`${plural(pinned, 'pinned tab')} left where ${pinned === 1 ? 'it was' : 'they were'}`)
  if (failed > 0) parts.push(`${plural(failed, 'block')} could not be moved (closed or changed mid-sort)`)
  const ages = []
  if (from(AGE_SOURCE.GIVEN) > 0) ages.push(`${from(AGE_SOURCE.GIVEN)} given by the caller`)
  if (from(AGE_SOURCE.LEDGER) > 0) ages.push(`${from(AGE_SOURCE.LEDGER)} from the recorded open time`)
  if (from(AGE_SOURCE.LAST_ACCESSED) > 0) ages.push(`${from(AGE_SOURCE.LAST_ACCESSED)} from when the tab was last shown`)
  if (from(AGE_SOURCE.NONE) > 0) ages.push(`${from(AGE_SOURCE.NONE)} with no age, placed at the right`)
  const tail = ages.length > 0 ? ` Ages: ${ages.join(', ')}.` : ''
  return `${parts.join(', ')}.${tail}`
}

/* -------------------------------------------------------------------------- */
/* Tab groups                                                                  */
/* -------------------------------------------------------------------------- */

/** The colors chrome.tabGroups accepts, and nothing else. */
export const GROUP_COLORS = Object.freeze(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'])

/**
 * The longest group title this bridge sets. The browser takes any string, but
 * a group's label is a chip in the tab strip, and a title past this is a
 * sentence somebody meant to put somewhere else.
 */
export const GROUP_TITLE_MAX = 80

/**
 * Plan the order of one group's tabs, with no browser anywhere near it.
 *
 * `current` is the group's tabs in strip order, after the given tabs joined
 * it. The order wanted: the members the caller did not name, where they are,
 * then the named ones in the order named. A named tab that is not in the group
 * (it closed, or would not join) is left out, and a repeat counts once.
 *
 * The moves use the window sort's trick: every tab after the longest leading
 * run already in place moves to the group's last position, in order. Inside
 * its own group a tab keeps its group when it moves, the group's first index
 * and size do not change, and so the target index is the same number for every
 * move instead of arithmetic that drifts as tabs shift.
 *
 * @param {{current?: number[], wanted?: number[]}} spec
 * @returns {{order: number[], moves: number[]}}
 */
export function planGroupOrder({ current = [], wanted = [] } = {}) {
  const now = (Array.isArray(current) ? current : []).filter((id) => Number.isInteger(id))
  const present = new Set(now)
  const named = []
  for (const id of Array.isArray(wanted) ? wanted : []) {
    if (present.has(id) && !named.includes(id)) named.push(id)
  }
  const namedSet = new Set(named)
  const order = [...now.filter((id) => !namedSet.has(id)), ...named]
  let inPlace = 0
  while (inPlace < order.length && order[inPlace] === now[inPlace]) inPlace += 1
  return { order, moves: order.slice(inPlace) }
}

/* -------------------------------------------------------------------------- */
/* Password and one-time-code fields                                           */
/* -------------------------------------------------------------------------- */

const SECRET_AUTOCOMPLETE = Object.freeze(['new-password', 'current-password', 'one-time-code'])
const SECRET_WORDS = new Set(['password', 'passwd', 'pwd', 'passcode', 'passphrase', 'pin', 'otp', 'totp', 'hotp', 'mfa', '2fa', 'onetime'])
const SECRET_PHRASES = Object.freeze([
  /\bone time\b/,
  /\bverification code\b/,
  /\bsecurity code\b/,
  /\bauth(?:entication)? code\b/,
])

/**
 * The same rules as plain data, for the page functions that READ: they are
 * recompiled inside the page and can call nothing here, so the rules travel
 * to them as an argument (extension/lib/inject.js, `rules`).
 */
export const SECRET_FIELD_RULES = Object.freeze({
  autocomplete: SECRET_AUTOCOMPLETE,
  words: Object.freeze([...SECRET_WORDS]),
  phrases: Object.freeze(SECRET_PHRASES.map((rx) => rx.source)),
})

/** "newPassword", "user_pwd" and "One-time code" become lowercase words. */
function fieldWords(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/**
 * Does this field take a password or a one-time code?
 *
 * Judged from what the page says about the field, which only the page knows:
 * `type="password"`, an `autocomplete` of new-password, current-password or
 * one-time-code, or a name, id or label that says password, passcode, PIN, OTP,
 * 2FA, MFA, one-time, verification code or security code. A custom field that
 * draws its own dots is a text input with a label, which is why the label
 * counts as much as the type. Focus inside another site's frame cannot be read
 * at all (`opaque`), and a field the bridge cannot see counts as one that may
 * take a password.
 *
 * @param {{type?:string, autocomplete?:string, name?:string, id?:string, label?:string}} field
 */
export function isSecretField(field) {
  if (!field || typeof field !== 'object') return false
  if (field.opaque === true) return true
  if (String(field.type || '').toLowerCase() === 'password') return true
  const auto = String(field.autocomplete || '').toLowerCase().split(/\s+/)
  if (auto.some((token) => SECRET_AUTOCOMPLETE.includes(token))) return true
  for (const text of [field.name, field.id, field.label]) {
    const words = fieldWords(text)
    if (words.some((w) => SECRET_WORDS.has(w) || w.startsWith('password'))) return true
    const spaced = words.join(' ')
    if (SECRET_PHRASES.some((rx) => rx.test(spaced))) return true
  }
  return false
}

/**
 * The second levels countries' registries sell names under: ledgerly.co.uk is
 * a site, co.uk is not. Written as a service, one of these names nobody; the
 * rule in isRegistrySuffix backs the list for the ones it misses.
 */
const COUNTRY_SECOND_LEVELS = new Set([
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'org.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'com.mx', 'co.in', 'co.za', 'com.sg', 'com.hk', 'co.kr', 'com.tr',
  'com.cn', 'com.tw', 'co.il', 'com.ar', 'com.co',
])

/**
 * Shared hosting: every customer gets a subdomain of the provider's domain, so
 * the provider's name names none of their sites, and the domain itself, as a
 * service, would name all of them.
 */
const SHARED_HOSTING = new Set([
  'amplifyapp.com', 'appspot.com', 'azurewebsites.net', 'blogspot.com', 'cloudfront.net', 'deno.dev',
  'firebaseapp.com', 'fly.dev', 'framer.app', 'github.io', 'gitlab.io', 'glitch.me', 'herokuapp.com',
  'myshopify.com', 'netlify.app', 'ngrok-free.app', 'ngrok.io', 'notion.site', 'onrender.com',
  'pages.dev', 'railway.app', 'repl.co', 'replit.app', 's3.amazonaws.com', 'sharepoint.com', 'surge.sh',
  'trycloudflare.com', 'vercel.app', 'web.app', 'webflow.io', 'wixsite.com', 'wordpress.com', 'workers.dev',
])

/** The words registries sell second-level names under (gov.au, com.pl). */
const REGISTRY_WORDS = new Set(['ac', 'co', 'com', 'edu', 'gen', 'go', 'gob', 'gov', 'ltd', 'me', 'mil', 'ne', 'net', 'nic', 'nom', 'or', 'org', 'plc', 'sch'])

/** A domain that is a registry's or a shared host's suffix names everybody's sites, so it names none. */
function isRegistrySuffix(domain) {
  if (COUNTRY_SECOND_LEVELS.has(domain) || SHARED_HOSTING.has(domain)) return true
  const labels = domain.split('.')
  return labels.length === 2 && labels[1].length === 2 && REGISTRY_WORDS.has(labels[0])
}

/** An IPv4 or IPv6 address: matched exactly, never by its parts. */
function isAddress(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')
}

/**
 * Does a service named in a recorded yes name this host?
 *
 * A service with a dot is a domain and matches itself and its subdomains,
 * unless it is a registry's or a shared host's suffix (co.uk, gov.au,
 * github.io), which would name everybody's sites. One without a dot is a
 * brand, and matches only its `.com` and that domain's subdomains: "ledgerly"
 * matches accounts.ledgerly.com, and never ledgerly.xyz, ledgerly.co.uk, a
 * developer port on ledgerly.dev or a customer site on ledgerly's hosting,
 * because who holds those cannot be told from the name. A recorded yes for a
 * site elsewhere writes its domain. An address matches only itself.
 */
export function serviceNamesHost(service, host) {
  const s = String(service || '').toLowerCase().replace(/\.+$/, '')
  const h = String(host || '').toLowerCase().replace(/\.+$/, '')
  if (!s || !h) return false
  if (isAddress(h) || isAddress(s)) return h === s
  if (s.includes('.')) {
    if (isRegistrySuffix(s)) return false
    return h === s || h.endsWith(`.${s}`)
  }
  const own = `${s}.com`
  if (SHARED_HOSTING.has(own)) return h === own
  return h === own || h.endsWith(`.${own}`)
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname
  } catch {
    return ''
  }
}

const SECRET_REFUSED =
  'This field takes a password or a one-time code (or sits inside another site\'s frame, where the bridge ' +
  'cannot tell), so the bridge refused to type into it. ' +
  'A password is typed by a person, or by an agent session that carries a recorded yes for this site ' +
  '(the account-word receipt described in SECURITY.md).'

/**
 * The guard on a fill or key press into a password or one-time-code field.
 *
 * `grant` is what the BROKER read from the receipt the caller named: the
 * receipt's file name, the services its recorded yes names, or the problem
 * that stopped it. The broker writes it and strips any copy the caller sent, so
 * the only way to hold one is a receipt file the broker could read. The
 * extension decides with it here, because only the page knows what the field
 * is.
 *
 * @param {object} spec
 * @param {object} spec.field   what the page said about the field (isSecretField)
 * @param {{file?:string, services?:string[], problem?:string}|null} [spec.grant]
 * @param {string} [spec.url]   the tab's address, judged by its host only
 * @returns {{allowed:boolean, secret:boolean, receipt:string|null, message?:string}}
 */
export function secretFieldVerdict({ field, grant = null, url = '' } = {}) {
  if (!isSecretField(field)) return { allowed: true, secret: false, receipt: null }
  if (field.opaque === true) {
    // The site a recorded yes names is the page's; a frame from another site
    // inside it is not, and which site it is cannot be read from here.
    return {
      allowed: false,
      secret: true,
      receipt: null,
      message: `${SECRET_REFUSED} Focus is inside another site's frame, which no recorded yes can cover.`,
    }
  }
  if (!grant || typeof grant !== 'object') {
    return { allowed: false, secret: true, receipt: null, message: `${SECRET_REFUSED} This call carried none.` }
  }
  const file = typeof grant.file === 'string' && grant.file ? grant.file : 'the receipt'
  if (grant.problem) {
    return { allowed: false, secret: true, receipt: null, message: `${SECRET_REFUSED} ${file} does not count: ${grant.problem}` }
  }
  const host = hostOf(url)
  const services = (Array.isArray(grant.services) ? grant.services : []).filter((s) => typeof s === 'string' && s)
  if (services.some((s) => serviceNamesHost(s, host))) return { allowed: true, secret: true, receipt: file }
  return {
    allowed: false,
    secret: true,
    receipt: null,
    message:
      `${SECRET_REFUSED} The recorded yes in ${file} names ${services.length > 0 ? services.join(', ') : 'no service'}, ` +
      `not this site (${host || 'an address with no host'}).`,
  }
}

/**
 * Jittered exponential backoff.
 *
 * The cap is applied AFTER jitter, so the documented ceiling is a real ceiling.
 * Applying it before let jitter push the delay 25 percent past the cap, which
 * made "capped at 15 s" untrue by up to 3.75 s.
 */
export function backoffDelay(attempt, { base, factor, cap }) {
  const raw = Math.min(cap, base * Math.pow(factor, Math.max(0, attempt)))
  const jittered = raw + raw * 0.25 * (Math.random() * 2 - 1)
  return Math.max(base, Math.min(cap, Math.round(jittered)))
}

/* -------------------------------------------------------------------------- */
/* Message builders. Used everywhere so an envelope can never be half-formed.  */
/* -------------------------------------------------------------------------- */

export function hello({ role, token, ...rest }) {
  return { v: PROTOCOL_VERSION, type: MSG.HELLO, role, token, ...rest }
}

export function helloAck({ ok, error = null, ...rest }) {
  return { v: PROTOCOL_VERSION, type: MSG.HELLO_ACK, ok, error, ...rest }
}

/**
 * The extension introducing itself, relayed up by the host.
 *
 * The field list is pinned HERE because the first build had the extension send
 * `vendor`/`extensionVersion` while the broker read `vendorHint`/`extVersion`,
 * so every Brave profile silently registered as Chrome. Both sides now build
 * and read this envelope through these two functions.
 */
export function register({
  installId,
  vendorHint = null,
  email = null,
  label = null,
  extVersion = null,
  tabCount = 0,
}) {
  return {
    v: PROTOCOL_VERSION,
    type: MSG.REGISTER,
    installId,
    vendorHint,
    email,
    label,
    extVersion,
    tabCount,
  }
}

/**
 * The broker's answer. Every field the extension stores or the UI renders must
 * be listed here, or it silently reads as null on the other side.
 */
export function registerAck({
  ok,
  error = null,
  profileKey = null,
  label = null,
  generation = 0,
  claimed = false,
  candidates = [],
  profileDir = null,
  profileName = null,
  vendor = null,
  warning = null,
  version = null,
  heartbeatMs = TIMING.HEARTBEAT_INTERVAL,
  relays = [],
}) {
  return {
    v: PROTOCOL_VERSION,
    type: MSG.REGISTER_ACK,
    ok,
    error,
    profileKey,
    label,
    generation,
    claimed,
    candidates,
    profileDir,
    profileName,
    vendor,
    warning,
    version,
    heartbeatMs,
    relays,
  }
}

export function req({ id, op, profile = null, args = {}, timeoutMs }) {
  return { v: PROTOCOL_VERSION, type: MSG.REQ, id, op, profile, args, timeoutMs }
}

export function ok(id, result) {
  return { v: PROTOCOL_VERSION, type: MSG.RES, id, ok: true, result }
}

export function fail(id, code, message, data) {
  return {
    v: PROTOCOL_VERSION,
    type: MSG.RES,
    id,
    ok: false,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

export function ping(seq) {
  return { v: PROTOCOL_VERSION, type: MSG.PING, seq }
}

export function pong(seq, extra = {}) {
  return { v: PROTOCOL_VERSION, type: MSG.PONG, seq, ...extra }
}

export function event(name, payload = {}) {
  return { v: PROTOCOL_VERSION, type: MSG.EVENT, name, payload }
}

/* -------------------------------------------------------------------------- */
/* Tab handles                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Mint an opaque tab handle. The profile label and the browser-session
 * generation are embedded on purpose: a handle from one profile can never be
 * silently used against another, and a handle from a previous browser session
 * fails loudly instead of landing on whatever tab now holds that integer id.
 */
export function mintTabHandle(profileLabel, generation, tabId) {
  return `tab_${profileLabel}_${generation}_${tabId}`
}

/**
 * Parse a handle. Returns null when the shape is wrong, so callers must
 * explicitly decide what to do rather than getting a partially-parsed object.
 */
export function parseTabHandle(handle) {
  if (typeof handle !== 'string') return null
  const m = /^tab_(.+)_(\d+)_(\d+)$/.exec(handle)
  if (!m) return null
  return { profileLabel: m[1], generation: Number(m[2]), tabId: Number(m[3]) }
}

/* -------------------------------------------------------------------------- */
/* Board shape                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The payload of OPS.GET_BOARD. This is the contract between the broker (which
 * produces it) and the options page and popup (which render it). Both sides
 * import this file, so the shape cannot drift.
 *
 * @typedef {object} Line            one browser profile, one "line" on the board
 * @property {string}  installId     stable UUID minted by that extension instance
 * @property {string}  label         human label, renamable. What an address must say.
 * @property {string}  desiredLabel  the name before collisions were resolved. Two
 *                                   lines sharing this share an identity-derived
 *                                   name, and NEITHER holds it bare.
 * @property {boolean} labelIsCustom true when the operator renamed it, so the UI can say so
 * @property {boolean} identityChanged true when the account signed into this
 *                                   profile stopped matching the one it was
 *                                   claimed as. The claim is dropped and the
 *                                   label no longer resolves; this is the
 *                                   highest-severity state a line can carry.
 * @property {string}  vendor        'chrome' | 'brave' | 'edge'
 * @property {string}  vendorLabel   'Chrome' | 'Brave' | 'Edge'
 * @property {string|null} profileDir  'Default' | 'Profile 1' | null when unclaimed
 * @property {string|null} profileName human name from Local State
 * @property {string|null} email      signed-in account, null on Brave
 * @property {string}  link          one of LINK
 * @property {boolean} present       false = configured previously but not connected now
 * @property {boolean} claimed       false = needs the operator to pick which profile this is
 * @property {Array<{dir:string,name:string,email:string|null}>} candidates  claim options
 * @property {number}  generation    browser-session generation
 * @property {number}  tabCount
 * @property {string|null} extVersion the extension version this profile is
 *                                   RUNNING, as it reported on connect. An
 *                                   unpacked extension only picks up new code
 *                                   when it is reloaded, so this is routinely
 *                                   behind the folder on disk.
 * @property {boolean} needsReload   true when extVersion differs from the
 *                                   board's installedVersion, which is the one
 *                                   thing an operator can act on: reload that
 *                                   profile's extension.
 * @property {number|null} latencyMs last round-trip
 * @property {number|null} lastSeenAt epoch ms of last pong
 * @property {number|null} armedUntil epoch ms, null when not armed
 * @property {number}  opCount       operations served this broker lifetime
 * @property {string|null} lastOp
 * @property {string|null} warning   collision or misconfiguration notice
 *
 * @typedef {object} Board
 * @property {string}  product      PRODUCT_NAME
 * @property {string}  version      the version the BROKER is running
 * @property {string|null} installedVersion the extension version the install
 *                                  folder holds right now, re-read from the
 *                                  manifest rather than remembered, because the
 *                                  folder changes under a running broker every
 *                                  time someone pulls
 * @property {number}  startedAt    broker start, epoch ms
 * @property {number}  now          broker clock, epoch ms, so the UI never trusts its own
 * @property {boolean} panic
 * @property {Line[]}  lines
 * @property {Array<{at:number,profile:string,op:string,origin:string,ok:boolean}>} audit
 */

/** Build an empty board. Keeps the broker and the UI honest about required keys. */
export function emptyBoard(version = '0.0.0', now = Date.now(), installedVersion = version) {
  return {
    product: PRODUCT_NAME,
    version,
    installedVersion,
    startedAt: now,
    now,
    panic: false,
    lines: [],
    audit: [],
  }
}

/* -------------------------------------------------------------------------- */
/* Operation result shapes                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What each browser operation resolves to. Pinned here because two of the three
 * confirmed rendering defects in the first build (tab handles never minted, and
 * page pagination silently lost) were caused by the extension and the MCP layer
 * each inventing a field name for the same value.
 *
 * @typedef {object} TabRow
 * @property {number} tabId       raw Chrome tab id. The BROKER replaces this
 *                                with `handle` before the MCP layer sees it.
 * @property {string} [handle]    opaque, profile-stamped, minted by the broker
 * @property {string} title
 * @property {string} url
 * @property {boolean} active
 * @property {number} windowId
 *
 * @typedef {object} PageResult   readPage, every format
 * @property {string} format      'text' | 'html' | 'snapshot'
 * @property {string} url
 * @property {string} title
 * @property {string} [content]   text and html formats
 * @property {Array}  [elements]  snapshot format
 * @property {number} start       byte offset this slice began at
 * @property {number} total       full length, so remaining = total - next
 * @property {number|null} next   continuation offset, null when complete
 *
 * @typedef {object} ShotResult   screenshot
 * @property {string} b64         raw base64, data: prefix already stripped
 * @property {string} mime
 * @property {number} width
 * @property {number} height
 * @property {number} bytes
 * @property {number} attempts    how many quality steps the budget loop took
 *
 * @typedef {object} ActionResult click, fill, scroll, navigate, pressKeys
 * @property {boolean} ok
 * @property {number} [tabId]     broker rewrites to `handle`
 * @property {string} [note]      a caveat the model must read, e.g. that a
 *                                synthetic key event ran listeners but
 *                                performed no default action
 */

/** Field the extension uses for a raw Chrome tab id, in every result shape. */
export const RAW_TAB_ID_FIELD = 'tabId'

/** Redact a URL to origin only. The audit log never sees a path. */
export function originOf(url) {
  try {
    const u = new URL(url)
    // Opaque origins (chrome://, about:, data:, file:) stringify to the literal
    // "null", which lands the word null next to real nulls in JSON and reads as
    // a bug. Two consumers had already worked around it independently.
    if (u.origin === 'null') return `${u.protocol}//${u.host || '(opaque)'}`
    return u.origin
  } catch {
    return '(unparseable)'
  }
}

/* -------------------------------------------------------------------------- */
/* Sign-in pages: never under the debugger                                     */
/* -------------------------------------------------------------------------- */

/**
 * Hosts whose sign-in pages refuse a browser that has a debugger attached.
 *
 * Google's sign-in looks for an attached DevTools protocol client and, when it
 * finds one, refuses to sign in ("This browser or app may not be secure", or
 * "The browser you're using doesn't support JavaScript"), and the refusal sticks
 * to that page load. Microsoft's and Apple's sign-in pages run similar checks.
 * A sign-in is the one page a person has to finish themselves, so the bridge
 * never attaches its debugger to one, and detaches the moment a tab it holds
 * starts loading one (extension/sw.js, extension/lib/ops.js).
 *
 * Exact host names, compared without a port or a trailing dot. A subdomain is
 * not a match: these are the sign-in hosts, not the companies behind them.
 */
export const SIGN_IN_HOSTS = Object.freeze([
  'accounts.google.com',
  'accounts.youtube.com',
  'login.microsoftonline.com',
  'login.microsoft.com',
  'login.live.com',
  'account.live.com',
  'appleid.apple.com',
  'idmsa.apple.com',
])

/** Is this address a page on one of SIGN_IN_HOSTS? Anything unparseable is not. */
export function isSignInUrl(url) {
  if (typeof url !== 'string' || url === '') return false
  let host
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host.endsWith('.')) host = host.slice(0, -1)
  return SIGN_IN_HOSTS.includes(host)
}

/** SIGN_IN_HOSTS as match patterns, for a webRequest filter. */
export function signInUrlPatterns() {
  return SIGN_IN_HOSTS.map((host) => `*://${host}/*`)
}

/* -------------------------------------------------------------------------- */
/* Token relay: a site's own session token, kept fresh for a local tool         */
/* -------------------------------------------------------------------------- */

/**
 * The limits on a relayed session token.
 *
 * The relay exists for one shape of problem: a web app signs its own API calls
 * with a short-lived bearer token minted from the browser's session, and a tool
 * on this machine needs that token to keep working. The extension watches the
 * app's OWN requests for the header, and the broker writes the token to the one
 * file the operator named (bridged/token-relay.mjs). Nothing else may ask for it:
 * only the extension originates the request (HOST_ONLY_OPS).
 *
 *   MAX_TOKEN_CHARS   a header longer than this is not a session token.
 *   MIN_REMAINING_MS  a token closer than this to its expiry is not worth
 *                     relaying; the tool would read it and find it dead.
 *   MAX_LIFETIME_MS   a token claiming to live longer than this is refused. The
 *                     broker keeps the token that lives longest, so a forged
 *                     far-future expiry would otherwise lock every real token
 *                     after it out.
 *   RENEW_BEFORE_MS   the keep-alive tab reloads once the freshest token seen
 *                     has less than this left, unless the operator set another.
 *   RELOAD_GAP_MS     and never more often than this, so a signed-out session
 *                     cannot turn into a reload loop.
 *   CHECK_EVERY_MS    how often the keep-alive check runs at all.
 *   SETTLE_MS         how long after the worker starts before the first check,
 *                     so the app's open tabs get the first chance to supply one.
 */
export const TOKEN_RELAY = Object.freeze({
  MAX_TOKEN_CHARS: 8192,
  MIN_REMAINING_MS: 10 * 60 * 1000,
  /** The ceiling on a token's life from issue to expiry; a relay may set a lower one. */
  MAX_LIFETIME_MS: 14 * 24 * 60 * 60 * 1000,
  /** How far ahead of this machine's clock an issue time may be, for clock skew. */
  MAX_FUTURE_IAT_MS: 5 * 60 * 1000,
  RENEW_BEFORE_MS: 24 * 60 * 60 * 1000,
  RELOAD_GAP_MS: 30 * 60 * 1000,
  CHECK_EVERY_MS: 5 * 60 * 1000,
  SETTLE_MS: 2 * 60 * 1000,
  /** After the broker refuses a relay, nothing more is offered for it for this long. */
  REFUSAL_PAUSE_MS: 60 * 1000,
  /** The keep-alive opens at most one new tab per relay in this long. */
  OPEN_GAP_MS: 24 * 60 * 60 * 1000,
})

const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/**
 * The claims of a JSON Web Token, or null when the value is not one.
 *
 * Decodes the payload and nothing more. The signature cannot be checked here
 * (the key is the site's), which is why the broker also matches the claims the
 * operator named and caps the lifetime: a value that merely LOOKS like a token
 * is judged by what it says about itself, and refused when that is implausible.
 */
export function jwtClaims(token) {
  if (typeof token !== 'string' || token.length > TOKEN_RELAY.MAX_TOKEN_CHARS || !JWT_SHAPE.test(token)) return null
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = part + '='.repeat((4 - (part.length % 4)) % 4)
    const claims = JSON.parse(atob(padded))
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? claims : null
  } catch {
    return null
  }
}

/**
 * Whether a token is worth relaying: a JSON Web Token that says when it was
 * issued (no later than a few minutes past this machine's clock) and when it
 * expires (far enough ahead to be useful), whose life from issue to expiry is
 * no longer than `maxLifetimeMs` (the relay's own cap, never above
 * MAX_LIFETIME_MS), and, when `claims` is given, whose payload carries every
 * one of those values.
 *
 * Nothing here checks the signature, because the key is the app's. What stops
 * a forged token from sticking is the order the relay keeps, by issue time: the
 * next token the app mints is newer and replaces it (bridged/token-relay.mjs).
 *
 * The answer never repeats the token: a reason is a fixed phrase, so it can be
 * logged and returned without carrying the secret anywhere.
 *
 * @returns {{ok: true, exp: number, iat: number} | {ok: false, reason: string}}
 */
export function tokenVerdict(token, { now = Date.now(), claims = null, maxLifetimeMs = TOKEN_RELAY.MAX_LIFETIME_MS } = {}) {
  const payload = jwtClaims(token)
  if (!payload) return { ok: false, reason: 'not a JSON Web Token' }
  const exp = Number(payload.exp)
  if (!Number.isFinite(exp)) return { ok: false, reason: 'it carries no expiry' }
  const iat = Number(payload.iat)
  if (!Number.isFinite(iat)) return { ok: false, reason: 'it carries no issue time' }
  if (iat * 1000 > now + TOKEN_RELAY.MAX_FUTURE_IAT_MS) return { ok: false, reason: 'it claims to be issued in the future' }
  const left = exp * 1000 - now
  if (left < TOKEN_RELAY.MIN_REMAINING_MS) return { ok: false, reason: 'it has expired or is about to' }
  const asked = Number(maxLifetimeMs)
  const cap = Number.isFinite(asked) && asked > 0 ? Math.min(asked, TOKEN_RELAY.MAX_LIFETIME_MS) : TOKEN_RELAY.MAX_LIFETIME_MS
  if (left > cap || (exp - iat) * 1000 > cap) return { ok: false, reason: 'its lifetime is implausibly long' }
  if (claims && typeof claims === 'object') {
    for (const [key, value] of Object.entries(claims)) {
      if (!Object.prototype.hasOwnProperty.call(payload, key) || String(payload[key]) !== String(value)) {
        return { ok: false, reason: `its "${key}" claim is not the one this relay expects` }
      }
    }
  }
  return { ok: true, exp, iat }
}

/* -------------------------------------------------------------------------- */
/* Formatted text into a rich text editor (fill mode "html")                   */
/* -------------------------------------------------------------------------- */

/**
 * The words of fill mode "html": formatted content put into a rich text
 * editor the way a person's paste would, and read back.
 *
 * It rides on the FILL op, a WRITE, rather than a new op: the broker passes a
 * fill's arguments as they are (callerArgs drops only raw tab ids), so a
 * broker already running serves it once the extension is reloaded. It sits
 * with browser_fill rather than behind the arm rail with browser_eval_js
 * because the caller runs no code: the HTML is rebuilt from the allowlist
 * below before it reaches the page, the password guard runs with no grant,
 * and the target must be inside an editable region.
 *
 * `AUTO_ORDER` is the order mode "auto" tries. It moves to the next method
 * only when the page took nothing (no editor cancelled the paste, execCommand
 * did nothing) and the editor did not change: trying the next one after a
 * method the page took would put the content in twice.
 *
 * The limits are what one request can carry and finish: the HTML and its
 * plain text travel in one frame under the broker's cap toward a browser, and
 * "insertText" spends about LINE_MS on each line (a focus check and a trusted
 * key or two), inside the longest time an operation may run.
 */
export const RICH_TEXT = Object.freeze({
  MODE: 'html',
  METHODS: Object.freeze(['auto', 'paste', 'insertHTML', 'insertText']),
  AUTO_ORDER: Object.freeze(['paste', 'insertHTML', 'insertText']),
  AT: Object.freeze(['selection', 'end', 'replace']),
  MAX_HTML_CHARS: 200_000,
  MAX_TEXT_LINES: 150,
  LINE_MS: 600,
  // Kept as they are, with no attributes but the three below.
  TAGS: Object.freeze([
    'p', 'div', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
    'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'sub', 'sup', 'a',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  ]),
  // Dropped with everything inside them.
  DROP_WITH_CONTENT: Object.freeze([
    'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'noscript', 'noembed', 'noframes', 'template', 'textarea', 'select', 'option',
    'title', 'head', 'svg', 'math', 'xmp', 'canvas', 'video', 'audio', 'picture',
    'button', 'datalist', 'portal', 'fencedframe',
  ]),
  // `a` keeps an http, https or mailto `href`; a table cell its spans; a
  // numbered list its start. Every other attribute goes: no class, style, id,
  // event handler or data attribute reaches the page.
  LINK_SCHEMES: Object.freeze(['http:', 'https:', 'mailto:']),
  VOID: Object.freeze(['br', 'hr']),
  // Read back from the editor and expected from the HTML: what a caller
  // checks without a second read.
  COUNTS: Object.freeze(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'headings', 'ol', 'ul', 'li', 'bold', 'paragraphs', 'chars']),
})

// Built from code points so this file stays ASCII (the gate forbids some of them typed).
const RICH_CH = (code) => String.fromCharCode(code)
const RICH_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: RICH_CH(0xa0),
  ndash: RICH_CH(0x2013), mdash: RICH_CH(0x2014), lsquo: RICH_CH(0x2018), rsquo: RICH_CH(0x2019),
  ldquo: RICH_CH(0x201c), rdquo: RICH_CH(0x201d), hellip: RICH_CH(0x2026), bull: RICH_CH(0x2022),
  middot: RICH_CH(0xb7), copy: RICH_CH(0xa9), reg: RICH_CH(0xae), trade: RICH_CH(0x2122),
  euro: RICH_CH(0x20ac), pound: RICH_CH(0xa3), yen: RICH_CH(0xa5), cent: RICH_CH(0xa2),
  deg: RICH_CH(0xb0), times: RICH_CH(0xd7), divide: RICH_CH(0xf7), sect: RICH_CH(0xa7), para: RICH_CH(0xb6),
})

// Control characters, spaces, zero-width marks and line separators: what a
// browser ignores in a URL's scheme, so what a scheme check has to strip first.
const RICH_URL_INVISIBLE = new RegExp(
  '[' + RICH_CH(0) + '-' + RICH_CH(0x20) + RICH_CH(0x7f) + '-' + RICH_CH(0x9f) +
    RICH_CH(0x200b) + '-' + RICH_CH(0x200f) + RICH_CH(0x2028) + RICH_CH(0x2029) + RICH_CH(0xfeff) + ']',
  'g'
)

// The names a browser still reads with no semicolon (the legacy references).
const RICH_LEGACY = new Set(['amp', 'lt', 'gt', 'quot', 'nbsp', 'copy', 'reg', 'middot', 'pound', 'yen', 'cent', 'deg', 'times', 'divide', 'sect', 'para'])

// As a browser decodes: a named reference with no semicolon only when it is a
// legacy one, and in an attribute not even then when '=' or a letter or digit
// follows ("?a=1&copy=2" stays as written).
function richDecode(s, inAttr = false) {
  return String(s).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31})(;?)/gi, (whole, body, semi, at, str) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return RICH_CH(0xfffd)
      return String.fromCodePoint(code)
    }
    const lower = body.toLowerCase()
    const named = RICH_ENTITIES[lower]
    if (named === undefined) return whole
    if (semi) return named
    if (!RICH_LEGACY.has(lower)) return whole
    if (inAttr && /[=a-z0-9]/i.test(str[at + whole.length] || '')) return whole
    return named
  })
}

function richEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** The link a sanitized `a` may keep, or null: http, https or mailto only. */
export function richSafeHref(raw) {
  const decoded = richDecode(raw, true)
  // The scheme is judged on a copy with every control character, space and
  // invisible mark stripped, which is how "java&#x09;script:" hides: a superset
  // of what a URL parser strips.
  const strict = decoded.replace(RICH_URL_INVISIBLE, '')
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(strict)
  if (!m || !RICH_TEXT.LINK_SCHEMES.includes(m[1].toLowerCase() + ':')) return null
  // What is written out is the link as a browser reads it: tabs and line
  // breaks removed, controls and spaces trimmed from the ends, nothing else
  // touched (a space inside a query stays). Its own scheme must be the one
  // judged, or the link goes.
  const value = decoded.replace(/[\t\n\r]/g, '').replace(new RegExp('^[' + RICH_CH(0) + '-' + RICH_CH(0x20) + ']+|[' + RICH_CH(0) + '-' + RICH_CH(0x20) + ']+$', 'g'), '')
  const own = /^([a-z][a-z0-9+.-]*):/i.exec(value)
  if (!own || own[1].toLowerCase() !== m[1].toLowerCase()) return null
  return value
}

function richEmptyCounts() {
  const c = {}
  for (const k of RICH_TEXT.COUNTS) c[k] = 0
  return c
}

/**
 * Formatted HTML reduced to the allowlist, rebuilt from its tokens.
 *
 * Nothing of the input is passed through as markup: every tag written out is
 * one of RICH_TEXT.TAGS written by this function, every attribute one of the
 * three it allows with its value escaped, and all text is escaped, so a
 * tokenizing difference from the browser's parser can change what is KEPT but
 * never let markup through. Comments, doctypes and processing instructions are
 * dropped; script, style, frames and the rest of DROP_WITH_CONTENT go with
 * their content up to their end tag (script, style and the other raw text
 * elements to the end of the input when never closed, as a browser reads
 * them); a void one, a self-closed svg or math, or any other one never closed
 * goes alone, so a stray tag never swallows the rest of the document.
 * Any other tag (span, font, img, input) is dropped and its text kept. No `img`
 * survives, so the insert can make the page fetch nothing.
 *
 * @returns {{ok:true, html:string, text:string, counts:object, dropped:number}|{ok:false, reason:string}}
 *   `text` is the plain text flavor of the same content (blocks on their own
 *   lines, list items marked and indented by depth), `counts` what an editor
 *   that kept the formatting would show (RICH_TEXT.COUNTS; a bold run is
 *   counted outside headings and header cells, once it holds visible text, as
 *   the read-back counts it), and `dropped` how many elements went with their
 *   content.
 */
export function sanitizeRichHtml(input) {
  if (typeof input !== 'string') return { ok: false, reason: 'not_a_string' }
  if (input.length > RICH_TEXT.MAX_HTML_CHARS) return { ok: false, reason: 'too_large' }
  const allowed = new Set(RICH_TEXT.TAGS)
  const dropped = new Set(RICH_TEXT.DROP_WITH_CONTENT)
  const voids = new Set(RICH_TEXT.VOID)
  const blockEnd = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre', 'tr', 'caption', 'table', 'ul', 'ol'])
  const counts = richEmptyCounts()
  const out = []
  const plain = []
  const stack = []
  const lists = []
  // One entry per open b or strong: `skip` inside a heading or header cell,
  // where the read-back does not count bold; `counted` once it held text.
  const bolds = []
  const voidDrops = new Set(['embed', 'frame'])
  const rawText = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'])
  const src = input
  let i = 0
  let droppedCount = 0

  const addText = (raw) => {
    if (!raw) return
    const text = richDecode(raw).split(RICH_CH(0)).join('')
    if (!text) return
    out.push(richEscape(text))
    const visible = text.replace(/\s/g, '').split(RICH_CH(0x200b)).join('').length
    counts.chars += visible
    if (visible) {
      const run = bolds.find((b) => !b.skip)
      if (run && !run.counted) {
        run.counted = true
        counts.bold += 1
      }
    }
    // Plain text collapses white space as a page shows it (a source line
    // break inside a paragraph is a space), except inside pre.
    let flat = stack.includes('pre') ? text : text.replace(/[ \t\n\r\f]+/g, ' ')
    const prev = plain.length ? plain[plain.length - 1] : '\n'
    if (/[ \t\n]$/.test(prev)) flat = flat.replace(/^ +/, '')
    if (flat) plain.push(flat)
  }
  // A block starts and ends on a line of its own, and never adds a blank one.
  const lineBreak = () => {
    if (plain.length && !plain[plain.length - 1].endsWith('\n')) plain.push('\n')
  }
  const close = (name) => {
    out.push(`</${name}>`)
    if (blockEnd.has(name)) lineBreak()
    if (name === 'ol' || name === 'ul') lists.pop()
    if (name === 'b' || name === 'strong') bolds.pop()
  }

  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      addText(src.slice(i))
      break
    }
    if (lt > i) addText(src.slice(i, lt))
    i = lt
    const next = src[i + 1] || ''
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4)
      i = end < 0 ? src.length : end + 3
      continue
    }
    if (next === '!' || next === '?' || (next === '/' && !/[a-z]/i.test(src[i + 2] || ''))) {
      const end = src.indexOf('>', i + 2)
      i = end < 0 ? src.length : end + 1
      continue
    }
    const closing = next === '/'
    const nameAt = closing ? i + 2 : i + 1
    if (!/[a-z]/i.test(src[nameAt] || '')) {
      addText('<')
      i += 1
      continue
    }
    // The tag: its name, then attributes up to the '>' that is not in quotes.
    let j = nameAt
    while (j < src.length && !/[\s/>]/.test(src[j])) j++
    const name = src.slice(nameAt, j).toLowerCase()
    const attrs = []
    let complete = false
    let selfClosed = false
    while (j < src.length) {
      const ch = src[j]
      if (ch === '>') {
        complete = true
        j++
        break
      }
      if (ch === '/' && src[j + 1] === '>') selfClosed = true
      if (/[\s/]/.test(ch)) {
        j++
        continue
      }
      let k = j
      while (k < src.length && !/[\s/>=]/.test(src[k])) k++
      if (k === j) k++ // a lone '=' where a name should be
      const attrName = src.slice(j, k).toLowerCase()
      j = k
      while (j < src.length && /\s/.test(src[j])) j++
      let value = ''
      if (src[j] === '=') {
        j++
        while (j < src.length && /\s/.test(src[j])) j++
        const q = src[j]
        if (q === '"' || q === "'") {
          const end = src.indexOf(q, j + 1)
          if (end < 0) {
            j = src.length
            break
          }
          value = src.slice(j + 1, end)
          j = end + 1
        } else {
          let e = j
          while (e < src.length && !/[\s>]/.test(src[e])) e++
          value = src.slice(j, e)
          j = e
        }
      }
      attrs.push([attrName, value])
    }
    i = j
    if (!complete) break // a tag the input never finished is dropped, and so is the rest

    if (closing) {
      if (!allowed.has(name) || voids.has(name)) continue
      const at = stack.lastIndexOf(name)
      if (at < 0) continue
      while (stack.length > at) close(stack.pop())
      continue
    }
    if (dropped.has(name)) {
      // A void one has no content, and "/>" closes only svg and math (HTML
      // ignores it on its own elements). A raw text element never closed
      // takes the rest of the input, as a browser reads it; any other one
      // never closed goes alone, and what follows it is read on as usual.
      if (voidDrops.has(name) || (selfClosed && (name === 'svg' || name === 'math'))) continue
      const re = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, 'ig')
      re.lastIndex = i
      const m = re.exec(src)
      if (m) {
        i = m.index + m[0].length
        droppedCount += 1
      } else if (rawText.has(name)) {
        i = src.length
        droppedCount += 1
      }
      continue
    }
    if (name === 'plaintext') break
    if (!allowed.has(name)) continue

    let kept = ''
    if (name === 'a') {
      const href = attrs.find(([n]) => n === 'href')
      const safe = href ? richSafeHref(href[1]) : null
      if (!safe) continue // a link with no safe target keeps its words, not its tag
      kept = ` href="${richEscape(safe)}"`
    } else if (name === 'td' || name === 'th') {
      for (const [n, v] of attrs) {
        if ((n === 'colspan' || n === 'rowspan') && /^\s*[1-9][0-9]?\s*$/.test(v)) kept += ` ${n}="${v.trim()}"`
      }
    } else if (name === 'ol') {
      const start = attrs.find(([n]) => n === 'start')
      if (start && /^\s*[0-9]{1,4}\s*$/.test(start[1])) kept = ` start="${Number(start[1])}"`
    }

    if (voids.has(name)) {
      out.push(`<${name}>`)
      if (name === 'br') plain.push('\n')
      continue
    }
    out.push(`<${name}${kept}>`)
    stack.push(name)
    if (blockEnd.has(name)) lineBreak()
    if (/^h[1-6]$/.test(name)) {
      counts[name] += 1
      counts.headings += 1
    } else if (name === 'ol' || name === 'ul') {
      counts[name] += 1
      lists.push({ kind: name, n: name === 'ol' && /start="(\d+)"/.test(kept) ? Number(/start="(\d+)"/.exec(kept)[1]) - 1 : 0 })
    } else if (name === 'li') {
      counts.li += 1
      const list = lists[lists.length - 1]
      const depth = Math.max(0, lists.length - 1)
      if (list && list.kind === 'ol') {
        list.n += 1
        plain.push(`${'  '.repeat(depth)}${list.n}. `)
      } else {
        plain.push(`${'  '.repeat(depth)}- `)
      }
    } else if (name === 'b' || name === 'strong') {
      bolds.push({ skip: stack.some((n) => n === 'th' || /^h[1-6]$/.test(n)), counted: false })
    } else if (name === 'p') {
      counts.paragraphs += 1
    } else if ((name === 'td' || name === 'th') && plain.length && !plain[plain.length - 1].endsWith('\n')) {
      plain.push('\t')
    }
  }
  while (stack.length) close(stack.pop())

  // Trailing spaces go; a line's leading indent (a nested list) stays.
  const text = plain
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '')
  return { ok: true, html: out.join(''), text, counts, dropped: droppedCount }
}

/**
 * What an insert did, from the editor's counts before and after it.
 *
 * `landed` is whether the editor changed AND holds more visible text than its
 * baseline: an editor that ignored the event leaves every count where it was,
 * and one that only deleted (or a collaborator's deletion) adds no text. A
 * "replace" whose new content counts exactly as the old one did reads as not
 * landed; the caller's read of the page settles that case. `formatted` is whether it kept the
 * formatting the HTML asked for: every heading and list item, and at least one
 * bold run when the HTML had bold (editors merge adjacent runs). With
 * `replaced`, the counts of the content the insert replaced, the baseline is
 * what was there without it.
 */
export function richVerdict(expected, before, after, replaced = null) {
  const num = (o, k) => (o && Number.isFinite(o[k]) ? o[k] : 0)
  const added = {}
  for (const k of RICH_TEXT.COUNTS) {
    const base = num(before, k) - (replaced ? num(replaced, k) : 0)
    added[k] = num(after, k) - Math.max(0, base)
  }
  const landed = RICH_TEXT.COUNTS.some((k) => num(after, k) !== num(before, k)) && added.chars > 0
  const formatted =
    landed &&
    added.headings >= num(expected, 'headings') &&
    added.li >= num(expected, 'li') &&
    (num(expected, 'bold') === 0 || added.bold >= 1)
  return { landed, formatted, added }
}
