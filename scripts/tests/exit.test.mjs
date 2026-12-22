// The system exit dialog, and what a "No" leaves behind. No simulator draws it,
// so the host here sends the events real glasses were seen to send: ENTER as
// the dialog comes up, EXIT on "No" (each possibly twice), SYSTEM_EXIT on "Yes".
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadModules } from './load-app.mjs'

const { App, GlassesDisplay, sdk } = await loadModules()
const { CLICK_EVENT, DOUBLE_CLICK_EVENT, FOREGROUND_ENTER_EVENT: ENTER, FOREGROUND_EXIT_EVENT: EXIT } = sdk.OsEventTypeList
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** An App showing `state` on a host with a clock the test moves. */
async function onGlass(t, state) {
  const host = { now: 10_000, asked: [], builds: 0 }
  t.mock.method(performance, 'now', () => host.now)
  const app = new App()
  app.panel = new Proxy({}, { get: () => () => {} })
  app.glasses = new GlassesDisplay({
    createStartUpPageContainer: async () => sdk.StartUpPageCreateResult.success,
    rebuildPageContainer: async () => { host.builds++; return true },
    textContainerUpgrade: async () => true,
    shutDownPageContainer: async (mode) => { host.asked.push(mode); return true },
  })
  await app.glasses.init()
  app.glasses.noImages = true
  app.state = state
  app.render()
  await settle()
  host.send = async (eventType, after = 0) => {
    host.now += after
    app.onHubEvent({ sysEvent: { eventType } })
    await settle()
  }
  return { app, host }
}

for (const state of ['list', 'setup', 'error']) {
  test(`the exit dialog opens again after a "No" on ${state}`, async (t) => {
    const { app, host } = await onGlass(t, state)
    for (let round = 1; round <= 3; round++) {
      await host.send(DOUBLE_CLICK_EVENT, 3000)
      assert.deepEqual(host.asked, Array(round).fill(1))
      await host.send(ENTER, 100)
      await host.send(ENTER, 80)
      const builds = host.builds
      await host.send(EXIT, 2000)
      await host.send(EXIT, 80) // the firmware's echo is not a trip to the background
      assert.equal(app.foreground, true)
      assert.equal(host.builds, builds + 1) // the host cleared the page under the dialog
      assert.equal(app.state, state)
    }
  })
}

test('a "No" that comes with no event still leaves the double-tap working', async (t) => {
  const { app, host } = await onGlass(t, 'setup')
  await host.send(DOUBLE_CLICK_EVENT)
  await host.send(DOUBLE_CLICK_EVENT, 80) // an echo asks nothing more
  assert.deepEqual(host.asked, [1])
  const builds = host.builds
  await host.send(CLICK_EVENT, 3000) // brings the page back, and does nothing else
  assert.equal(host.builds, builds + 1)
  await host.send(EXIT, 80) // the answer's event, late
  await host.send(DOUBLE_CLICK_EVENT, 3000)
  assert.deepEqual(host.asked, [1, 1])
  await host.send(DOUBLE_CLICK_EVENT, 3000)
  assert.deepEqual(host.asked, [1, 1, 1])
  assert.equal(app.state, 'setup')
})

test('a real trip to the background still holds input, and a missed return heals', async (t) => {
  const { app, host } = await onGlass(t, 'setup')
  await host.send(EXIT, 3000)
  assert.equal(app.foreground, false)
  await host.send(DOUBLE_CLICK_EVENT, 80) // was on its way as the app left
  assert.equal(app.foreground, false)
  await host.send(DOUBLE_CLICK_EVENT, 5000) // no ENTER came, yet input does
  assert.equal(app.foreground, true)
  assert.deepEqual(host.asked, [])
  await host.send(DOUBLE_CLICK_EVENT, 500)
  assert.deepEqual(host.asked, [1])
})

test('a "Yes" ends the app', async (t) => {
  const { app, host } = await onGlass(t, 'list')
  await host.send(DOUBLE_CLICK_EVENT)
  await host.send(ENTER, 100)
  await host.send(sdk.OsEventTypeList.SYSTEM_EXIT_EVENT, 2000)
  await host.send(DOUBLE_CLICK_EVENT, 5000)
  assert.equal(app.foreground, false)
  assert.deepEqual(host.asked, [1])
})

test('images refused after the dialog fall back to text at once', async (t) => {
  const { app } = await onGlass(t, 'list')
  app.glasses.noImages = false
  app.glasses.reclaim()
  app.glasses.imageFailed()
  assert.equal(app.glasses.imageStrips, false)
})
