# Security

## What this is, in one paragraph

This bridge lets an AI agent drive your real, logged-in browser. That is the
point of it, and it is also the whole risk: an agent that can click, type and
read inside your authenticated sessions can do what you can do there. The
design limits that in the ways listed in the README's Security section (no
network listener, a per-boot token, a required `profile` on every call, an
explicit arm for arbitrary JavaScript and for file uploads, a panic switch that works without the
agent's cooperation, an origin-only audit log). It does not and cannot protect
you from code already running as your user, and it does not make an agent
wise about what it reads on a page. Prompt injection is real; the tiering,
arming and panic controls exist to bound it, not to remove it.

## The one exception to the `file:` refusal

`file:` URLs are in `RESTRICTED_URL_PREFIXES` for a specific reason: navigating
is a WRITE-tier operation and reading a page is a READ-tier one, so without the
refusal an injected instruction could compose the two into an unarmed local-file
read, point a tab at a dotenv file or a key and read it straight back.

`browser_open_or_focus` is the single operation allowed past that refusal, and
only for a `file:` URL whose path ends in `.html` or `.htm`. Its whole job is
putting a rendered page in front of the person at the machine, and those pages
are local HTML files. The carve-out does not restore the read primitive, because
no arbitrary local file is reachable through it: a `.env`, a key, a cookie
database, a mailbox export and a plain text file all keep their refusal.

Three things back that up rather than resting on it:

- The rule is enforced twice, in the extension and again in the broker, because
  the broker is the point a compromised extension cannot talk its way past.
- Chromium refuses content-script injection into `file:` pages unless the
  operator turns on this extension's "Allow access to file URLs" toggle.
  Nothing in this repository requests it, sets it, or asks you to, so on a
  default install `browser_read_page` against such a tab fails.
- The audit log is unchanged: it records origin only, which for a `file:` URL
  is the scheme and an opaque marker. The path of a page opened this way is
  never written to the log, and never appears in an error message. It does come
  back in the operation's own result, alongside the tab handle, because the
  caller is the one that named it and a READ-tier `browser_list_tabs` already
  reports the address of every open tab; what the log and the errors promise is
  that the path is not written to disk or shown to anybody who did not already
  have it.

## Finding and moving a tab is not opening one

`browser_open_or_focus` may find a tab that is already showing ANY `file:`
address and move it to the far right of its window. It may OPEN or RELOAD only
the `.html` and `.htm` addresses above. Those are two different permissions and
the difference is the whole of the argument:

- The `file:` refusal exists because navigate (WRITE) and readPage (READ)
  compose into an unarmed local-file read primitive. **Finding a tab and moving
  it performs no navigation and no read**, so it cannot be either half of that
  composition. There is no step at which a local file is fetched, rendered or
  returned.
- **The address is not new information.** READ-tier `browser_list_tabs` already
  reports the URL of every open tab in a profile, so an agent that can call this
  could already see that the tab exists and what it is showing.
- **A reload is a navigation, so it is not attempted at all in this mode**, not
  attempted and reported as failed. That distinction is in the code and has a
  test named after it.
- **It closes nothing in this mode, ever.** The opened-by-us ledger is the only
  thing that may authorize a close, and this mode never creates a tab, so a
  ledger entry matching one of these tab ids can only mean a tab id was
  recycled. The mode therefore ignores the ledger entirely.

What this buys is worth stating because it is the reason to accept any of it: a
PDF a session just generated gets the same one-page-one-tab behavior as an HTML
report. The launcher opens the PDF itself the first time, because the bridge
refuses to, and every call after that moves the tab that already exists.

## A refused scheme, however it is spelled

The restricted list is checked as a set of SCHEMES as well as a set of text
prefixes. The prefix check alone was a rule about slashes, and the number of
slashes in a URL is not load-bearing:

- `file:` is a special scheme in the URL Standard, so `file:/C:/Users/me/.env`
  canonicalizes to `file:///C:/Users/me/.env`, and it does not start with the
  seven characters `file://`.
- `file:\\server\share\x` canonicalizes to `file://server/share/x`, a network
  path, and does not start with `file://` either.

Both slipped past the check before 0.4.0. Checked against a real browser rather
than reasoned about: `browser_navigate`, a WRITE-tier operation needing no arm,
accepted the one-slash form, Chromium canonicalized it, and the tab rendered the
local file, with its title returned in the result. That is the primitive the
refusal exists to prevent, reachable by deleting two characters. It is refused
now, on the scheme, with a test named after it.

## Telling one profile's extension to reload itself

`browser_reload_extension` asks the extension in one profile to call
`chrome.runtime.reload()`, which is exactly what the Reload arrow on the
browser's extensions page does. It exists because a browser reads an unpacked
extension's code once, when it loads it, so without it every release of this
project needs a human to click that arrow once per profile.

It is a WRITE-tier operation, audited like every other, and **refused unless the
install folder holds a different version from the one that profile is running.**
That gate is the security property, and it is enforced in the broker because the
broker is the only component that can evaluate it: an extension cannot see the
folder it was loaded from, since `getManifest()` returns the manifest it is
running rather than the file on disk.

Why it needs a gate at all, given that a reload restores the extension rather
than removing it:

- A reload clears `chrome.storage.session`, which holds the ledger
  `browser_open_or_focus` uses to know which tabs it opened. Afterwards the
  bridge no longer knows, so it will never close them. Repeated on demand, that
  is a way to make the bridge forget its own tabs.
- A reload re-registers the profile, which bumps the browser-session generation
  and invalidates every outstanding tab handle in **every other agent session**
  driving that browser. Repeated on demand, that is a way to disrupt other
  sessions' work.

Once per release, both costs are a fair price for not making a human click.
Unbounded, they are a nuisance primitive, so "there is genuinely new code to
load" is the only circumstance the operation is allowed in.

Two things it deliberately does not do. It does not report success from the
acknowledgement: reloading tears down the native-messaging port the answer
travels on, so the reply necessarily leaves before the reload happens, and only
the profile coming back on a different version proves it landed. And it is not
originable by a host connection, so an extension cannot ask the broker to reload
that same extension and bypass the gate a normal request is held to.

## Resuming from panic

Panic stops everything: every route dropped, everything disarmed, every call
refused. Until 1.1.0 the only way out was deleting the panic file by hand, and
the extension's popup could not even show the panic, because the broker
refused the extension's link while it was on. Now a person can resume from the
popup, with a press-and-hold, and nothing else can:

- **No agent can.** `resume` is a host-only operation in the contract. An MCP
  connection that sends it is dropped as a capability violation, there is no
  MCP tool for it, and `bridge_panic` refuses `on: false`. An emergency stop
  the agent could clear is not an emergency stop.
- **Only the popup page can ask.** The extension's worker takes the request
  only from its own `popup/index.html`. A content script carries the
  extension's id but the browser stamps the page's address on its messages, so
  it is refused, and so is the Board, which can trip panic but not clear it.
- **Only a held extension link can carry it.** During panic the broker answers
  an extension's registration with `E_PANIC` and holds the connection with no
  route: it can read the board and ask to resume, and nothing on it can reach
  a browser. A connection that never registered is refused.

What this does not change: the panic file is still the control that works
without anybody's cooperation, and code running as your user can delete it
(or speak the host's role, having read the token) exactly as before. The
property kept is that the bridge's own request paths have one way to clear
panic, and it is a person holding a button in the popup.

## Password and one-time-code fields

An agent that can type into a logged-in browser can type a password into a
signup form. A fill or key press into a password or one-time-code field is
therefore refused with `E_SECRET_FIELD` unless the agent session carries a
**receipt** pointing at a recorded yes for that site.

- **Which fields.** Judged from what the page says about the field:
  `type="password"`, an `autocomplete` of `new-password`, `current-password`
  or `one-time-code`, or a name, id or label that says password, passcode,
  PIN, OTP, 2FA, MFA, one-time, verification code or security code.
- **Where the keys land.** A trusted key types into whatever has focus when it
  lands, so the check follows focus: the focused element, into shadow roots
  (closed ones too) and frames; again after a selector is focused (an element
  that cannot take focus leaves it where it was); and again before every key
  after the first, because Tab and Enter move focus and so do page scripts, on
  a plain character (auto-advance) or a moment after an Enter. Focus inside
  another site's frame is read by asking that frame, and judged by that
  frame's own site. A frame that cannot be read (a sandbox, a browser page),
  an `<embed>` other than a PDF viewer, or a nesting deeper than the walk goes
  counts as a secret field and is refused even with a recorded yes. Two frames
  that report the same field are one field. After an Enter the check waits for
  the navigation to finish, and a page that cannot be read is waited for
  (about two seconds), never typed into unseen. Once a sequence has typed into
  a password field, the rest of its keys stay on that site: focus that moves
  to another site's frame stops it. A sequence also stops at its deadline, so
  it never types on after the caller was told it timed out. A refusal
  mid-sequence says how many keys were already sent, never which, and never
  quotes the browser's error. Untrusted key events cannot type at all, so they
  are checked where they are sent: the selected element or the top document's
  focused one. The browser reports no focus inside a window that is not in
  front, so a field in another site's frame there is refused, not typed into.
- **The receipt.** The session's own configuration, never a tool argument:
  the MCP server reads it from `BRIDGE_ACCOUNT_WORD` (or the variable
  `BRIDGE_ACCOUNT_WORD_ENV` names) and forwards it on `browser_fill` and
  `browser_press_keys` only. It is the path of a Markdown drop file inside the
  one folder named in `account-word.json` in the state directory
  (`{"folder": "...", "ignoreWords": [...]}`), and the file must carry a line
  `ACCOUNT WORD: <service> ...`. No folder configured means no receipt is
  accepted, which is the default.
- **The grant.** The broker reads the file (inside the folder on its real
  path, a regular file, at most 256 KB), strips any grant the caller sent, and
  forwards only the file name and the services it names. The extension lets a
  secret field through only when a service names the site of the page it
  probed: a service with a dot is a domain and matches itself and its
  subdomains (a registry or shared-hosting suffix such as `co.uk`, `gov.au` or
  `github.io` matches nothing); one without is a brand and matches only its
  `.com` and that domain's subdomains. So `ledgerly` covers
  `accounts.ledgerly.com`, never `ledgerly.xyz`, `ledgerly.co.uk`,
  `ledgerly.login-check.example`, a developer port on somebody's `.dev` or a
  customer site on a shared host, because who holds those cannot be told from
  the name. A site anywhere else is written as its domain
  (`ACCOUNT WORD: ledgerly.co.uk`). An address (`10.0.0.1`) matches only
  itself. The audit line records the receipt's file name, never its path or
  contents.

- **Reading one.** What such a field holds is never returned: a snapshot marks
  it and gives no value, HTML comes back with `[hidden: password box]` in its
  place, and so does an evaluated expression's answer or error, in any mix of
  the spellings HTML, JSON and an address give a character, up to four inside
  one another (JSON in JSON in an attribute is three). Where a text is built so
  that this cannot be checked in bounded time, none of it is given. The limits: a
  value under four characters inside a longer text is hidden only where it is
  three characters in double quotes (in HTML, not an attribute of another
  element, such as `width="739"`). An ordinary word in a box that only a name
  such as `pin` makes one (`pin-draft-title`) is hidden as itself, not wherever
  that word stands in the page. A screenshot
  is a picture of the page: a password the page shows as text is in it.

What it does not defend, stated plainly:

- **An armed profile.** `browser_eval_js` runs arbitrary JavaScript, which can
  set any field, and can hand back a field's value rebuilt in another form
  (reversed, split into letters), which is not recognized. Arming is its own human-gated step; keep `bridge_arm` off
  every auto-approve list.
- **An agent that can write files.** The broker believes any `.md` file in the
  folder that carries the line, and a receipt never expires. An agent with
  shell or file access can write one, or point its own session at an old one,
  as can any code running as your user (which can also drive the browser
  without this bridge). The guard binds an agent that has only the bridge's
  tools; keep the drop folder out of reach of the sessions it governs, and
  remove a drop file once its account exists.
- **A brand that hosts its customers on its own `.com`.** A bare name covers
  every subdomain of the brand's `.com`. Where the brand gives customers pages
  there and is not on the list of shared hosts, write the exact sign-in domain
  instead of the name.
- **A field that hides what it is.** A page that collects a password in a
  field with no password type, no matching autocomplete and no label words is
  not recognized. Most sign-in and sign-up forms say what their fields are,
  because password managers depend on it.

## Formatted text into an editor

`browser_insert_html` writes caller-supplied HTML into a page, which is the
shape of a script injection, so its rails are these:

- **The page never receives the caller's markup.** The extension rebuilds the
  HTML from its tokens before anything is sent to the page
  (`sanitizeRichHtml` in the contract): only formatting tags, with no
  attribute but an http, https or mailto `href`, a cell's spans and a list's
  start, and all text escaped. Script, style, frames, form controls, `svg`,
  `math` and the rest go with their content; images go, so an insert makes
  the page fetch nothing. A tokenizing difference from the browser can change
  what is kept, never let markup through, because nothing is passed through.
- **A WRITE, not an armed op.** It sits beside `browser_fill`: the caller runs
  no code, and what reaches the page is the extension's own markup inside a
  paste event (or `execCommand`) aimed at an editable region. Arming it would
  put a human in front of every document an agent formats, which is the step
  it exists to remove; an editor's own API (main-world code) stays behind the
  arm rail with `browser_eval_js`.
- **Never into a secret field.** The target is judged by the password guard
  before any write, and the focus before every trusted line of the plain-text
  method, with no grant read whatever the call carries; the MCP tool sends no
  account word.
- **Only into the editor judged.** The write refuses when focus has moved to
  another element or the selection has left the editor since the caret was
  placed, and the plain-text method checks before every line and every Enter
  that focus is still in that editor, so a trusted Enter never presses a
  dialog's button or sends a chat line. With no target named and nothing
  focused, the call is refused rather than aimed at the page's first editor.
- **Never twice, never after the deadline.** `auto` moves to another method
  only when the page took nothing and nothing changed, no method starts after
  the operation's deadline, and a typing run that cannot finish never starts.
- **No clipboard.** The person's clipboard is never read or written.

## Uploading a file

`browser_upload_file` sends a file from this machine to a website. That is the
move a poisoned page would most like an agent to make ("attach your SSH key to
this support form"), so the tool runs only behind three rails, checked by the
broker, and a refusal names the rail that refused.

- **The arm rail.** The profile must be armed, with the same arm as
  `browser_eval_js`: one profile, a bounded window, refused with
  `E_NOT_ARMED` otherwise, and refused outright for an unclaimed profile.
- **The audit rail.** Before any file is opened, the broker checks that the
  audit log can take a line. Before the bytes leave, it writes the upload's
  send line (stage `send`: the tab handle and each file by its bare name and
  size) and refuses with `E_UPLOAD_REFUSED` when that write fails. Everywhere
  else in the bridge a failed audit write never fails the operation it
  describes; an upload is the exception, so a crash or a kill after the send
  still leaves its line. When the browser answers, the completion line adds
  the site's origin and the outcome. Never a path and never the contents. A
  refused upload is logged too, with the bare names the caller gave.
- **The folder rail.** Only files inside the one folder named in `upload.json`
  in the state directory (`{"folder": "<absolute path>"}`) are read. No file
  there means no folder and every upload refused, which is the default. Each
  path, a bare name, a relative path or an absolute one, must lie inside the
  folder as written and again once resolved to its real path, so `..`, a
  symlink and a junction that lead out are refused, and on Windows so is a
  path naming an alternate data stream (`report.pdf:hidden`), a hidden part of
  a file that every other check would pass. It must be a regular file,
  and it is opened once and checked to be the file its path resolved to, so a
  swap between the check and the read is refused. At most 10 files and 20 MB
  together. A refusal names the file by its bare name and never echoes the
  folder or any other path.

Why the broker reads the bytes rather than handing the browser a path:
Chromium's own way to set a file input from a path (the DevTools protocol's
`DOM.setFileInputFiles`) has the browser read whatever path it is given, and
Chromium allows that for an extension only when the operator turns on "Allow
access to file URLs" for it. Turning that on would open every local file to the
extension, and nothing here asks for it. Instead the extension receives bytes
under bare names, builds `File` objects, sets them on the input through a
`DataTransfer` and fires `input` and `change`, which is how Playwright sets
files from a buffer. A `files` payload sent by a caller is thrown away by the
broker, so the only bytes that can reach a page are bytes it read from the
folder.

What it does not defend, stated plainly:

- **An agent that can arm.** `bridge_arm` is an agent tool. Its description
  tells the agent to ask you, and your client's approval prompt is the human
  step; keep `bridge_arm` off every auto-approve list.
- **An agent that can write files.** The broker uploads whatever is in the
  folder, and reads `upload.json` on every upload. An agent with shell or file
  access can copy a secret into the folder first, or rewrite `upload.json` to
  name another folder, as can any code running as your user. Keep the folder
  and the state directory out of reach of the sessions that can upload, put in
  the folder only what you mean to send, and empty it afterwards.
- **What the page does with the file.** The tool fills the input and does not
  submit the form, but a page's own script can send a file the moment it
  lands. The site you upload to is the site that receives it.
- **Frames.** Inputs are set in the page's main frame only. An upload box
  inside an iframe is not reachable, by the main-frame rule every page
  operation follows rather than by a guard of its own.

## Grouping tabs

The tab group operations are WRITE tier, like sorting a window: audited,
refused while the panic switch is on, no arm. What they can do is rearrange a
tab strip, which a person can undo by dragging; what they cannot do is the
point of the tier:

- **No content.** Listing groups returns titles, colors and tab handles; no
  page is read and no address is returned that `browser_list_tabs` does not
  already return.
- **No navigation, no close, no reload, no activation.** None of the six calls
  a tab API that does any of these. Collapsing a group that holds the active
  tab would make the browser activate another tab, so that collapse is skipped.
  The one exception is the gather's window move, and it is said: a tab moved
  to another window arrives unselected, but when it was the active tab of the
  window it left, the browser shows another tab there (a discarded one reloads
  when shown). The result names those windows in `reshown`.
- **No movement between profiles, and between windows only by name.** A group
  is made in its tabs' own window and tabs from two windows are refused. The
  window argument of the tab move API is passed by one operation only,
  `browser_gather_group`, with the window the caller named, and only for tabs
  in a group of one exact title. The group move API is never given a window:
  on 2026-10-06 its first cross-window call closed a real browser. The browser
  itself refuses a move to a window of another profile. A window the gather
  leaves with no tabs is closed by the browser and named in `emptied`; nothing
  else closes, and no tab does.
- **Group ids are NOT scoped like tab ids.** They are the browser's own
  numbers, passed through as they are, the same as the window ids
  `browser_sort_window` takes. The call acts only in the profile it names, but
  an id copied from another profile's listing is not refused there: in another
  browser it may name an unrelated group, which would then be renamed, moved
  within its window, collapsed or ungrouped. The damage is bounded by the four
  rules above (nothing closes, navigates or changes window) and undone by
  dragging. List groups in the profile you act on.

`browser_discard_tab` is WRITE tier too: audited, refused while the panic
switch is on, no arm. It unloads one named tab's page and keeps the tab in its
place; the browser loads it again when it is shown. It always names a tab, so
the browser's own "discard the least important tab" path is never reached, and
it refuses a window's active tab, a tab playing sound or whose sound state
cannot be read, and a tab marked not to be discarded. What it cannot see is
unsaved input: a form typed into and not sent is lost when the page unloads, so
a caller sends only a tab it knows nobody has typed into since the page loaded,
and passes the `lastAccessed` it planned from as `expectLastAccessed`, so a tab
shown since the caller's read is refused in the same step that would discard it.

`scripts/group-tabs.mjs` narrows this further: its client refuses every
operation except list, group, update and move, refuses raw tab ids, and so
cannot ungroup, close or navigate even if the script itself were wrong. A plan
that names a host window adds the gather to that list, and the client refuses
a gather into any other window.

## Sign-in pages never see the debugger

Some sign-in pages, Google's among them, refuse a browser that has a debugger
attached, for the whole page load, with a message that blames JavaScript. The
bridge never attaches its debugger to a page on one of the hosts in
`SIGN_IN_HOSTS` (the contract): a trusted click, a typed fill, a full-page
screenshot or an evaluation that would need it is refused with
`E_UNSUPPORTED`, and the tier 1 path still works. The check reads the tab's
address and its pending address, so a navigation in flight counts.

A tab the bridge already holds is let go the moment it starts loading one of
those hosts: the extension watches main-frame requests to them
(`chrome.webRequest.onBeforeRequest`, which reads no header and blocks
nothing) and detaches, with a second check on every address change. From that
request until the tab lands on another address the tab is marked as signing
in, so an operation that tries to attach again while a redirect is still
showing the old address is refused too. Hosts are matched exactly, never by
suffix, so a lookalike address is not exempted and an ordinary page on the
same company's other hosts is not affected.

One limit: the check is on the tab's own page. A sign-in frame embedded in
another page (a "Sign in with" button, a silent renewal frame) is not
detected, because detaching for every such frame would take the debugger away
from every page that embeds one. The debugger is attached to the tab's page,
not to those frames.

## The token relay

Some web apps sign their own API calls with a short-lived bearer token the
page mints from the signed-in session. The relay lets a tool on the operator's
own machine keep a copy of that token fresh with nobody copying it: the
extension watches the app's own requests for the header and hands each newer
token to the broker, which writes it to one file the operator named.

It is off unless the operator writes `token-relay.json` in the bridge's state
folder, and what it can do is bounded by the code, not by that file:

- **One profile, claimed.** A relay names one profile. The broker tells only
  that profile's extension, and only once the profile is claimed; every other
  profile registers no request listener at all.
- **Only the extension may hand over a token.** `relayToken` is a host-only
  operation (`HOST_ONLY_OPS`), resolved to the connection's own profile; an
  agent connected through the MCP server cannot originate it.
- **Only the app's own requests.** The request must go to an address the relay
  names and come from a page whose origin it names exactly. The listener asks
  for request headers without `extraHeaders`, so cookies are not in what it
  sees.
- **Only a token that looks like one.** A JSON Web Token that says when it was
  issued (no later than five minutes past this machine's clock), alive for at
  least ten more minutes, living no longer than the relay's cap
  (`maxLifetimeHours`, at most fourteen days), and carrying every claim the
  operator named (a user id, for example). A token for another account is
  refused.
- **Ordered by issue time, so a forgery does not stick.** Nobody here holds the
  app's key, so a signature cannot be checked, and a script running on the
  app's own page (an armed agent's `browser_eval_js` there, or a third-party
  script the page loads) can make the page send any header it likes. What it
  gets is bounded: the token must pass every check above, and only a token
  issued later than the one in the file replaces it, so the next token the app
  really mints replaces a forged one. With the keep-alive on, that happens
  within the renewal margin at the latest. An old tab cannot overwrite a newer
  token, and a refused or expired token never empties the file.
- **Written once, nowhere else.** The broker writes one token at a time per
  file, through a temporary file in the same folder that is renamed over the
  target and removed whatever happens, never creates the folder, and never
  logs, audits, echoes or returns the token. The extension keeps only when the
  token was issued and when it expires. The broker's log records the relay's
  name, the profile, whether it wrote, and those two times; a relay the
  settings file got wrong is named there with what is wrong.
- **Panic stops it.** A profile held through panic is told no relays, so it
  watches nothing and its keep-alive tab is left alone.

The keep-alive is optional per relay: one pinned tab of the app, opened in the
background in a window that is already open (never a new window), marked not
to be discarded, and reloaded only when the newest token is within the
relay's renewal margin (never earlier than halfway through the token's life),
at most every thirty minutes. With no window open it waits; when its tab is
closed it opens at most one new one a day. Its tab is the one it opened in
this browser session, or after a restart the pinned tab still showing its
address or the address it last landed on. A tab of its own that wandered to
another page of the app is sent back to the keep-alive address rather than
reloaded where it is; one that left the app, a sign-in page say, is left
alone; one a person is looking at is left until the next check.

What it cannot do is wake a stopped extension worker: the requests it watches
come from settings, so its listener is added after the worker starts, and a
request made while the worker is stopped is missed. The browser's native
messaging port and the extension's alarm keep the worker running, and the next
request after a restart is seen.

The token is a credential to whatever API it signs. Treat the file it is
written to as you treat that credential, and name a relay only for an account
whose own tool needs it.

## Reporting a vulnerability

Open a private security advisory on the GitHub repository (Security tab,
"Report a vulnerability"), or email the maintainer through the address on the
GitHub profile. Please include the platform, the browser and version, and the
steps to reproduce. You will get an acknowledgement within a few days.

Please do not open a public issue for something that lets an untrusted page or
another local user reach the bridge.

## Supported versions

Only the latest release on `main` receives fixes.
