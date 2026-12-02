import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'

/** 假的工作区注册表：只实现插件用到的那三个方法。 */
function createRegistry(ids, titles = {}, sessions = {}) {
  const order = [...ids]
  return {
    order,
    list: () => order.map(id => ({ id, title: titles[id] ?? '', sessionIds: sessions[id] ?? [] })),
    get: id => (order.includes(id) ? { id } : undefined),
    insertBefore: async (id, beforeId) => {
      order.splice(order.indexOf(id), 1)
      if (beforeId === undefined) order.push(id)
      else order.splice(order.indexOf(beforeId), 0, id)
      return [...order]
    },
  }
}

/** 用一个真实 HTTP 服务器承载插件的路由处理器。 */
async function startHost({ registry, dshHome }) {
  process.env.DSH_HOME = dshHome
  let handler
  const disposers = []
  const ctx = {
    webServer: {
      register: route => {
        handler = route.handler
        return () => {}
      },
    },
    workspaceRegistry: registry,
    logger: { warn: () => {} },
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
  }
  apply(ctx)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    close: () => new Promise(resolve => {
      for (const dispose of disposers.reverse()) dispose()
      server.close(resolve)
    }),
  }
}

/** 轮询等待条件成立，超时则返回 false。 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return predicate()
}

const json = async (response) => ({ status: response.status, body: await response.json() })

test('路由与顺序：pin 提到最前，unpin 落到置顶区之后', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2', 'ws-3'], { 'ws-1': '信号与系统' })
  const host = await startHost({ registry, dshHome })
  try {
    const initial = await json(await fetch(`${host.origin}/dsh-pin-workspaces/state`))
    assert.equal(initial.status, 200)
    assert.deepEqual(initial.body.pinnedWorkspaceIds, [])
    assert.deepEqual(initial.body.workspaces, [
      { id: 'ws-1', title: '信号与系统', sessionIds: [] },
      { id: 'ws-2', title: '', sessionIds: [] },
      { id: 'ws-3', title: '', sessionIds: [] },
    ])

    const pin1 = await json(await fetch(`${host.origin}/dsh-pin-workspaces/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-3' }),
    }))
    assert.equal(pin1.status, 200)
    assert.deepEqual(registry.order, ['ws-3', 'ws-1', 'ws-2'])

    const pin2 = await json(await fetch(`${host.origin}/dsh-pin-workspaces/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-2' }),
    }))
    assert.deepEqual(pin2.body.pinnedWorkspaceIds, ['ws-2', 'ws-3'])
    assert.deepEqual(registry.order, ['ws-2', 'ws-3', 'ws-1'])

    const unpin = await json(await fetch(`${host.origin}/dsh-pin-workspaces/unpin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-2' }),
    }))
    assert.equal(unpin.status, 200)
    assert.deepEqual(registry.order, ['ws-3', 'ws-2', 'ws-1'])

    const state = JSON.parse(await readFile(join(dshHome, 'dsh-pin-workspaces', 'state.json'), 'utf8'))
    assert.deepEqual(state.pinnedWorkspaceIds, ['ws-3'])
  } finally {
    await host.close()
  }
})

test('新建工作区插到最前时，看护会把置顶项压回前排', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  process.env.DSH_PIN_WORKSPACES_WATCH_MS = '25'
  const registry = createRegistry(['ws-1', 'ws-2'])
  const host = await startHost({ registry, dshHome })
  try {
    await fetch(`${host.origin}/dsh-pin-workspaces/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-2' }),
    })
    assert.deepEqual(registry.order, ['ws-2', 'ws-1'])

    // 模拟 DSH 新建工作区：注册表把它插到持久顺序最前。
    registry.order.unshift('ws-new')
    assert.deepEqual(registry.order, ['ws-new', 'ws-2', 'ws-1'])

    const restored = await waitFor(() => registry.order[0] === 'ws-2' && registry.order[1] === 'ws-new')
    assert.equal(restored, true)
    assert.deepEqual(registry.order, ['ws-2', 'ws-new', 'ws-1'])

    const state = JSON.parse(await readFile(join(dshHome, 'dsh-pin-workspaces', 'state.json'), 'utf8'))
    assert.deepEqual(state.pinnedWorkspaceIds, ['ws-2'])
  } finally {
    delete process.env.DSH_PIN_WORKSPACES_WATCH_MS
    await host.close()
  }
})

test('重启后按状态文件恢复顺序，并剔除已消失的工作区', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const first = createRegistry(['ws-1', 'ws-2', 'ws-3'])
  const host = await startHost({ registry: first, dshHome })
  try {
    await fetch(`${host.origin}/dsh-pin-workspaces/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-3' }),
    })
  } finally {
    await host.close()
  }

  const registry = createRegistry(['ws-1', 'ws-2'])
  process.env.DSH_HOME = dshHome
  let handler
  apply({
    webServer: { register: route => { handler = route.handler; return () => {} } },
    workspaceRegistry: registry,
    logger: { warn: () => {} },
    effect: (fn) => {
      fn()
      return () => {}
    },
  })
  const deadline = Date.now() + 2000
  const stateFile = join(dshHome, 'dsh-pin-workspaces', 'state.json')
  let pinned = ['ws-3']
  while (pinned.length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      pinned = JSON.parse(await readFile(stateFile, 'utf8')).pinnedWorkspaceIds
    } catch {
      pinned = []
    }
  }
  assert.deepEqual(registry.order, ['ws-1', 'ws-2'])
  assert.deepEqual(pinned, [])
  assert.equal(typeof handler, 'function')
})

test('活跃顺序：上报后非置顶区按上报顺序排，置顶区仍在最前', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2', 'ws-3'])
  const host = await startHost({ registry, dshHome })
  try {
    await fetch(host.origin + '/dsh-pin-workspaces/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.deepEqual(registry.order, ['ws-1', 'ws-2', 'ws-3'])

    const res = await json(await fetch(host.origin + '/dsh-pin-workspaces/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceIds: ['ws-1', 'ws-3', 'ws-2'] }),
    }))
    assert.equal(res.status, 200)
    assert.deepEqual(registry.order, ['ws-1', 'ws-3', 'ws-2'])
  } finally {
    await host.close()
  }
})

test('活跃顺序与当前工作区不一致时返回 409，且不动现有顺序', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2', 'ws-3'])
  const host = await startHost({ registry, dshHome })
  try {
    const res = await json(await fetch(host.origin + '/dsh-pin-workspaces/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceIds: ['ws-3', 'ws-2'] }),
    }))
    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'stale-order')
    assert.deepEqual(registry.order, ['ws-1', 'ws-2', 'ws-3'])
  } finally {
    await host.close()
  }
})

test('/state 带出会话归属，供客户端把选中会话映射回工作区', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2'], {}, { 'ws-1': ['s-1', 's-2'] })
  const host = await startHost({ registry, dshHome })
  try {
    const state = await json(await fetch(`${host.origin}/dsh-pin-workspaces/state`))
    assert.deepEqual(state.body.workspaces[0].sessionIds, ['s-1', 's-2'])
    assert.deepEqual(state.body.workspaces[1].sessionIds, [])
  } finally {
    await host.close()
  }
})

test('活跃顺序：重复 id 或成员不符的旧快照一律拒绝', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2', 'ws-3'])
  const host = await startHost({ registry, dshHome })
  try {
    const duplicated = await json(await fetch(host.origin + '/dsh-pin-workspaces/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 长度对了，但 ws-3 缺失、ws-1 重复。
      body: JSON.stringify({ workspaceIds: ['ws-1', 'ws-1', 'ws-2'] }),
    }))
    assert.equal(duplicated.status, 409)
    assert.equal(duplicated.body.error, 'stale-order')
    assert.deepEqual(registry.order, ['ws-1', 'ws-2', 'ws-3'])

    const unknownMember = await json(await fetch(host.origin + '/dsh-pin-workspaces/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceIds: ['ws-1', 'ws-2', 'ws-99'] }),
    }))
    assert.equal(unknownMember.status, 409)
    assert.deepEqual(registry.order, ['ws-1', 'ws-2', 'ws-3'])
  } finally {
    await host.close()
  }
})

test('空顺序表示不再干预，保留现状', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-pin-'))
  const registry = createRegistry(['ws-1', 'ws-2', 'ws-3'])
  const host = await startHost({ registry, dshHome })
  try {
    await fetch(host.origin + '/dsh-pin-workspaces/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-2' }),
    })
    assert.deepEqual(registry.order, ['ws-2', 'ws-1', 'ws-3'])

    const res = await json(await fetch(host.origin + '/dsh-pin-workspaces/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceIds: [] }),
    }))
    assert.equal(res.status, 200)
    assert.deepEqual(registry.order, ['ws-2', 'ws-1', 'ws-3'])
  } finally {
    await host.close()
  }
})
