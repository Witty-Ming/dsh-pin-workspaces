import { planMoves, planOrder } from './pin-order.js'
import { readPinned, resolveStateFile, writePinned } from './state.js'

/** 插件名，必须与 package.json 的 name 和 patch 行 id 一致。 */
export const name = 'dsh-pin-workspaces'
/** 依赖的宿主服务：本地 HTTP 路由 + 工作区注册表。 */
export const inject = ['webServer', 'workspaceRegistry']

/** 与 lib/client.js 共用的路由前缀。 */
const ROUTE = '/dsh-pin-workspaces'
/** 请求体上限：只接收一个 workspaceId 或一份顺序数组，超过即拒绝。 */
const MAX_BODY_BYTES = 64 * 1024
/**
 * 插件版本标记，随 `/state` 一起返回。
 * 用来确认「运行中的宿主到底加载了哪一版代码」——改了文件但没重载时它会出卖你。
 */
const PLUGIN_VERSION = '0.3.3'
/**
 * 顺序看护的轮询间隔（毫秒）。工作区注册表没有「持久顺序变了」这类事件，
 * 而 DSH 自己新建工作区时会把它插到最前，所以只能定时对账。
 */
const WATCH_INTERVAL_MS = 600

/**
 * 宿主半侧：维护置顶集合与浏览器半侧上报的活跃顺序，把顺序排到位，并通过本地路由暴露给浏览器半侧。
 * @param {import('@deepseek-ai/cordis').Context & {
 *   webServer: { register: (route: { kind: 'prefix', path: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> }) => () => void },
 *   workspaceRegistry: {
 *     list: () => ReadonlyArray<{ id: string, title?: string }>,
 *     get: (id: string) => unknown,
 *     insertBefore: (id: string, beforeId?: string) => Promise<readonly string[]>,
 *   },
 *   logger?: { warn?: (message: string) => void },
 * }} ctx 宿主上下文。
 */
export function apply(ctx) {
  const registry = ctx.workspaceRegistry
  const file = resolveStateFile()
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[dsh-pin-workspaces] ${message}`)
    } catch {
      // 日志服务不可用时不影响置顶本身。
    }
  }

  // 所有读写都串行化：并发点击「置顶」不会互相覆盖状态文件。
  let queue = Promise.resolve()
  const serial = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  const read = () => readPinned(file, error => warn(`读取置顶状态失败：${error?.message ?? error}`))

  /**
   * 浏览器半侧上报的非置顶区顺序（按最近交流排）；空表示「保持现有顺序」。
   * 它只在内存里，重启后由客户端重新上报，所以不用落盘。
   */
  let activeOrder = []

  /** 浏览器半侧最近一次上报的客户端版本（用来确认页面到底加载了哪一版 client.js）。 */
  let lastClientVersion = ''

  /**
   * 浏览器半侧随 /state 一起带上来的诊断（服务是否存在、菜单注册结果、客户端看到的行数）。
   * 走 query 而不是 POST /report：这台机器上 POST 没回音，GET 一直是通的。
   */
  const lastDiag = {}

  /**
   * 浏览器半侧上报的诊断信息（最近 5 条，只在内存里，不落盘）。
   * 用来在浏览器开发者工具之外确认客户端到底看到了什么。
   */
  const reports = []

  /**
   * 当前工作区清单（id + 标题 + 会话归属）。
   * sessionIds 让浏览器半侧能把「当前选中的会话」映射回所属工作区——
   * 只靠 DOM 找选中工作区行是不行的：工作区行没有 aria-selected 这类标记。
   */
  const listWorkspaces = () => registry.list().map(row => ({
    id: row.id,
    title: typeof row.title === 'string' ? row.title : '',
    sessionIds: Array.isArray(row.sessionIds) ? row.sessionIds.slice() : [],
  }))

  /**
   * 按「置顶集合 + 活跃顺序」重排一次，并顺手剔除已不存在的工作区 id。
   * @param {string} [focusId] 刚取消置顶的工作区，落到置顶区之后。
   * @returns {Promise<string[]>} 仍然有效的置顶 id。
   */
  async function sync(focusId) {
    const pinned = await read()
    const current = registry.list().map(row => row.id)
    const desired = planOrder(current, pinned, focusId, activeOrder)
    for (const [id, beforeId] of planMoves(desired, current)) await registry.insertBefore(id, beforeId)
    const known = new Set(current)
    const kept = [...new Set(pinned.filter(id => known.has(id)))]
    if (kept.length !== pinned.length) await writePinned(file, kept)
    return kept
  }

  const state = () => serial(async () => {
    const known = new Set(registry.list().map(row => row.id))
    return {
      version: PLUGIN_VERSION,
      clientVersion: lastClientVersion,
      clientDiag: lastDiag,
      watchIntervalMs: watchMs,
      pinnedWorkspaceIds: [...new Set((await read()).filter(id => known.has(id)))],
      workspaces: listWorkspaces(),
    }
  })

  /**
   * 采用浏览器半侧算好的完整顺序并立即应用。
   * 顺序里的工作区集合必须与当前注册表完全一致：不一致说明客户端拿到的是旧快照，
   * 由客户端刷新后重发，宿主这边不猜。
   * @param {readonly string[]} order 目标顺序（工作区 id）。
   * @returns {Promise<{ error?: string, pinnedWorkspaceIds: string[], workspaces: Array<{ id: string, title: string }> }>} 结果。
   */
  const reorder = (order) => serial(async () => {
    const current = registry.list().map(row => row.id)
    const known = new Set(current)
    const pinned = await read()
    if (order.length === 0) {
      // 空数组表示「不再置顶任何一个，恢复不干预」：只清空活跃顺序，不动现有排位。
      activeOrder = []
      return { pinnedWorkspaceIds: pinned.filter(id => known.has(id)), workspaces: listWorkspaces() }
    }
    // 必须是当前工作区集合的一个排列：长度、去重、成员三者一起校验。
    // 只看长度会让「重复 id + 缺一个 id」这种旧快照混进来。
    const unique = new Set(order)
    if (order.length !== current.length || unique.size !== order.length || ![...unique].every(id => known.has(id))) {
      return {
        error: 'stale-order',
        pinnedWorkspaceIds: [...new Set(pinned.filter(id => known.has(id)))],
        workspaces: listWorkspaces(),
      }
    }
    activeOrder = order
    const desired = planOrder(current, pinned, undefined, activeOrder)
    for (const [id, beforeId] of planMoves(desired, current)) await registry.insertBefore(id, beforeId)
    return { pinnedWorkspaceIds: pinned.filter(id => known.has(id)), workspaces: listWorkspaces() }
  })

  const pin = (id) => serial(async () => {
    if (registry.get(id) === undefined) return { error: 'unknown-workspace' }
    const pinned = await read()
    await writePinned(file, [id, ...pinned.filter(item => item !== id)])
    return { pinnedWorkspaceIds: await sync(id), workspaces: listWorkspaces() }
  })

  /**
   * 记录浏览器半侧上报的活跃工作区：把它提到「非置顶区」首位并立即应用。
   * 宿主不知道用户点了哪一行，只能由客户端上报，否则非置顶区永远保持原顺序。
   * @param {string} id 活跃工作区 id。
   * @returns {Promise<{ error?: string, pinnedWorkspaceIds: string[], workspaces: Array<{ id: string, title: string }> }>} 结果。
   */
  const markActive = (id) => serial(async () => {
    if (registry.get(id) === undefined) return { error: 'unknown-workspace' }
    activeOrder = [id, ...activeOrder.filter(item => item !== id)].slice(0, 200)
    return { pinnedWorkspaceIds: await sync(), workspaces: listWorkspaces() }
  })

  const unpin = (id) => serial(async () => {
    const pinned = await read()
    if (!pinned.includes(id)) return { pinnedWorkspaceIds: pinned, workspaces: listWorkspaces() }
    await writePinned(file, pinned.filter(item => item !== id))
    return { pinnedWorkspaceIds: await sync(id), workspaces: listWorkspaces() }
  })

  /**
   * 路由处理器：GET /state、POST /pin、POST /unpin、POST /order、POST /reconcile，其余 404。
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:http').ServerResponse} res 响应。
   */
  async function handle(req, res) {
    const url = new URL(req.url ?? ROUTE, 'http://localhost')
    const sub = url.pathname.slice(ROUTE.length).replace(/\/+$/, '')
    try {
      if (req.method === 'POST' && sub === '/report') {
        const body = await readBody(req)
        reports.unshift({ at: Date.now(), payload: body })
        if (reports.length > 5) reports.pop()
        return send(res, 200, { ok: true })
      }
      if (req.method === 'GET' && sub === '/report') {
        return send(res, 200, { reports })
      }
      if (req.method === 'GET' && (sub === '' || sub === '/state')) {
        const v = url.searchParams.get('v')
        if (typeof v === 'string' && v !== '') lastClientVersion = v
        for (const key of ['cm', 'sl', 'lc', 'ms', 'me', 'ck', 'rows', 'bt', 'rw', 'mr']) {
          const value = url.searchParams.get(key)
          if (typeof value === 'string' && value !== '') lastDiag[key] = value.slice(0, 400)
        }
        return send(res, 200, await state())
      }
      if (req.method === 'POST' && sub === '/reconcile') {
        await sync()
        return send(res, 200, await state())
      }
      if (req.method === 'POST' && sub === '/order') {
        const body = await readBody(req)
        const raw = body?.workspaceIds
        const order = Array.isArray(raw) ? raw.filter(id => typeof id === 'string' && id !== '') : null
        if (order === null) return send(res, 400, { error: 'workspaceIds-required' })
        const result = await reorder(order)
        return send(res, result.error === undefined ? 200 : 409, result)
      }
      if (req.method === 'POST' && (sub === '/pin' || sub === '/unpin')) {
        const body = await readBody(req)
        const id = body?.workspaceId
        if (typeof id !== 'string' || id === '') return send(res, 400, { error: 'workspaceId-required' })
        const result = sub === '/pin' ? await pin(id) : await unpin(id)
        if (result.error !== undefined) return send(res, 404, { error: result.error })
        return send(res, 200, result)
      }
      if (req.method === 'POST' && sub === '/active') {
        const body = await readBody(req)
        const id = body?.workspaceId
        if (typeof id !== 'string' || id === '') return send(res, 400, { error: 'workspaceId-required' })
        const result = await markActive(id)
        if (result.error !== undefined) return send(res, 404, { error: result.error })
        return send(res, 200, result)
      }
      return send(res, 404, { error: 'not-found' })
    } catch (error) {
      warn(`处理 ${req.method} ${url.pathname} 失败：${error?.message ?? error}`)
      return send(res, 500, { error: 'internal-error' })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler: handle }), 'dsh-pin-workspaces: 状态路由')

  /**
   * 顺序看护：DSH 新建工作区时会把它插到持久顺序最前，从而顶掉置顶区。
   * 这里定时对账，一旦发现置顶项不在最前就重新压回去，新工作区自然落到置顶区之后。
   * @param {number} intervalMs 轮询间隔。
   * @returns {() => void} 停止看护。
   */
  function watch(intervalMs) {
    let running = false
    const timer = setInterval(() => {
      // insertBefore 慢时队列会堆积；上一轮没跑完就跳过这一拍，避免排队放大。
      if (running) return
      running = true
      void serial(async () => {
        try {
          await sync()
        } catch (error) {
          warn(`对账置顶顺序失败：${error?.message ?? error}`)
        }
      }).finally(() => { running = false })
    }, intervalMs)
    // 定时器不应该拖住宿主进程退出。
    timer.unref?.()
    return () => clearInterval(timer)
  }

  const watchMs = (() => {
    const configured = Number(process.env.DSH_PIN_WORKSPACES_WATCH_MS)
    return Number.isFinite(configured) && configured >= 20 ? configured : WATCH_INTERVAL_MS
  })()

  ctx.effect(() => watch(watchMs), 'dsh-pin-workspaces: 置顶顺序看护')

  /**
   * 「工作区里的会话产生新交流」这场判断放在宿主侧做：会话事件比客户端盯 DOM 可靠得多。
   * 一次对话会产生大量 session/event，这里全局节流，一个回合最多重排一次。
   */
  const lastBumpAt = new Map()
  const ownerOfSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return registry.list().find(row => Array.isArray(row.sessionIds) && row.sessionIds.includes(sessionId))
  }
  try {
    ctx.effect(() => {
      const off = ctx.on('session/event', (session, event) => {
        try {
          const type = event && event.type
          if (typeof type !== 'string' || !/^(message|step|turn)\//.test(type)) return
          const id = session && (session.id || (session.header && session.header.id))
          const owner = ownerOfSession(id)
          if (owner === undefined) return
          // 按工作区各自节流：全局节流会让「刚切到另一个工作区再发消息」被上一个工作区的
          // 事件窗口吞掉，这正是活跃上移偶发失效的一个来源。
          const now = Date.now()
          if (now - (lastBumpAt.get(owner.id) ?? 0) < 2000) return
          lastBumpAt.set(owner.id, now)
          void markActive(owner.id).catch(error => warn(`按会话活跃重排失败：${error?.message ?? error}`))
        } catch (error) {
          warn(`处理会话事件失败：${error?.message ?? error}`)
        }
      })
      return typeof off === 'function' ? off : () => {}
    }, 'dsh-pin-workspaces: 会话活跃')
  } catch (error) {
    warn(`会话活跃监听不可用：${error?.message ?? error}`)
  }

  // 启动即恢复顺序：DSH 重启后置顶项应该已经在前。
  void serial(async () => {
    try {
      await sync()
    } catch (error) {
      warn(`启动时恢复置顶顺序失败：${error?.message ?? error}`)
    }
  })
  try {
    ctx.logger?.info?.(`[dsh-pin-workspaces] host half loaded v${PLUGIN_VERSION}`)
  } catch {
    // 日志服务不可用不影响功能。
  }
}

/**
 * 写出 JSON 响应。
 * @param {import('node:http').ServerResponse} res 响应。
 * @param {number} status HTTP 状态码。
 * @param {unknown} payload 响应体。
 */
function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/**
 * 读取并解析 JSON 请求体。
 * @param {import('node:http').IncomingMessage} req 请求。
 * @returns {Promise<Record<string, unknown> | undefined>} 解析结果，空体返回 undefined。
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('body-too-large')
    chunks.push(chunk)
  }
  if (size === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}