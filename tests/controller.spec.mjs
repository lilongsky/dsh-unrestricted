import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUnrestrictedController } from '../src/client/controller.ts'
import { DEFAULT_MODULES, MODULE_IDS, NO_MODULES } from '../src/module-config.js'

function controllerFixture(initial = {}, acceptMutation = true, options = {}) {
  let value = { enabled: true, ...DEFAULT_MODULES, ...initial }
  const pendingPreviews = []
  const pendingStatuses = []
  const subscribers = new Set()
  const writes = []
  const unsets = []
  const mutations = []
  const form = {
    getSnapshot: () => ({ status: 'ready', writable: true, value }),
    subscribe: listener => { subscribers.add(listener); return () => subscribers.delete(listener) },
    set: async (field, next) => {
      writes.push({ field, next })
      if (options.rejectSetting) return false
      value = { ...value, [field]: next }
      for (const listener of subscribers) listener()
      return true
    },
    unset: async (field) => {
      unsets.push(field)
      if (options.rejectSetting) return false
      const next = { ...value }
      delete next[field]
      value = next
      for (const listener of subscribers) listener()
      return true
    },
    mutate: async ops => {
      mutations.push(structuredClone(ops))
      if (!acceptMutation) return false
      for (const op of ops) {
        assert.equal(op.op, 'set')
        assert.equal(op.path.length, 1)
        value = { ...value, [op.path[0]]: op.value }
      }
      for (const listener of subscribers) listener()
      return true
    },
  }
  const calls = []
  const connection = { rpc: { call: async (channel, method) => {
    calls.push({ channel, method })
    assert.equal(channel, '/api')
    assert.match(method, /^dsh-unrestricted\/(status|recheck|preview)$/)
    const endpoint = method.slice('dsh-unrestricted/'.length)
    if (endpoint === 'status' || endpoint === 'recheck') {
      if (options.deferStatus) return new Promise((resolve, reject) => pendingStatuses.push({ resolve, reject }))
      return {
        ok: true,
        value: {
          enabled: value.enabled,
          customPrompt: value.customPrompt ?? '',
          defaultPrompt: options.defaultPrompt ?? 'DEFAULT_EXECUTION_BLOCK',
          isCustomPrompt: Boolean(value.customPrompt && value.customPrompt !== (options.defaultPrompt ?? 'DEFAULT_EXECUTION_BLOCK')),
          modes: options.modes ?? {
            standard: { state: 'active', issues: [] },
            chat: { state: 'active', issues: [] },
          },
          modules: [],
          usage: {},
        },
      }
    }
    if (endpoint === 'preview') return new Promise((resolve, reject) => { pendingPreviews.push({ resolve, reject }) })
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } } }
  const ctx = {
    get: name => { assert.equal(name, 'connection'); return connection },
    configForms: { get: name => { assert.equal(name, 'unrestricted'); return form } },
    remote: { $on: () => () => {} },
    effect: fn => fn(),
  }
  return {
    face: createUnrestrictedController(ctx).face(), writes, unsets, mutations, calls,
    finishStatus: (index, status) => pendingStatuses[index].resolve({ ok: true, value: status }),
    failStatus: (index, error) => pendingStatuses[index].reject(error),
    finishPreview: (text = 'stale preview', index = 0) => pendingPreviews[index].resolve({ ok: true, value: { available: true, text } }),
    failPreview: (index, error) => pendingPreviews[index].reject(error),
  }
}

test('the card uses shared API endpoints for status, recheck and preview', async () => {
  const { face, calls, finishPreview } = controllerFixture()
  await face.refresh()
  await face.recheck()
  const preview = face.loadPreview('standard')
  finishPreview('native prompt')
  await preview
  assert.deepEqual(calls.map(call => new URL(`${call.channel}/${call.method}`, 'dsh-app://app/').pathname), [
    '/api/dsh-unrestricted/status',
    '/api/dsh-unrestricted/status',
    '/api/dsh-unrestricted/recheck',
    '/api/dsh-unrestricted/preview',
  ])
})

test('a module switch persists its own native setting and mirrors the resulting configuration', async () => {
  const { face, writes } = controllerFixture()
  await face.refresh()
  await face.setModule('fiction', false)
  assert.deepEqual(writes, [{ field: 'fiction', next: false }])
  const view = face.hooks.view.getSnapshot()
  assert.equal(view.modules.fiction, false)
  assert.equal(view.modules.resources, true)
  assert.equal(view.enabled, true)
})

test('a preview started before a module change cannot restore stale text after the change', async () => {
  const { face, finishPreview } = controllerFixture()
  await face.refresh()
  const pending = face.loadPreview('standard')
  assert.equal(face.hooks.view.getSnapshot().previews.standard.status, 'loading')
  await face.setModule('resources', false)
  await face.refresh()
  finishPreview()
  await pending
  assert.equal(face.hooks.view.getSnapshot().previews.standard, undefined)
})

test('refresh discards a cached preview even when the module selection stays the same', async () => {
  const { face, finishPreview } = controllerFixture()
  await face.refresh()
  const first = face.loadPreview('standard')
  finishPreview('previous prompt')
  await first
  await face.refresh()
  assert.equal(face.hooks.view.getSnapshot().previews.standard, undefined)
  const next = face.loadPreview('standard')
  finishPreview('updated prompt', 1)
  await next
  assert.equal(face.hooks.view.getSnapshot().previews.standard.preview.text, 'updated prompt')
})

for (const action of ['refresh', 'recheck']) {
  test(`a preview from before ${action} cannot overwrite the newly loaded preview`, async () => {
    const { face, finishPreview } = controllerFixture()
    await face.refresh()
    const previous = face.loadPreview('standard')
    await face[action]()
    const current = face.loadPreview('standard')
    finishPreview('current prompt', 1)
    await current
    finishPreview('obsolete prompt', 0)
    await previous
    assert.equal(face.hooks.view.getSnapshot().previews.standard.preview.text, 'current prompt')
  })
}

test('disabling the master switch discards an in-flight enabled preview', async () => {
  const { face, finishPreview } = controllerFixture()
  await face.refresh()
  const pending = face.loadPreview('standard')
  await face.setEnabled(false)
  finishPreview()
  await pending
  assert.equal(face.hooks.view.getSnapshot().enabled, false)
  assert.equal(face.hooks.view.getSnapshot().previews.standard, undefined)
})

for (const [group, expected] of [
  ['general', ['delivery', 'targets']],
  ['auxiliary', ['language', 'environment', 'runtimeCoordination']],
  ['all', [...MODULE_IDS]],
]) {
  test(`${group} shortcut enables its requested modules atomically and preserves other choices`, async () => {
    const before = { ...NO_MODULES, resources: true }
    const { face, writes, mutations } = controllerFixture({ ...before, enabled: false })
    await face.refresh()
    await face.enableModules(group)
    assert.equal(mutations.length, 1, 'one user action must produce one native mutation')
    assert.equal(writes.length, 0, 'batch action must not issue scalar writes')
    assert.deepEqual(mutations[0].map(op => op.path[0]), expected)
    const view = face.hooks.view.getSnapshot()
    for (const id of MODULE_IDS) {
      assert.equal(view.modules[id], expected.includes(id) ? true : before[id], `unexpected change to ${id}`)
    }
    assert.equal(view.enabled, false, 'master switch must preserve its existing state')
  })
}

test('a refused native group mutation retains the current choices and reports the failure', async () => {
  const { face } = controllerFixture({ ...NO_MODULES, enabled: false }, false)
  await face.refresh()
  await face.enableModules('all')
  const view = face.hooks.view.getSnapshot()
  assert.deepEqual(view.modules, NO_MODULES)
  assert.equal(view.enabled, false)
  assert.match(view.message, /not saved/)
})


test('busy waits for all pending status operations and an older reply cannot overwrite newer status', async () => {
  const { face, finishStatus } = controllerFixture({}, true, { deferStatus: true })
  const initial = { enabled: true, modes: {}, modules: [], usage: {} }
  finishStatus(0, initial)
  await new Promise(setImmediate)
  const older = face.refresh()
  const newer = face.recheck()
  assert.equal(face.hooks.view.getSnapshot().busy, true)
  const latest = { ...initial, enabled: false }
  finishStatus(2, latest)
  await newer
  assert.equal(face.hooks.view.getSnapshot().busy, true)
  finishStatus(1, initial)
  await older
  assert.equal(face.hooks.view.getSnapshot().busy, false)
  assert.equal(face.hooks.view.getSnapshot().status, latest)
})

test('a refused scalar setting keeps current module selection and clears the pending state', async () => {
  const { face } = controllerFixture({}, true, { rejectSetting: true })
  await face.refresh()
  await face.setModule('resources', false)
  const view = face.hooks.view.getSnapshot()
  assert.equal(view.modules.resources, true)
  assert.equal(view.busy, false)
  assert.match(view.message, /not saved/)
})

test('only the latest request for one preset can replace its preview, including late failures', async () => {
  for (const outcome of ['success', 'failure']) {
    const { face, finishPreview, failPreview } = controllerFixture()
    await face.refresh()
    const older = face.loadPreview('standard')
    const newer = face.loadPreview('standard')
    finishPreview('current prompt', 1)
    await newer
    if (outcome === 'success') finishPreview('obsolete prompt', 0)
    else failPreview(0, new Error('obsolete preview failure'))
    await older
    assert.equal(face.hooks.view.getSnapshot().previews.standard.status, 'ready')
    assert.equal(face.hooks.view.getSnapshot().previews.standard.preview.text, 'current prompt')
  }
})

test('parallel previews for different presets each retain their own response', async () => {
  const { face, finishPreview } = controllerFixture()
  await face.refresh()
  const standard = face.loadPreview('standard')
  const ptc = face.loadPreview('ptc')
  finishPreview('ptc prompt', 1)
  await ptc
  finishPreview('standard prompt', 0)
  await standard
  const previews = face.hooks.view.getSnapshot().previews
  assert.equal(previews.standard.preview.text, 'standard prompt')
  assert.equal(previews.ptc.preview.text, 'ptc prompt')
})

test('an older status failure cannot replace the current status or leave an error banner', async () => {
  const { face, finishStatus, failStatus } = controllerFixture({}, true, { deferStatus: true })
  const initial = { enabled: true, modes: {}, modules: [], usage: {} }
  finishStatus(0, initial)
  await new Promise(setImmediate)
  const older = face.refresh()
  const newer = face.recheck()
  const current = { ...initial, contract: 'current' }
  finishStatus(2, current)
  await newer
  assert.equal(face.hooks.view.getSnapshot().busy, true)
  failStatus(1, new Error('obsolete status failure'))
  await older
  const view = face.hooks.view.getSnapshot()
  assert.equal(view.status, current)
  assert.equal(view.message, undefined)
  assert.equal(view.busy, false)
})

test('stripHostIdentity switch persists its setting and clears cached previews', async () => {
  const { face, writes, finishPreview } = controllerFixture()
  await face.refresh()
  const pending = face.loadPreview('standard')
  finishPreview('branded preview')
  await pending
  assert.equal(face.hooks.view.getSnapshot().previews.standard.status, 'ready')
  await face.setStripHostIdentity(true)
  assert.deepEqual(writes, [{ field: 'stripHostIdentity', next: true }])
  const view = face.hooks.view.getSnapshot()
  assert.equal(view.stripHostIdentity, true)
  assert.equal(view.previews.standard, undefined)
})

test('customPrompt editing persists normalized text, invalidates previews, and resets cleanly', async () => {
  const { face, writes, unsets, finishPreview } = controllerFixture()
  await face.refresh()
  assert.deepEqual(Object.keys(face.hooks.view.getSnapshot().status.modes), ['standard', 'chat'])

  const pending = face.loadPreview('standard')
  finishPreview('default preview')
  await pending
  assert.equal(face.hooks.view.getSnapshot().previews.standard.status, 'ready')

  assert.equal(await face.setCustomPrompt('Line A\r\nLine B'), true)
  assert.deepEqual(writes, [{ field: 'customPrompt', next: 'Line A\nLine B' }])
  let view = face.hooks.view.getSnapshot()
  assert.equal(view.customPrompt, 'Line A\nLine B')
  assert.equal(view.isCustomPrompt, true)
  assert.equal(view.previews.standard, undefined)

  // Saving the exact default clears customPrompt instead of storing a redundant override.
  assert.equal(await face.setCustomPrompt('DEFAULT_EXECUTION_BLOCK'), true)
  assert.deepEqual(unsets, ['customPrompt'])
  view = face.hooks.view.getSnapshot()
  assert.equal(view.customPrompt, '')
  assert.equal(view.isCustomPrompt, false)

  await face.setCustomPrompt('Temporary override')
  assert.equal(await face.resetCustomPrompt(), true)
  assert.equal(face.hooks.view.getSnapshot().customPrompt, '')
})
