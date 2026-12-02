import assert from 'node:assert/strict'
import { test } from 'node:test'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

/** 极简 DOM：只实现 client.js 真正用到的元素能力。 */
class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase()
    this.nodeType = 1
    this.id = ''
    this._class = ''
    this._listeners = {}
    this._rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }
    this.attributes = new Map()
    this.style = {}
    this.children = []
    this.parentNode = null
    this.textContent = ''
    this.innerHTML = ''
    this.title = ''
    this.type = ''
    this.classList = {
      set: new Set(),
      add: (...names) => names.forEach(name => this.classList.set.add(name)),
      remove: (...names) => names.forEach(name => this.classList.set.delete(name)),
      contains: name => this.classList.set.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this.classList.set.has(name) : force
        if (on) this.classList.set.add(name)
        else this.classList.set.delete(name)
        return on
      },
    }
  }

  get className() { return this._class }
  set className(value) {
    this._class = String(value)
    this.classList.set = new Set(this._class.split(/\s+/).filter(Boolean))
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }

  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index !== -1) this.children.splice(index, 1)
    child.parentNode = null
    return child
  }

  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn) }
  removeEventListener(type, fn) {
    const list = this._listeners[type]
    if (!list) return
    const index = list.indexOf(fn)
    if (index !== -1) list.splice(index, 1)
  }

  closest(selector) {
    let node = this
    while (node) {
      if (matchesSelector(node, selector)) return node
      node = node.parentNode
    }
    return null
  }

  getBoundingClientRect() { return this._rect }
  setRect(rect) { this._rect = { ...rect } }

  querySelectorAll() { return [] }
  querySelector() { return null }
  contains() { return false }

  dispatch(type, event) {
    for (const fn of this._listeners[type] || []) fn(event)
  }
}

function matchesSelector(element, selector) {
  if (!element || element.nodeType !== 1) return false
  const key = element.getAttribute('data-row-key') || ''
  switch (selector) {
    case 'div[data-row-key^="workspace:"]':
      return element.tagName === 'DIV' && key.startsWith('workspace:')
    case 'div[data-row-key^="session:"]':
      return element.tagName === 'DIV' && key.startsWith('session:')
    case 'div[data-row-key^="session:"][aria-selected="true"]':
      return element.tagName === 'DIV' && key.startsWith('session:') && element.getAttribute('aria-selected') === 'true'
    case "textarea, [contenteditable='true'], [contenteditable='']":
      return element.tagName === 'TEXTAREA'
        || element.getAttribute('contenteditable') === 'true'
        || element.getAttribute('contenteditable') === ''
    case "button, [role='button']":
      return element.tagName === 'BUTTON' || element.getAttribute('role') === 'button'
    case '.dsh-pinws-btn':
      return element.classList.contains('dsh-pinws-btn')
    default:
      return false
  }
}

const loaded = []
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: value => [value, () => {}],
  useEffect: () => {},
}
const requireReact = id => {
  assert.equal(id, 'react')
  return react
}

let rows = []
let documentListeners = {}
let rafCallbacks = []
let state = { pinnedWorkspaceIds: [], workspaces: [] }
let requests = []

function resetWorld(workspaces, pinnedWorkspaceIds = []) {
  rows = []
  documentListeners = {}
  rafCallbacks = []
  requests = []
  state = { pinnedWorkspaceIds, workspaces }

  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load: spec => loaded.push(spec) },
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['zh-CN'] },
    configurable: true,
    writable: true,
  })
  globalThis.requestAnimationFrame = fn => {
    rafCallbacks.push(fn)
    return rafCallbacks.length
  }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.getComputedStyle = element => ({
    overflowY: element.style && element.style.overflowY ? element.style.overflowY : 'visible',
  })
  globalThis.fetch = async (url, init) => {
    const path = String(url).split('?')[0]
    const body = init && init.body !== undefined ? JSON.parse(init.body) : undefined
    requests.push({ path, method: (init && init.method) || 'GET', body })
    if (path.endsWith('/pin') && body) {
      state = {
        ...state,
        pinnedWorkspaceIds: [body.workspaceId, ...state.pinnedWorkspaceIds.filter(id => id !== body.workspaceId)],
      }
    }
    if (path.endsWith('/unpin') && body) {
      state = {
        ...state,
        pinnedWorkspaceIds: state.pinnedWorkspaceIds.filter(id => id !== body.workspaceId),
      }
    }
    return { ok: true, json: async () => state }
  }

  const body = new FakeElement('body')
  globalThis.document = {
    nodeType: 9,
    head: new FakeElement('head'),
    body,
    documentElement: new FakeElement('html'),
    visibilityState: 'visible',
    createElement: tag => new FakeElement(tag),
    addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn) },
    removeEventListener(type, fn) {
      const list = documentListeners[type]
      if (!list) return
      const index = list.indexOf(fn)
      if (index !== -1) list.splice(index, 1)
    },
    querySelectorAll: selector => rows.filter(element => matchesSelector(element, selector)),
    querySelector: selector => rows.find(element => matchesSelector(element, selector)) || null,
    getElementById: () => null,
  }
}

function addWorkspaceRow(id, rect) {
  const row = new FakeElement('div')
  row.setAttribute('data-row-key', `workspace:${id}`)
  row.setRect(rect)
  rows.push(row)
  return row
}

function addSessionRow(id, selected = false) {
  const row = new FakeElement('div')
  row.setAttribute('data-row-key', `session:${id}`)
  if (selected) row.setAttribute('aria-selected', 'true')
  rows.push(row)

  const label = new FakeElement('span')
  row.appendChild(label)
  return { row, label }
}

function stepRaf() {
  const callbacks = rafCallbacks
  rafCallbacks = []
  for (const fn of callbacks) fn()
}

function makeCtx(sections, contributions) {
  return {
    contextMenus: {
      register: contribution => {
        contributions.push(contribution)
        return () => {}
      },
      notify: () => {},
    },
    slots: {
      inject: (name, factory) => factory(),
      register: (options, component) => {
        sections.push({ options, component })
        return () => {}
      },
    },
    effect: fn => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
}

test('浏览器半侧：声明注入的服务，注册右键菜单与设置页', async () => {
  resetWorld([{ id: 'ws-1', title: '信号与系统', sessionIds: [] }])
  await import('../lib/client.js')
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, 'dsh-pin-workspaces')

  const mod = loaded[0].factory(requireReact)
  assert.equal(mod.name, 'dsh-pin-workspaces')
  assert.deepEqual(mod.inject, ['contextMenus', 'slots'])

  const sections = []
  const contributions = []
  const cleanup = mod.apply(makeCtx(sections, contributions))
  try {
    stepRaf()
    assert.equal(contributions.length, 1)
    assert.equal(contributions[0].id, 'dsh-pin-workspaces.toggle')
    assert.equal(contributions[0].target, 'workspace')
    assert.equal(contributions[0].order, 250)

    assert.equal(sections.length, 1)
    assert.equal(sections[0].options.name, 'settings.section')
    assert.equal(sections[0].options.id, 'dsh-pin-workspaces')
    assert.equal(sections[0].options.label(), '工作区置顶')
    const element = sections[0].component({ close() {} })
    assert.equal(element.type, 'div')
  } finally {
    cleanup()
  }
})

test('图钉位置：每次 rAF 都按最新行矩形重算，滚动时不再慢半拍', async () => {
  resetWorld([{ id: 'ws-1', title: 'A', sessionIds: [] }])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    const row = addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    await flush()
    stepRaf()

    const layer = document.body.children.find(child => child.classList.contains('dsh-pinws-layer'))
    assert.ok(layer)
    const button = layer.children.find(child => child.getAttribute('data-ws-id') === 'ws-1')
    assert.ok(button)
    assert.equal(button.style.transform, 'translate3d(214px,106px,0)')

    // 滚动 / 行位置变化：下一帧就跟随，不依赖 600ms 采样。
    row.setRect({ top: 200, left: 36, right: 300, bottom: 232, width: 264, height: 32 })
    stepRaf()
    assert.equal(button.style.transform, 'translate3d(214px,206px,0)')

    // 行滚出视口：隐藏按钮，避免浮在视口边缘。
    row.setRect({ top: -60, left: 36, right: 300, bottom: -28, width: 264, height: 32 })
    stepRaf()
    assert.equal(button.style.display, 'none')
  } finally {
    cleanup()
  }
})

test('滚动容器裁剪：行滚出工作区列表后图钉不浮到列表外', async () => {
  resetWorld([{ id: 'ws-1', title: 'A', sessionIds: [] }])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    const list = new FakeElement('div')
    list.style.overflowY = 'auto'
    list.setRect({ top: 260, left: 36, right: 300, bottom: 500, width: 264, height: 240 })
    document.body.appendChild(list)

    const row = addWorkspaceRow('ws-1', { top: 280, left: 36, right: 300, bottom: 312, width: 264, height: 32 })
    row.parentNode = list
    await flush()
    stepRaf()

    const layer = document.body.children.find(child => child.classList.contains('dsh-pinws-layer'))
    const button = layer.children.find(child => child.getAttribute('data-ws-id') === 'ws-1')
    assert.ok(button)
    assert.notEqual(button.style.display, 'none')

    // 行滚到列表上方，但仍在视口内：不应再显示在「新会话」按钮附近。
    row.setRect({ top: 120, left: 36, right: 300, bottom: 152, width: 264, height: 32 })
    stepRaf()
    assert.equal(button.style.display, 'none')

    // 滚回列表内：图钉恢复。
    row.setRect({ top: 300, left: 36, right: 300, bottom: 332, width: 264, height: 32 })
    stepRaf()
    assert.equal(button.style.display, '')
  } finally {
    cleanup()
  }
})

test('活跃归属：按选中会话找到所属工作区，并发入口做去重', async () => {
  resetWorld([
    { id: 'ws-1', title: 'A', sessionIds: ['s-1'] },
    { id: 'ws-2', title: 'B', sessionIds: ['s-2'] },
  ])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    addSessionRow('s-1', true)
    addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    addWorkspaceRow('ws-2', { top: 140, left: 36, right: 300, bottom: 172, width: 264, height: 32 })
    await flush()
    stepRaf()

    const composer = new FakeElement('textarea')
    const event = { key: 'Enter', isComposing: false, target: composer }
    for (const handler of documentListeners.keydown || []) handler(event)

    await flush()
    const active = requests.filter(request => request.path.endsWith('/active'))
    assert.equal(active.length, 1)
    assert.deepEqual(active[0].body, { workspaceId: 'ws-1' })

    // 4 秒内同一工作区不重复上报。
    for (const handler of documentListeners.keydown || []) handler(event)
    await flush()
    assert.equal(requests.filter(request => request.path.endsWith('/active')).length, 1)
  } finally {
    cleanup()
  }
})

test('活跃归属：选中会话缺失时退回最后点过的工作区，点会话行也算', async () => {
  resetWorld([
    { id: 'ws-1', title: 'A', sessionIds: ['s-1'] },
    { id: 'ws-2', title: 'B', sessionIds: ['s-2'] },
  ])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    const session2 = addSessionRow('s-2', false)
    addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    addWorkspaceRow('ws-2', { top: 140, left: 36, right: 300, bottom: 172, width: 264, height: 32 })
    await flush()
    stepRaf()

    for (const handler of documentListeners.click || []) {
      handler({ button: 0, target: session2.label })
    }

    const composer = new FakeElement('textarea')
    for (const handler of documentListeners.keydown || []) {
      handler({ key: 'Enter', isComposing: false, target: composer })
    }
    await flush()
    const active = requests.filter(request => request.path.endsWith('/active'))
    assert.equal(active.length, 1)
    assert.deepEqual(active[0].body, { workspaceId: 'ws-2' })
  } finally {
    cleanup()
  }
})

test('悬停：离开行或图钉后复位，图钉不会残留高亮', async () => {
  resetWorld([{ id: 'ws-1', title: 'A', sessionIds: [] }])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    const row = addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    await flush()
    stepRaf()
    const layer = document.body.children.find(child => child.classList.contains('dsh-pinws-layer'))
    const button = layer.children.find(child => child.getAttribute('data-ws-id') === 'ws-1')
    assert.ok(button)

    for (const handler of documentListeners.pointerover || []) handler({ target: row })
    assert.equal(button.classList.contains('dsh-pinws-btn--hot'), true)

    // 从行直接移到图钉：保持高亮，否则图钉会在指针到达前消失。
    for (const handler of documentListeners.pointerout || []) handler({ target: row, relatedTarget: button })
    assert.equal(button.classList.contains('dsh-pinws-btn--hot'), true)

    for (const handler of documentListeners.pointerout || []) handler({ target: button, relatedTarget: document.body })
    assert.equal(button.classList.contains('dsh-pinws-btn--hot'), false)
  } finally {
    cleanup()
  }
})

test('右键菜单：resolve 给出当前状态的开关动作，run 触发置顶', async () => {
  resetWorld([{ id: 'ws-1', title: 'A', sessionIds: [] }])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const contributions = []
  const cleanup = mod.apply(makeCtx([], contributions))
  try {
    addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    await flush()

    const actions = contributions[0].resolve({ workspaceId: 'ws-1', path: '/tmp/a', displayTitle: 'A' })
    assert.equal(actions.length, 1)
    assert.equal(actions[0].id, 'dsh-pin-workspaces.pin')

    actions[0].run()
    await flush()
    assert.equal(requests.filter(request => request.path.endsWith('/pin')).length, 1)

    const unpin = contributions[0].resolve({ workspaceId: 'ws-1', path: '/tmp/a', displayTitle: 'A' })
    assert.equal(unpin[0].id, 'dsh-pin-workspaces.unpin')
  } finally {
    cleanup()
  }
})

test('图钉点击：叠加层上的按钮走 /pin，且不会把点击冒泡给工作区行', async () => {
  resetWorld([{ id: 'ws-1', title: 'A', sessionIds: [] }])
  await import('../lib/client.js')
  const mod = loaded[0].factory(requireReact)
  const cleanup = mod.apply(makeCtx([], []))
  try {
    addWorkspaceRow('ws-1', { top: 100, left: 36, right: 300, bottom: 132, width: 264, height: 32 })
    await flush()
    stepRaf()

    const layer = document.body.children.find(child => child.classList.contains('dsh-pinws-layer'))
    const button = layer.children.find(child => child.getAttribute('data-ws-id') === 'ws-1')
    assert.ok(button)

    let propagated = false
    const event = {
      target: button,
      preventDefault() {},
      stopPropagation() { propagated = true },
    }
    layer.dispatch('click', event)
    await flush()

    assert.equal(propagated, true)
    assert.equal(requests.filter(request => request.path.endsWith('/pin')).length, 1)
  } finally {
    cleanup()
  }
})
