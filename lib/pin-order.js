/**
 * 置顶顺序的纯计算：不碰宿主服务，便于单测和复用。
 */

/**
 * 把置顶列表投影成目标顺序：置顶项按置顶先后排在最前，其余按「最近交流」顺序排。
 * @param {readonly string[]} currentIds 当前持久顺序。
 * @param {readonly string[]} pinnedIds 置顶列表，最近置顶的在前。
 * @param {string} [focusId] 刚取消置顶的工作区：落到置顶区之后的第一个。
 * @param {readonly string[]} [preferredRest] 非置顶区的期望顺序（浏览器半侧按最近交流算出来的）；
 *   缺省或为空时保持当前相对顺序。
 * @returns {string[]} 目标顺序。
 */
export function planOrder(currentIds, pinnedIds, focusId, preferredRest) {
  const known = new Set(currentIds)
  const pins = []
  const seenPins = new Set()
  for (const id of pinnedIds) {
    if (!known.has(id) || seenPins.has(id)) continue
    seenPins.add(id)
    pins.push(id)
  }
  const pinned = new Set(pins)
  let rest = currentIds.filter(id => !pinned.has(id))
  if (Array.isArray(preferredRest) && preferredRest.length > 0) {
    const rank = new Map()
    for (const id of preferredRest) {
      if (typeof id !== 'string' || !known.has(id) || rank.has(id)) continue
      rank.set(id, rank.size)
    }
    // 名单外的 id（新出现、还没被上报过的）保持原有相对顺序排在后面。
    rest = rest
      .map((id, index) => ({ id, index, key: rank.has(id) ? rank.get(id) : Number.MAX_SAFE_INTEGER }))
      .sort((left, right) => (left.key - right.key) || (left.index - right.index))
      .map(row => row.id)
  }
  if (focusId !== undefined && known.has(focusId) && !pinned.has(focusId)) {
    rest = [focusId, ...rest.filter(id => id !== focusId)]
  }
  return [...pins, ...rest]
}

/**
 * 把 current 变成 desired 所需的最少移动序列，元素是 `[id, beforeId]`。
 * 前缀已经正确的位置不再移动，因此恢复相同顺序时返回空数组。
 * @param {readonly string[]} desired 目标顺序。
 * @param {readonly string[]} current 当前顺序。
 * @returns {Array<[string, string]>} 依次交给 insertBefore 的移动。
 */
export function planMoves(desired, current) {
  const order = [...current]
  const moves = []
  for (let i = 0; i < desired.length; i += 1) {
    const target = desired[i]
    if (order[i] === target) continue
    const from = order.indexOf(target)
    if (from === -1) continue
    moves.push([target, order[i]])
    order.splice(from, 1)
    order.splice(i, 0, target)
  }
  return moves
}
