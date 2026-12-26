// @ts-check
'use strict'

/**
 * Throws if a list is longer than allowed. This is O(1), so it is cheap enough to leave on.
 * Lists and strings are checked by separate functions, so that the JavaScript engine can optimize each one.
 * @template T
 * @param {T} list
 * @param {number} max
 * @returns {T}
 */
export function assertList (list, max) {
  if (/** @type {any} */ (list).length > max) exceeded()
  return list
}

/**
 * Throws if a string is longer than allowed.
 * @param {string} text
 * @param {number} max
 */
export function assertString (text, max) {
  if (text.length > max) exceeded()
  return text
}

/**
 * The default for `maxIterations`: far more than rules normally need, but low enough that nested loops cannot run away.
 */
export const DEFAULT_MAX_ITERATIONS = 1000000

/**
 * See `LogicEngine#charge`. A cost that is not a positive number is refused, as it would add to the budget or disable it.
 * @param {{ budget: number }} engine
 * @param {number} cost
 */
export function charge (engine, cost) {
  // eslint-disable-next-line no-throw-literal
  if (!(cost >= 0) || (engine.budget -= cost) < 0) throw { type: 'Exceeded Allowed Iterations' }
}

/**
 * What every built-in loop does before it starts: checks the size of the list, and charges for going through it.
 * @template T
 * @param {T} list
 * @param {number} max
 * @param {{ charge: (cost: number) => void }} engine
 * @returns {T}
 */
export function startLoop (list, max, engine) {
  // An engine with a `parent` has no budget of its own, so it has to go through `charge`.
  if (Array.isArray(list) && /** @type {any} */ (engine).parent === undefined) {
    // The length of a list is always a valid cost, so it can be taken from the budget directly.
    if (list.length > max || (/** @type {any} */ (engine).budget -= list.length) < 0) refuse(list, max)
    return list
  }
  const { length } = /** @type {any} */ (assertList(list, max))
  // The "list" may be an object from the data, with any `length` at all.
  engine.charge(length > 0 ? +length : 0)
  return list
}

function refuse (list, max) {
  assertList(list, max)
  // eslint-disable-next-line no-throw-literal
  throw { type: 'Exceeded Allowed Iterations' }
}

function exceeded () {
  // eslint-disable-next-line no-throw-literal
  throw { type: 'Exceeded Allowed Length' }
}

/**
 * The `merge` operator. The size is checked before each list is copied, so an oversized result is never allocated.
 * @param {any[]} args
 * @param {number} max
 */
export function mergeArrays (args, max) {
  const result = []
  for (let i = 0; i < args.length; i++) {
    const item = args[i]
    if (Array.isArray(item)) {
      if (result.length + item.length > max) exceeded()
      for (let j = 0; j < item.length; j++) result.push(item[j])
    } else result.push(item)
  }
  return assertList(result, max)
}
