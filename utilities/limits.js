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
 * What `cat` does with its result. Joined strings share memory until something reads them, so a rule can hand back far
 * more text than it appears to hold. Long ones are charged for, which bounds the total; ordinary ones are free.
 * @param {string} text
 * @param {number} max
 * @param {{ charge: (cost: number) => void }} engine
 */
export function chargeString (text, max, engine) {
  assertString(text, max)
  if (text.length > 65536) engine.charge(text.length >>> 9)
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

/**
 * A list as `cat` writes it, which is what `String` gives, but charging for each item. Lists can share other lists, so
 * a small one in memory can take a very long time to write out. Anything that is not a list is handed back as it is.
 * @param {any} value
 * @param {{ charge: (cost: number) => void, options: any }} engine
 * @returns {any}
 */
export function joinList (value, engine) {
  if (!Array.isArray(value) || engine.options.maxIterations === Infinity) return value
  engine.charge(value.length)
  let result = ''
  for (let i = 0; i < value.length; i++) {
    if (i) result += ','
    const item = value[i]
    if (item !== null && item !== undefined) result += joinList(item, engine)
  }
  return assertString(result, engine.options.maxStringLength)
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
 * @param {{ charge: (cost: number) => void }} [engine] Charged for the size of the result, if there is a budget.
 */
export function mergeArrays (args, max, engine) {
  if (engine) {
    // Before anything is copied. A loop can call this many times over, and keep every result.
    let size = 0
    for (let i = 0; i < args.length; i++) size += Array.isArray(args[i]) ? args[i].length : 1
    engine.charge(size)
  }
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
