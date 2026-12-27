// @ts-check
'use strict'

/**
 * Throws if the rule is nested more deeply than allowed, counting every object and list, or if any object written into
 * it has more than 1,000 keys: a rule can test the same object over and over, and each test lists all of its keys.
 *
 * A rule can never be followed
 * further down than that, whatever its operators do, so this also bounds the recursion that evaluating it needs.
 *
 * It keeps a stack of its own, as a rule that is too deep would overflow the real one. It goes depth first, so that a
 * rule which contains itself reaches the limit quickly, without the stack growing much.
 * @param {any} rule
 * @param {number} max
 */
export function assertRuleDepth (rule, max) {
  if (rule === null || typeof rule !== 'object') return
  const nodes = [rule]
  const depths = [1]
  while (nodes.length) {
    const node = nodes.pop()
    const depth = /** @type {number} */ (depths.pop())
    // eslint-disable-next-line no-throw-literal
    if (depth > max) throw { type: 'Exceeded Allowed Rule Depth' }
    const list = Array.isArray(node)
    const values = list ? node : Object.values(node)
    // eslint-disable-next-line no-throw-literal
    if (!list && values.length > 1000) throw { type: 'Exceeded Allowed Length' }
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (value !== null && typeof value === 'object') {
        nodes.push(value)
        depths.push(depth + 1)
      }
    }
  }
}
