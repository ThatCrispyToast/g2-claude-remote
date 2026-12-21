// What the transcript and the screens say, checked where the glasses read it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { loadModules } from './load-app.mjs'

const { App, GlassesDisplay, EventLog, format, sdk } = await loadModules()

const event = (type, fields = {}) => ({ type, text: '', toolUses: [], ...fields })
const bash = (command) => event('assistant', { toolUses: [{ name: 'Bash', input: { command }, id: null }] })
const shown = (...events) => {
  const log = new EventLog()
  for (const e of events) log.append(e)
  return log.tailWindow(2000).text.split('\n').filter(Boolean)
}

/** An App on text layouts whose glass records what each container was given. */
async function onGlass() {
  const app = new App()
  const written = {}
  app.panel = new Proxy({}, { get: () => () => {} })
  app.glasses = new GlassesDisplay({
    createStartUpPageContainer: async () => 0,
    rebuildPageContainer: async ({ textObject = [], listObject = [] }) => {
      for (const t of textObject) written[t.containerName] = t.content
      for (const l of listObject) written.items = l.itemContainer.itemName
      return true
    },
    textContainerUpgrade: async ({ containerName, content }) => {
      written[containerName] = content
      return true
    },
  })
  await app.glasses.init()
  app.glasses.noImages = true
  return { app, written }
}

test('a finished background task is one line, and a foreground command none', () => {
  const summary = 'Background command "Build" completed (exit code 0)'
  const note = `<task-notification>\n<summary>${summary}</summary>\n</task-notification>`
  const done = event('system', { subtype: 'task_notification', taskSummary: summary })
  assert.deepEqual(shown(done, event('user', { text: note })), [`☉ ${summary}`])
  assert.deepEqual(shown(done, event('user', { text: note }), done), [`☉ ${summary} x2`])
  // A foreground command's event has no summary, and doesn't break the chain.
  const foreground = event('system', { subtype: 'task_notification', taskSummary: null })
  assert.deepEqual(shown(bash('ls'), foreground, bash('git status')), ['◆ Bash ls, Bash git status'])
  // An agent's summary is its whole report.
  const [line] = shown(event('system', { subtype: 'task_notification', taskSummary: '# Report\n\n' + 'words '.repeat(200) }))
  assert.ok(line.startsWith('☉ # Report words') && line.length < 150)
})

test('tables, rules and costs read as text', () => {
  assert.equal(
    format.cleanProse('Results:\n\n| File | State |\n|:-----|------:|\n| `a.ts` | **ok** |\n\n---\n\n- next\n--force stays'),
    'Results:\n\nFile · State\na.ts · ok\n\n· next\n--force stays',
  )
  const result = (numTurns, costUsd) => shown(event('result', { subtype: 'success', usage: { numTurns, costUsd } }))[0]
  assert.equal(result(1, 0), '◇ done · 1 turn')
  assert.equal(result(3, 0.1234), '◇ done · 3 turns · $0.12')
})

test('a rate limit that has reset is not reported, and a distant one names its day', () => {
  const label = (seconds) => format.rateLimitLabel({ rateLimit: { status: 'allowed', resetsAt: Date.now() / 1000 + seconds } })
  assert.equal(label(-60), '')
  assert.doesNotMatch(label(3600), /Mon|Tue|Wed|Thu|Fri|Sat|Sun/)
  assert.match(label(3 * 86_400), /Mon|Tue|Wed|Thu|Fri|Sat|Sun/)
})

test('a permission shows the command and the tool it is really about', async () => {
  const { app, written } = await onGlass()
  const ask = async (toolName, input) => {
    app.permEvent = event('control_request', { requestId: toolName, permissionRequest: { subtype: 'can_use_tool', toolName, input } })
    app.state = 'permission'
    app.render()
    await tick()
    return written.hdr
  }
  assert.equal(await ask('Bash', { command: 'rm -rf `cat list`' }), "! Bash · rm -rf 'cat list'")
  assert.match(await ask('mcp__google_drive__delete_file', { id: '1a2b' }), /^! delete_file \(google_drive\) · 1a2b$/)
  app.openPromptDetail()
  await tick()
  assert.equal(written.body, 'mcp__google_drive__delete_file\n\nid: 1a2b')
})

test('archiving asks on the glasses, and any other choice stands it down', async () => {
  const { app, written } = await onGlass()
  const archived = []
  app.archive = () => archived.push(app.sid)
  app.sid = 'fiction'
  const choose = async (kind) => {
    app.listSelectIndex = app.composeItems.findIndex((a) => a.kind === kind)
    app.fireCompose()
    await tick()
  }
  app.go('compose')
  await tick()
  const rows = written.items
  await choose('archive')
  assert.equal(written.hdr, 'Tap again to archive')
  assert.equal(written.items, rows) // not rebuilt: the highlight is still on Archive
  await choose('submenu')
  app.go('compose')
  await choose('archive')
  assert.deepEqual(archived, [])
  await choose('archive')
  assert.deepEqual(archived, ['fiction'])
})

test('a message that did not get through leads Compose until it does', async () => {
  const { app } = await onGlass()
  let down = true
  const sent = []
  app.sid = 'fiction'
  app.rc = {
    send: async (_, text) => {
      if (down) throw new Error('Failed to fetch')
      sent.push(text)
    },
  }
  const send = async (text) => {
    app.confirmSend(text, 'session')
    app.commitPendingSend()
    await tick()
  }
  await send('Use the staging bucket')
  assert.match(app.hudNote, /^not sent, tap to resend/)
  assert.equal(app.composeMenu()[0].label, '! Resend: Use the staging bucket')
  app.sid = 'another'
  assert.notEqual(app.composeMenu()[0].kind, 'resend')
  app.sid = 'fiction'
  down = false
  await send('Proceed') // another message getting through leaves it waiting
  app.go('compose')
  app.listSelectIndex = 0
  app.fireCompose()
  assert.deepEqual([app.state, app.pendingSend.text], ['confirm', 'Use the staging bucket'])
  app.commitPendingSend()
  await tick()
  assert.deepEqual(sent, ['Proceed', 'Use the staging bucket'])
  assert.notEqual(app.composeMenu()[0].kind, 'resend')
  app.clearHudNote()
})
