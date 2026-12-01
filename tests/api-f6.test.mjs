import assert from 'node:assert/strict'
import test from 'node:test'

// F6 (issue #191): the Fastify API (port+1) was broken end-to-end. The
// reply-decorator plugin was never registered, so every valve handler threw
// `e.error is not a function` -> Fastify default 500 with minified internals
// leaked. These tests assert the routes now return a proper JSON envelope and
// that an unhandled error is shaped into a fixed body instead of leaking.

const mod = await import('../src/services/api/index.ts').catch(() => null)

function makeFakeStateService() {
  const switches = [
    { pinIndex: 1, type: 'HEAT_VALVE', active: true },
    { pinIndex: 2, type: 'COOL_VALVE', active: false }
  ]
  return {
    allRuntimeSwitches() {
      return switches.map(sw => ({ instanceName: 'living', ...sw }))
    },
    findRuntimeSwitch(id) {
      return this.allRuntimeSwitches().find(sw => sw.pinIndex === id)
    }
  }
}

function makeFakePlatform() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {}, log() {}, fatal() {} },
    config: { instances: [{ name: 'living', switches: [] }] },
    stateService: makeFakeStateService(),
    thermostats: []
  }
}

function makeApi() {
  assert.ok(mod, 'API module should be importable')
  const { API } = mod
  const api = new API(makeFakePlatform())
  return api
}

test('API imports and constructs', () => {
  const api = makeApi()
  assert.ok(api.server)
})

test('GET /test/valves returns a success envelope', async () => {
  const api = makeApi()
  const res = await api.server.inject({ method: 'GET', url: '/test/valves' })
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'success')
  assert.equal(Array.isArray(body.data), true)
  assert.equal(body.data.length, 2)
  assert.equal(body.data[0].active, true)
})

test('GET /test/valves/:id/active returns the valve state', async () => {
  const api = makeApi()
  const res = await api.server.inject({ method: 'GET', url: '/test/valves/1/active' })
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'success')
  assert.equal(body.data, true)
})

test('GET /test/valves/:id/in-use returns the valve state', async () => {
  const api = makeApi()
  const res = await api.server.inject({ method: 'GET', url: '/test/valves/2/in-use' })
  // reply.success(false) -> the decorator emits 204 (empty) for falsy data.
  assert.equal(res.statusCode, 204)
})

// F6: the invalid `WaterValveOn` mutation was removed (water valve control is
// retired). PUT /valves/:id/active is no longer registered, so a request gets
// a clean 404 route response rather than the old silent no-op / 500.
test('PUT /test/valves/:id/active is not registered (gated)', async () => {
  const api = makeApi()
  const res = await api.server.inject({ method: 'PUT', url: '/test/valves/1/active', payload: { value: true } })
  assert.equal(res.statusCode, 404)
})

// F6: unhandled errors must not leak minified internals. Inject a route error
// by hitting a malformed handler path (unknown route body) and confirm the
// fixed error envelope does not contain internal stack/error text.
test('unknown valve id returns a reply instead of a crash', async () => {
  const api = makeApi()
  const res = await api.server.inject({ method: 'GET', url: '/test/valves/999/active' })
  // findRuntimeSwitch(999) returns undefined; handler returns success(false) —
  // the decorator emits 204 (empty). The point is it must NOT 500/leak.
  assert.equal(res.statusCode, 204)
})

test('setErrorHandler shapes thrown errors into a fixed envelope (no internal leak)', async () => {
  const api = makeApi()
  api.server.get('/boom', () => {
    throw new Error('secret-internal-detail:token123')
  })
  const res = await api.server.inject({ method: 'GET', url: '/boom' })
  assert.equal(res.statusCode, 500)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'error')
  assert.equal(body.code, 500)
  assert.equal(body.message, 'Internal server error')
  // The internal detail must not appear in the response body.
  assert.ok(!res.body.includes('secret-internal-detail'))
  assert.ok(!res.body.includes('token123'))
})