# Recipe: formatted text into a rich text editor

`browser_insert_html` puts formatted content into a rich text editor in one
call and answers with what the editor kept. This page says how it does that,
which method each common editor family takes, and what to do when an editor
takes less than you sent.

## The call

```json
{
  "profile": "chrome-work",
  "tab": "<handle from browser_list_tabs>",
  "selector": ".ProseMirror",
  "html": "<h2>Scope</h2><p>The work covers <strong>three</strong> parts.</p><ol><li>Plan</li><li>Build</li><li>Hand over</li></ol>",
  "at": "end"
}
```

The answer, trimmed:

```json
{
  "landed": true,
  "formatted": true,
  "method": "paste",
  "family": "prosemirror",
  "expected": { "headings": 1, "li": 3, "bold": 1, "chars": 46 },
  "added": { "headings": 1, "li": 3, "bold": 1, "paragraphs": 4, "chars": 46 }
}
```

`paragraphs` counts the editor's own `p` elements, so it can exceed what was
sent: ProseMirror and TipTap wrap each list item's text in a `p`.

- `landed`: the editor changed and holds more visible text than before.
  `formatted`: it kept every heading and list item sent, and at least one
  bold run when bold was sent (bold inside a heading or header cell is not
  counted, on either side).
- `dropped`: elements removed with their content (script, media, form
  controls); the summary line says so when it is not zero.
- `family`: the editor the target looks like (`prosemirror`, `tiptap`,
  `quill`, `slate`, `draftjs`, `ckeditor5`, `lexical`, or `contenteditable`).
- `tried`: each method attempted, with its outcome and time.

## The methods

| Method | What it does | Tier |
|---|---|---|
| `paste` | Dispatches a `paste` event whose `clipboardData` is a `DataTransfer` holding `text/html` and `text/plain`. If no editor cancels it, dispatches the `beforeinput` event of type `insertFromPaste` with the same `dataTransfer`, which is what a real paste fires next. The editor's own paste handling parses the HTML into its own structure. | 1 (page script) |
| `insertHTML` | `document.execCommand('insertHTML')` at the selection. The browser writes the DOM; an editor that keeps its own model has to notice. | 1 |
| `insertText` | The plain text through the debugger's `Input.insertText`, one line at a time with a trusted Enter between lines. Lands anywhere a person can type; carries no formatting. | 2 (debugger) |
| `auto` | `paste`, then `insertHTML`, then `insertText`, moving on only when the page took nothing and nothing changed. | |

`auto` never runs a second method after one the page took (an editor
cancelled the paste to handle it, or `execCommand` acted) or one that changed
the editor, even when the formatting was not kept or no change showed: a
second method would put the content in a second time. A paste the page took
with no change seen is read back for up to ten seconds, then reported as
taken; read the page before retrying. If `landed` is true and `formatted` is false, undo in the editor
(`browser_press_keys` with `Control+Z`, `trusted: true`) and retry with a
named `method`.

The person's clipboard is never read or written. A trusted Ctrl+V would need
the clipboard written first, which overwrites whatever the person last copied.

## Editor families

Read from each editor's own paste handling code. None of them checks
`event.isTrusted` on paste, so the synthetic event is handled like a real one.

| Family | Where its paste is handled | Method |
|---|---|---|
| ProseMirror | the `paste` handler reads `clipboardData` `text/html` and `text/plain` | `paste` |
| TipTap | ProseMirror underneath | `paste` |
| Quill | a `paste` listener on its root reads `text/html` | `paste` |
| Slate (current) | the native `beforeinput` `insertFromPaste` reads `dataTransfer`; React's `onPaste` only for plain text | `paste` (its `beforeinput` step) |
| Slate (older releases) | React's `onPaste` | `paste` |
| Draft.js | `onPaste` reads `clipboardData` and parses its HTML | `paste` |
| CKEditor 5 | its clipboard observer maps `paste` to `clipboardInput`, `text/html` first | `paste` |
| Lexical | `paste` and `beforeinput` `insertFromPaste` both reach its paste command | `paste` |
| A plain `contenteditable` | the browser's own editing | `insertHTML` |

What each editor keeps depends on its schema: an editor with no third heading
level turns an `h3` into what it has, and one with no tables keeps their text.
`formatted` reports what it kept against what was sent.

## Placing the content

- `at: "selection"` (the default): where the caret or selection is, when it is
  inside the editor; otherwise the end of the target. Click into the editor
  first to choose the spot.
- `at: "end"`: after the target's last visible, editable text (never inside
  a `contenteditable="false"` island). When that text is a list item, most
  editors continue the list; name a block after the list, or put an empty
  paragraph there first, to start outside it.
- `at: "replace"`: in place of the target element's text. Name the element
  that holds only what should go (a placeholder paragraph, a block), not the
  whole editor, unless the whole editor is meant.
- An editor inside a same-origin iframe: `frame` is the iframe's selector in
  the top document, and `selector` is read inside it. With neither, focus is
  followed into same-origin frames. An editor in another site's frame is not
  reached.
- With no `ref` or `selector`, something must have focus: a page where
  nothing is focused is refused (`nothing_focused`), never guessed.
- Focus can move between placing the caret and the write (a dialog, a
  click). The write then refuses (`focus_left_editor`) and nothing is
  written; `insertText` checks before every line and Enter that focus is
  still in the editor and stops when it is not.

## What is kept from the HTML

Kept, with no attributes except the three noted: `h1` to `h6`, `p`, `div`,
`br`, `hr`, `ul`, `ol` (`start`), `li`, `blockquote`, `pre`, `code`,
`strong`, `b`, `em`, `i`, `u`, `s`, `strike`, `del`, `sub`, `sup`, `a`
(`href`, http, https or mailto only), `table`, `thead`, `tbody`, `tfoot`,
`tr`, `th` and `td` (`colspan`, `rowspan`), `caption`.

Dropped with their content, up to their end tag: `script`, `style`, frames,
`object`, `template`, `noscript`, form controls, `svg`, `math`, media.
`script`, `style`, `textarea` and the other raw text elements, never closed,
take the rest of the input with them, as a browser reads them. A void one
(`embed`), a self-closed `<svg/>` or `<math/>`, or any other one never closed
goes alone, and what follows it is kept as usual. Any other tag
(`span`, `font`, `img`) is dropped and its text kept. No `class`, `style`,
`id`, event handler or data attribute reaches the page, and no image, so the
insert makes the page fetch nothing.

## Limits

- Up to 200,000 characters of HTML, and one request (HTML and text, encoded)
  under the broker's 1 MiB frame toward the browser; split longer content
  into several inserts at `"end"`.
- `insertText` up to 150 lines, at about 0.6 s a line (a focus check and
  a trusted key or two). The request's time is sized from the line count; a
  run that cannot finish before the deadline never starts.
- A target must be an editable region (`contenteditable`). For an `input` or
  a `textarea`, use `browser_fill`.
- Never into a password or one-time-code field, with or without a recorded
  yes for the site.
- An editor that keeps its model away from page events (a canvas editor, an
  editor in another site's frame) is not reached; `browser_eval_js` on an
  armed profile can call such an editor's own API.
