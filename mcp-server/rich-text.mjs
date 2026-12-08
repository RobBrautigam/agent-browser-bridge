/**
 * browser_insert_html's request and its one-line summary.
 *
 * Formatted text travels as a FILL in mode "html" (RICH_TEXT.MODE), so a
 * broker already running passes it as it passes every fill. It never carries
 * the session's account word: formatted text is never written into a password
 * or one-time-code field, and the extension refuses such a field without a
 * grant, so no receipt is offered for one.
 *
 * Nothing here writes to stdout: stdout is the MCP protocol.
 */

import { MAX_TO_BROWSER_BYTES } from '../shared/framing.mjs'
import { ERR, OPS, RICH_TEXT, TIMING, sanitizeRichHtml } from '../shared/protocol.mjs'
import { BridgeError } from './client.mjs'

/** Room left in a frame for the envelope the broker adds around the arguments. */
const FRAME_HEADROOM_BYTES = 16 * 1024
/** The time an insert gets before any typing: two methods, each placed, written and read back. */
const INSERT_BASE_MS = 40_000

/**
 * The time one insert may take: the base, plus about RICH_TEXT.LINE_MS a line
 * when "insertText" may run, up to the longest an operation may run.
 */
export function insertTimeoutMs({ html, text, method }) {
  const m = method ?? 'auto'
  if (m !== 'auto' && m !== 'insertText') return INSERT_BASE_MS
  let plain = typeof text === 'string' && text.trim() ? text : ''
  if (!plain && typeof html === 'string') {
    const clean = sanitizeRichHtml(html)
    plain = clean.ok ? clean.text : ''
  }
  const lines = Math.min(RICH_TEXT.MAX_TEXT_LINES, plain ? plain.split(/\r\n?|\n/).length : 0)
  return Math.min(TIMING.OP_TIMEOUT_MAX, INSERT_BASE_MS + lines * RICH_TEXT.LINE_MS)
}

/** The broker request for one insert. */
export function insertHtmlRequest({ profile, tab, ref, selector, frame, html, text, method, at, waitMs }) {
  const args = {
    tab,
    ref: ref ?? null,
    selector: selector ?? null,
    frame: frame ?? null,
    mode: RICH_TEXT.MODE,
    html,
    text: text ?? null,
    method: method ?? 'auto',
    at: at ?? 'selection',
  }
  if (Number.isFinite(waitMs)) args.waitMs = waitMs
  return { op: OPS.FILL, profile, args, timeoutMs: insertTimeoutMs({ html, text, method }) }
}

/**
 * Send one insert through a broker client and answer with its result. A
 * request too large for one frame toward the browser is refused here, with
 * the reason, rather than by the broker's generic size error.
 */
export async function insertHtml(client, params) {
  const request = insertHtmlRequest(params)
  const bytes = Buffer.byteLength(JSON.stringify(request.args), 'utf8')
  if (bytes > MAX_TO_BROWSER_BYTES - FRAME_HEADROOM_BYTES) {
    throw new BridgeError(
      ERR.BAD_REQUEST,
      `This insert is ${bytes} bytes once encoded; one request carries at most ${MAX_TO_BROWSER_BYTES - FRAME_HEADROOM_BYTES}. Split the content into several inserts at "end".`
    )
  }
  return client.request(request)
}

/** The line a model reads first: what landed, by which method, and what the editor kept. */
export function summarizeInsert(result, { profile, tab }) {
  const where = `${profile} ${tab}`
  const lost = result && result.dropped > 0 ? ` ${result.dropped} element(s) the bridge does not keep (script, media, form controls and the like) went with their content.` : ''
  if (!result || !result.landed) {
    const tried = Array.isArray(result?.tried) ? result.tried.map((t) => t.method).join(', ') : 'nothing'
    const took = Array.isArray(result?.tried) && result.tried.some((t) => t.claimed)
    if (took) {
      return `The editor in ${where} took the insert (${tried}) but showed no added text: read the page before retrying, since a second insert may double it.${lost}`
    }
    return `Nothing landed in ${where}: the editor took none of ${tried}. Check the target, or click into the editor and retry.${lost}`
  }
  const kept = result.added || {}
  const parts = [
    `${kept.headings ?? 0} heading(s)`,
    `${kept.li ?? 0} list item(s)`,
    `${kept.bold ?? 0} bold run(s)`,
    `${kept.chars ?? 0} characters`,
  ]
  const shape = result.formatted ? 'with its formatting' : 'WITHOUT all of its formatting'
  return `Inserted into ${where} by "${result.method}" ${shape}: added ${parts.join(', ')}.${lost}`
}
