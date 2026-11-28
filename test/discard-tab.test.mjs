/**
 * discardTab puts one named background tab to sleep, and nothing else.
 *
 * chrome.tabs.discard with no tab id discards "the least important tab", a tab
 * the browser picks, so the op never calls it without one. It refuses a tab
 * the person is looking at (its window's active tab), a tab playing sound, and
 * a tab it cannot read. These tests drive the extension's operation against a
 * fake browser and assert on what reached chrome.tabs.discard.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { ERR, OPS, OP_TIER, TIER, BROWSER_OPS, RAW_TAB_ID_FIELD } from '../shared/protocol.mjs'

// chrome.storage's get and set, in memory: a key, a list of keys, or every key.
function fakeArea(seed = {}) {
  const data = JSON.parse(JSON.stringify(seed))
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return { ...data }
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys)
      const out = {}
      for (const k of list) if (k in data) out[k] = data[k]
      return out
    },
    async set(items) {
      Object.assign(data, JSON.parse(JSON.stringify(items)))
    },
  }
}

function fakeBrowser(tabs, { declines = false, storage = {} } = {}) {
  const byId = new Map(tabs.map((t) => [t.id, { windowId: 1, status: 'complete', active: false, audible: false, discarded: false, ...t }]))
  const state = { discards: [] }
  const chrome = {
    runtime: { lastError: null },
    tabs: {
      async get(id) {
        const t = byId.get(id)
        if (!t) throw new Error(`No tab with id: ${id}.`)
        return { ...t }
      },
      async query() {
        return [...byId.values()].map((t) => ({ ...t }))
      },
      async discard(id) {
        state.discards.push(id)
        if (id === undefined) return undefined
        if (declines) return undefined
        const t = byId.get(id)
        if (!t || t.active || t.discarded) return undefined
        // The browser gives a discarded tab a new id.
        byId.delete(id)
        const next = { ...t, id: id + 1000, discarded: true, status: 'unloaded' }
        byId.set(next.id, next)
        return { ...next }
      },
    },
    storage: {
      local: fakeArea(storage.local),
      session: fakeArea(storage.session),
    },
  }
  state.storage = chrome.storage
  return { chrome, state }
}

async function withBrowser(tabs, opts, fn) {
  const { chrome, state } = fakeBrowser(tabs, opts)
  const previous = globalThis.chrome
  globalThis.chrome = chrome
  try {
    const ops = await import(`../extension/lib/ops.js?discard=${Math.random()}`)
    return await fn(ops, state)
  } finally {
    globalThis.chrome = previous
  }
}

test('discardTab is a WRITE op that crosses into the extension', () => {
  assert.equal(OPS.DISCARD_TAB, 'discardTab')
  assert.equal(OP_TIER[OPS.DISCARD_TAB], TIER.WRITE)
  assert.ok(BROWSER_OPS.includes(OPS.DISCARD_TAB))
})

test('a background tab is discarded, and its new id is answered', async () => {
  await withBrowser([{ id: 5 }], {}, async (ops, state) => {
    const result = await ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 })
    assert.deepEqual(state.discards, [5])
    assert.equal(result.discarded, true)
    assert.equal(result.already, false)
    assert.equal(result[RAW_TAB_ID_FIELD], 1005, 'the browser renews the id; the answer carries the new one')
    assert.equal(result.replaced, true)
  })
})

test('no tab named is refused, and the browser is never asked to pick one', async () => {
  await withBrowser([{ id: 5 }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, {}), (err) => err.code === ERR.BAD_REQUEST)
    assert.deepEqual(state.discards, [])
  })
})

test('the active tab of its window is refused', async () => {
  await withBrowser([{ id: 5, active: true }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 }), (err) => err.code === ERR.BAD_REQUEST && /active tab/.test(err.message))
    assert.deepEqual(state.discards, [])
  })
})

test('an audible tab is refused', async () => {
  await withBrowser([{ id: 5, audible: true }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 }), (err) => err.code === ERR.BAD_REQUEST && /sound/.test(err.message))
    assert.deepEqual(state.discards, [])
  })
})

test('a tab marked not to be discarded is refused', async () => {
  await withBrowser([{ id: 5, autoDiscardable: false }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 }), (err) => err.code === ERR.BAD_REQUEST && /marked not to be discarded/.test(err.message))
    assert.deepEqual(state.discards, [])
  })
})

test('a tab that cannot be read is refused', async () => {
  await withBrowser([{ id: 5 }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 9 }), (err) => err.code === ERR.TAB_GONE)
    assert.deepEqual(state.discards, [])
  })
})

test('a tab already asleep is answered as asleep, with no second discard', async () => {
  await withBrowser([{ id: 5, discarded: true, status: 'unloaded' }], {}, async (ops, state) => {
    const result = await ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 })
    assert.deepEqual(state.discards, [])
    assert.equal(result.discarded, true)
    assert.equal(result.already, true)
    assert.equal(result[RAW_TAB_ID_FIELD], 5)
  })
})

test('a discard the browser declines is an error, never a claimed sleep', async () => {
  await withBrowser([{ id: 5 }], { declines: true }, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 }), (err) => err.code === ERR.EXT_ERROR && /did not discard/.test(err.message))
    assert.deepEqual(state.discards, [5])
  })
})

test('a tab whose sound state cannot be read is refused', async () => {
  await withBrowser([{ id: 5, audible: undefined }], {}, async (ops, state) => {
    await assert.rejects(ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 }), (err) => err.code === ERR.BAD_REQUEST && /sound/.test(err.message))
    assert.deepEqual(state.discards, [])
  })
})

test('a tab the browser restored and never loaded is asleep already, and the browser is not asked', async () => {
  await withBrowser([{ id: 5, status: 'unloaded' }], {}, async (ops, state) => {
    const result = await ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 })
    assert.deepEqual(state.discards, [])
    assert.equal(result.already, true)
    assert.equal(result.discarded, false, 'never loaded, not discarded: the answer says which')
    assert.equal(result.unloaded, true)
  })
})

test('a tab shown since the caller read it is refused when the caller names the time it read', async () => {
  await withBrowser([{ id: 5, lastAccessed: 2000 }], {}, async (ops, state) => {
    await assert.rejects(
      ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5, expectLastAccessed: 1000 }),
      (err) => err.code === ERR.BAD_REQUEST && /shown since/.test(err.message)
    )
    assert.deepEqual(state.discards, [])
  })
})

test('a tab not shown since the time the caller read is discarded', async () => {
  await withBrowser([{ id: 5, lastAccessed: 1000.4 }], {}, async (ops, state) => {
    const result = await ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5, expectLastAccessed: 1000 })
    assert.deepEqual(state.discards, [5])
    assert.equal(result.discarded, true)
  })
})

test("the renewed id carries the tab's open time and its opened-by-this-bridge mark", async () => {
  const storage = {
    local: { 'ages.opened': { 5: { at: 111, w: 1, i: 0, u: 'https://a.example/' }, 6: { at: 222, w: 1, i: 1, u: 'https://b.example/' } } },
    session: { 'ages.sessionKeyed': true, 'openOrFocus.opened': { 5: 'https://a.example/' } },
  }
  await withBrowser([{ id: 5 }, { id: 6 }], { storage }, async (ops, state) => {
    const result = await ops.runOp(OPS.DISCARD_TAB, { [RAW_TAB_ID_FIELD]: 5 })
    assert.equal(result[RAW_TAB_ID_FIELD], 1005)
    const ages = state.storage.local.data['ages.opened']
    assert.deepEqual(ages[1005], { at: 111, w: 1, i: 0, u: 'https://a.example/' }, 'the open time moves to the new id')
    assert.equal(ages[5], undefined, 'and leaves the old one')
    assert.deepEqual(ages[6], { at: 222, w: 1, i: 1, u: 'https://b.example/' }, 'no other entry changes')
    assert.deepEqual(state.storage.session.data['openOrFocus.opened'], { 1005: 'https://a.example/' })
  })
})
