import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadModules } from './load-app.mjs'

const { App, GlassesDisplay, sdk } = await loadModules()
const settle = () => new Promise((resolve) => setImmediate(resolve))
const list = { kind: 'list', header: 'Sessions', items: ['Example'] }
const strip = { kind: 'stripList', status: ['Sessions', '1 active'], settings: ['tap open', 'dbl back'], items: list.items }

test('an invalid startup recovers over an existing page, and probes a missing host once', async () => {
  for (const pageExists of [false, true]) {
    let rebuilds = 0
    const screen = new GlassesDisplay({
      createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.invalid,
      rebuildPageContainer: async () => { rebuilds++; return pageExists },
    })
    screen.render(list)
    assert.equal(await screen.init('Starting'), pageExists)
    screen.render(list)
    await settle()
    assert.equal(screen.showsList(list), pageExists)
    assert.equal(rebuilds, pageExists ? 2 : 1)
  }
})

test('fallback handles a rejected image layout and a repeatedly failing second image', async () => {
  // Supply only the canvas operations used to produce the strip; the device
  // independently accepts/rejects the pixel transfers.
  const previous = globalThis.OffscreenCanvas
  const ctx = new Proxy({
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    measureText: (s) => ({ width: s.length * 8 }),
  }, { get: (obj, key) => obj[key] ?? (() => {}) })
  globalThis.OffscreenCanvas = class { getContext() { return ctx } }
  try {
    for (const rejectLayout of [false, true]) {
      let imageBuilds = 0
      const images = []
      const screen = new GlassesDisplay({
        createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.success,
        rebuildPageContainer: async (layout) => {
          if (layout.imageObject?.length) { imageBuilds++; return !rejectLayout }
          return true
        },
        updateImageRawData: async ({ containerName }) => {
          images.push(containerName)
          return containerName === 'imgs' ? sdk.ImageRawDataUpdateResult.success : sdk.ImageRawDataUpdateResult.sendFailed
        },
      })
      screen.onImageFallback = () => screen.render(list)
      await screen.init()
      screen.render(strip)
      await settle()
      screen.render(strip)
      await settle()
      assert.deepEqual(images, rejectLayout ? [] : ['imgs', 'imgt', 'imgs', 'imgt'])
      assert.equal(imageBuilds, 2)
      assert.equal(screen.imageStrips, false)
      assert.equal(screen.showsList(list), true)
    }
  } finally { globalThis.OffscreenCanvas = previous }
})

test('all sessions and settings remain reachable within the firmware row cap', async () => {
  const app = new App()
  app.state = 'list'
  app.sessions = Array.from({ length: 48 }, (_, i) => ({ id: String(i), title: 'Example', workerStatus: 'idle' }))
  const screen = new GlassesDisplay({
    createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.success,
    rebuildPageContainer: async () => true,
  })
  await screen.init()
  app.glasses = screen
  app.render = () => screen.render(app.layout())
  const seen = []
  app.openSession = (sid) => seen.push(sid)
  app.render()
  for (let page = 0; page < 3; page++) {
    await settle()
    const rows = app.sessionRows()
    assert.ok(rows.length <= 20)
    assert.match(screen.listItems.at(-1), /Settings/)
    assert.equal(new Set(screen.listItems).size, rows.length)
    if (page === 2) {
      const before = seen.slice()
      // A tap on the preceding page arrives after this page has landed.
      app.onHubEvent({ listEvent: { currentSelectItemName: 'Next page ▶' } })
      app.onHubEvent({ listEvent: { currentSelectItemIndex: 0, currentSelectItemName: '☉ Settings' } })
      assert.deepEqual(seen, before)
    }
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i].sid) continue
      app.listSelectIndex = i
      app.onTap()
    }
    const next = rows.findIndex((r) => r.page === page + 1)
    if (next >= 0) {
      app.listSelectIndex = next
      app.onTap()
      app.listSelectIndex = 0
      app.onTap() // new page hasn't landed; ignore even if all labels match
    }
  }
  assert.deepEqual(seen, app.sessions.map((s) => s.id))
  app.listSelectIndex = screen.listItems.length - 1
  app.onTap()
  assert.equal(app.state, 'settings')
})

test('a session opens on its screen at once, and only a double tap acts before its history lands', async () => {
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [{ id: 'one', title: 'Example', workerStatus: 'idle' }]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  const shown = []
  app.render = () => shown.push(app.layout())
  const replies = []
  app.rc = {
    getSession: async (sid) => ({ id: sid, title: 'Example', workerStatus: 'idle' }),
    getHistoryPage: () => {
      const reply = Promise.withResolvers()
      replies.push(reply)
      return reply.promise
    },
    streamEvents: () => () => {},
    markRead: async () => {},
  }
  let opened = app.openSession('one')
  assert.equal(app.state, 'session')
  assert.match(shown.at(-1).body, /Opening session/)
  app.onTap()
  app.onScroll(-1)
  assert.equal(app.state, 'session')
  assert.match(shown.at(-1).body, /Opening session/)
  replies[0].resolve({ events: [] })
  await opened
  assert.equal(app.sid, 'one')
  assert.doesNotMatch(shown.at(-1).body, /Opening session/)

  // Back while opening: the late history does not bring the session back.
  app.onDoubleTap()
  opened = app.openSession('one')
  app.onDoubleTap()
  assert.equal(app.state, 'list')
  replies[1].resolve({ events: [] })
  await opened
  assert.equal(app.state, 'list')
  assert.equal(app.sid, null)
})

test('a session the list highlight rests on opens from its preload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [{ id: 'one', title: 'One', workerStatus: 'idle' }, { id: 'two', title: 'Two', workerStatus: 'idle' }]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  app.render = () => {}
  const fetched = []
  let failNext = false
  app.rc = {
    getSession: async (sid) => ({ id: sid, title: 'Example', workerStatus: 'idle' }),
    getHistoryPage: async (sid) => {
      fetched.push(sid)
      if (failNext) {
        failNext = false
        throw new Error('bridge unreachable')
      }
      return { events: [] }
    },
    streamEvents: () => () => {},
    markRead: async () => {},
  }
  app.go('list')
  t.mock.timers.tick(300)
  assert.deepEqual(fetched, ['one']) // the highlight starts on row 0
  app.listSelectIndex = 1
  app.schedulePreload()
  t.mock.timers.tick(299)
  assert.deepEqual(fetched, ['one']) // still moving
  t.mock.timers.tick(1)
  assert.deepEqual(fetched, ['one', 'two'])
  await app.openSession('two')
  assert.equal(app.sid, 'two')
  assert.deepEqual(fetched, ['one', 'two']) // opened from the preload

  // A failed preload is fetched again by the open.
  app.onDoubleTap()
  failNext = true
  t.mock.timers.tick(300)
  assert.deepEqual(fetched, ['one', 'two', 'one'])
  await app.openSession('one')
  assert.equal(app.sid, 'one')
  assert.deepEqual(fetched, ['one', 'two', 'one', 'one'])
})

test('a wake waits for the visible transcript before consuming taps or clearing unread', async () => {
  const app = new App()
  const reads = []
  const screen = new GlassesDisplay({
    createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.success,
    rebuildPageContainer: async () => true,
    textContainerUpgrade: async () => true,
  })
  await screen.init()
  app.glasses = screen
  app.sid = 'example'
  app.state = 'session'
  app.blanked = true
  app.rc = { markRead: async (sid) => reads.push(sid) }
  app.render = () => screen.render({ kind: 'text', content: app.blanked ? '' : app.state })
  screen.onPainted = () => app.onDisplayPainted()
  app.markRead()
  app.onHubEvent({ sysEvent: { eventType: sdk.OsEventTypeList.CLICK_EVENT } })
  app.onHubEvent({ sysEvent: { eventType: sdk.OsEventTypeList.CLICK_EVENT } })
  assert.equal(app.state, 'session')
  assert.deepEqual(reads, [])
  await settle()
  assert.deepEqual(reads, ['example'])
})

test('a refused sensor enable retries and a background transition closes a late enable', async () => {
  const app = new App()
  app.state = 'calibrate'
  app.render = () => {}
  const calls = []
  let ack
  app.bridge = { imuControl: async (enable) => {
    calls.push(enable)
    if (calls.length === 1) return false
    if (enable) return new Promise((resolve) => { ack = resolve })
    return true
  } }
  await app.syncImu()
  assert.equal(app.imuOn, false)
  await app.syncImu()
  assert.deepEqual(calls, [true])
  app.imuRetryAt = 0
  const retry = app.syncImu()
  app.foreground = false
  ack(true)
  await retry
  await settle()
  assert.deepEqual(calls, [true, true, false])
  assert.equal(app.imuOn, false)
})
