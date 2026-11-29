import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadModules } from './load-app.mjs'

const { App, GlassesDisplay, BridgeError, sdk } = await loadModules()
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
  const boxes = []
  const ctx = new Proxy({
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    measureText: (s) => ({ width: s.length * 8 }),
    roundRect: (x, _y, w) => boxes.push([x - 0.5, x + w + 0.5]),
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

    // The image with the status text goes first: the status image under a
    // session's full settings box, the first image beside a menu's short hints.
    const images = []
    const screen = new GlassesDisplay({
      createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.success,
      rebuildPageContainer: async () => true,
      updateImageRawData: async ({ containerName }) => (images.push(containerName), sdk.ImageRawDataUpdateResult.success),
    })
    await screen.init()
    boxes.length = 0
    screen.render({ kind: 'strip', status: ['Example', 'tap menu'], settings: ['model', 'ctx 9%'], body: '' })
    await settle()
    // The mark, the status box with the whole second image, the settings box
    // between them: the images are cut in the gaps.
    assert.deepEqual(boxes, [[0, 71], [288, 576], [75, 284]])
    screen.render({ ...strip, fitSettings: true })
    await settle()
    assert.deepEqual(images, ['imgs', 'imgt', 'imgt', 'imgs'])
  } finally { globalThis.OffscreenCanvas = previous }
})

test('all sessions and settings remain reachable within the firmware row cap', async () => {
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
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
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 86_400_000 })
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [{ id: 'one', title: 'One', workerStatus: 'idle' }, { id: 'two', title: 'Two', workerStatus: 'idle' }]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  const painted = []
  app.render = () => painted.push(app.sid)
  const fetched = []
  let failNext = false
  const history = async (sid) => {
    fetched.push(sid)
    if (failNext) {
      failNext = false
      throw new Error('bridge unreachable')
    }
    return { events: [] }
  }
  app.rc = {
    getSession: async (sid) => ({ id: sid, title: 'Example', workerStatus: 'running' }),
    getHistoryPage: history,
    streamEvents: () => () => {},
    markRead: async () => {},
  }
  const rest = async (row) => {
    if (app.state !== 'list') app.onDoubleTap()
    app.listSelectIndex = row
    app.schedulePreload()
    t.mock.timers.tick(300)
    await settle()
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
  await settle() // it arrives
  painted.length = 0
  await app.openSession('two')
  assert.equal(app.sid, 'two')
  assert.deepEqual(fetched, ['one', 'two']) // opened from the preload,
  assert.deepEqual([...new Set(painted)], ['two']) // with nothing drawn before the session was in,
  assert.equal(app.session, app.sessions[1]) // as the list knows it

  // A failed preload is fetched again by the open.
  failNext = true
  await rest(0)
  assert.deepEqual(fetched.splice(0), ['one', 'two', 'one'])
  await app.openSession('one')
  assert.equal(app.sid, 'one')
  assert.deepEqual(fetched.splice(0), ['one'])

  // So are another row's and one grown stale.
  await rest(0)
  await app.openSession('two')
  assert.deepEqual(fetched.splice(0), ['one', 'two'])
  await rest(0)
  t.mock.timers.tick(30_000) // by the wall clock, which runs on while the phone sleeps
  await app.openSession('one')
  assert.deepEqual(fetched.splice(0), ['one', 'one'])
  await rest(0)
  t.mock.timers.setTime(Date.now() - 3_600_000) // the clock was set back: its age is unknown
  await app.openSession('one')
  assert.deepEqual(fetched.splice(0), ['one', 'one'])

  // One still on its way is raced by a read made now. It may never answer...
  const replies = []
  app.rc.getHistoryPage = (sid) => {
    fetched.push(sid)
    const reply = Promise.withResolvers()
    replies.push(reply)
    return reply.promise
  }
  await rest(0)
  let opened = app.openSession('one')
  assert.deepEqual(fetched.splice(0), ['one', 'one'])
  replies[1].resolve({ events: [] })
  await opened
  assert.equal(app.sid, 'one')
  // ...or answer first, and then it serves,
  await rest(0)
  opened = app.openSession('one')
  replies[2].resolve({ events: [] })
  await opened
  assert.equal(app.sid, 'one')
  // unless what it shows is a blocked session: that is read now, whatever its age.
  const running = app.rc.getSession
  app.rc.getSession = async (sid) => ({ id: sid, workerStatus: 'requires_action' })
  await rest(0)
  app.rc.getSession = running
  opened = app.openSession('one')
  replies[4].resolve({ events: [] })
  await settle()
  assert.equal(app.sid, null)
  replies[5].resolve({ events: [] })
  await opened
  assert.equal(app.session.workerStatus, 'running')
  // And when the read made now fails, the open does, however long the preload is out.
  await rest(0)
  opened = app.openSession('one')
  replies[7].reject(new Error('bridge unreachable'))
  await opened
  assert.equal(app.state, 'error')
  app.state = 'list'

  // A preload from another bridge is not this one's.
  app.rc.getHistoryPage = history
  await rest(0)
  assert.equal(app.preload.sid, 'one')
  app.useCurrentBridge()
  assert.equal(app.preload, null)
})

test('a blocked session opens onto its prompt, read fresh and never from a preload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const session = (workerStatus) => ({ id: 'one', title: 'Example', workerStatus })
  const request = (id) => ({
    type: 'control_request', sequenceNum: 5, requestId: id, toolUseId: id, isBlockingControl: true, text: '', toolUses: [],
    permissionRequest: { subtype: 'can_use_tool', toolName: 'Bash', toolUseId: id, input: { command: 'ls' }, questions: [] },
  })
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [session('requires_action')]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  app.render = () => {}
  let fetches = 0
  let bridgeSays = 'requires_action'
  app.rc = {
    getSession: async () => session(bridgeSays),
    // Each read sees the prompt of its moment.
    getHistoryPage: async () => ({ events: [request(`prompt-${++fetches}`)] }),
    streamEvents: () => () => {},
    markRead: async () => {},
  }
  const backToTheList = async () => {
    while (app.state !== 'list') app.onDoubleTap() // set aside, then back
    app.schedulePreload() // as each poll does
    t.mock.timers.tick(300)
    await settle()
  }
  await app.openSession('one')
  assert.equal(app.state, 'permission')
  assert.equal(app.permEvent.requestId, 'prompt-1')

  // A row the list shows blocked is not preloaded: its open reads for itself.
  await backToTheList()
  assert.equal(fetches, 1)

  // Blocked by the preload alone: the list has since seen its prompt answered,
  // and what the preload holds must not come up to be answered again.
  app.sessions = [session('idle')]
  await backToTheList()
  assert.equal(fetches, 2)
  await app.openSession('one')
  assert.equal(fetches, 3)
  assert.equal(app.permEvent.requestId, 'prompt-3')

  // Blocked by the list alone: it blocked after the preload.
  bridgeSays = 'idle'
  await backToTheList()
  assert.equal(fetches, 4)
  app.sessions = [session('requires_action')]
  bridgeSays = 'requires_action'
  await app.openSession('one')
  assert.equal(fetches, 5)
  assert.equal(app.state, 'permission')
  assert.equal(app.permEvent.requestId, 'prompt-5')
})

test('a session gone inactive leaves no screen that takes a tap', async () => {
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [{ id: 'one', title: 'Example', workerStatus: 'idle' }]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  app.render = () => {}
  const list = Promise.withResolvers()
  app.rc = {
    getSession: async () => { throw new BridgeError('session not active', 409) },
    getHistoryPage: async () => ({ events: [] }),
    listActive: () => list.promise,
  }
  const opened = app.openSession('one')
  await settle() // refused; the list is being refreshed
  app.onTap()
  assert.equal(app.state, 'session')
  list.resolve([])
  await opened
  assert.equal(app.state, 'list')
  assert.equal(app.opening, false)
})

test('nothing is preloaded behind a blank screen or a backgrounded app', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.sessions = [{ id: 'one', title: 'One', workerStatus: 'idle' }]
  app.glasses = { unavailable: false, imageStrips: false, render() {}, showsList: () => true }
  app.render = () => {}
  const fetched = []
  app.rc = { getSession: async (sid) => ({ id: sid }), getHistoryPage: async (sid) => (fetched.push(sid), { events: [] }) }
  app.state = 'list'
  for (const hidden of ['blanked', 'foreground']) {
    app[hidden] = hidden === 'blanked'
    app.schedulePreload()
    t.mock.timers.tick(300)
    assert.deepEqual(fetched, [])
    app[hidden] = hidden !== 'blanked'
  }
  app.schedulePreload()
  t.mock.timers.tick(300)
  assert.deepEqual(fetched, ['one'])

  // Waking the screen makes the one that was skipped.
  app.preload = null
  app.blanked = true
  app.wake()
  t.mock.timers.tick(300)
  assert.deepEqual(fetched, ['one', 'one'])
})

test('the live hints keep "dbl list" in the status box when a prompt waits', () => {
  const app = new App()
  app.glasses = { imageStrips: true }
  app.voice = { available: true }
  app.session = { id: 'one', title: 'Example', workerStatus: 'requires_action' }
  assert.equal(app.sessionLayout().status[1], 'up history · tap menu · long dictate · dbl list')
  app.promptDeferred = true
  assert.equal(app.sessionLayout().status[1], '! needs you · up history · tap menu · dbl list')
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
