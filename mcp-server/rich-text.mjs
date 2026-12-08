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

import { OPS, RICH_TEXT } from '../shared/protocol.mjs'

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
  return { op: OPS.FILL, profile, args }
}

/** Send one insert through a broker client and answer with its result. */
export async function insertHtml(client, params) {
  return client.request(insertHtmlRequest(params))
}

/** The line a model reads first: what landed, by which method, and what the editor kept. */
export function summarizeInsert(result, { profile, tab }) {
  const where = `${profile} ${tab}`
  if (!result || !result.landed) {
    const tried = Array.isArray(result?.tried) ? result.tried.map((t) => t.method).join(', ') : 'nothing'
    return `Nothing landed in ${where}: the editor took none of ${tried}. Check the target, or click into the editor and retry.`
  }
  const kept = result.added || {}
  const parts = [
    `${kept.headings ?? 0} heading(s)`,
    `${kept.li ?? 0} list item(s)`,
    `${kept.bold ?? 0} bold run(s)`,
    `${kept.chars ?? 0} characters`,
  ]
  const shape = result.formatted ? 'with its formatting' : 'WITHOUT all of its formatting'
  return `Inserted into ${where} by "${result.method}" ${shape}: added ${parts.join(', ')}.`
}
