import { assertString } from './limits.js'

/**
 * What `try` tells the next branch about an error. A thrown value is never written out as text: a small list can share
 * other lists many times over, and take practically forever to write.
 * @param {any} error
 */
export function errorType (error) {
  if (!error || typeof error !== 'object') return String(error)
  return error.type || error.error || error.message || (error.constructor && error.constructor.name)
}

/**
 * For a value that is about to be read as a number. Reading takes time in proportion to the length, and a loop can read
 * the same text many times over; nothing that long is a number anyway, so it is treated as not being one.
 * @param {any} item
 */
export function shortText (item) {
  if (typeof item === 'string' && item.length > 1024) throw NaN
  return item
}

/**
 * Used to precoerce a data value to a number, for the purposes of coalescing.
 * @param {any} item
 */
export function precoerceNumber (item) {
  if (Number.isNaN(item)) throw NaN
  shortText(item)
  if (!item) return item
  if (item && typeof item === 'object') throw NaN
  return item
}

/**
 * The slow path for an arithmetic operand that was read from the data and is not a number. Something that cannot be
 * converted becomes NaN, which carries through the arithmetic to the check around the whole expression.
 * @param {any} item
 */
export function toNumber (item) {
  return +precoerceNumber(item)
}

/**
 * Used to assert in compiled templates that a value is an array of at least a certain size.
 * @param {*} arr
 * @param {number} size
 */
export function assertSize (arr, size) {
  // eslint-disable-next-line no-throw-literal
  if (!Array.isArray(arr) || arr.length < size) throw { type: 'Invalid Arguments' }
  return arr
}

/**
 * Asserts that an object has a certain allowed depth.
 *
 * `map`, `filter` and `pipe` run this over their results, so it is written to allocate nothing for ordinary data.
 * @param {any} item
 * @param {number} [depthAllowed]
 * @param {any} [engine] Given by `reduce`, which can check the same large object at every step: it is charged for.
 */
export function assertAllowedDepth (item, depthAllowed = 0, engine) {
  if (!item) return item
  if (depthAllowed === Infinity) return item
  if (typeof item !== 'object') return item

  // checks for depthAllowed levels of depth being objects
  if (Array.isArray(item)) {
    // A long list can be held many times over, so it is remembered rather than read again. Short ones cost little, and
    // nothing is set up until there is a long one.
    let checked
    for (let i = 0; i < item.length; i++) {
      const value = item[i]
      if (typeof value !== 'object' || !value) continue
      // eslint-disable-next-line no-throw-literal
      if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
      if (Array.isArray(value) && value.length > 64) {
        if (!checked) checked = new Set()
        else if (checked.has(value)) continue
        checked.add(value)
      }
      assertAllowedDepth(value, depthAllowed - 1)
    }
  } else {
    let keys = 0
    for (const key in item) {
      keys++
      const value = item[key]
      if (typeof value !== 'object' || !value) continue
      // eslint-disable-next-line no-throw-literal
      if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
      assertAllowedDepth(value, depthAllowed - 1)
    }
    if (engine && keys > 64) engine.charge(keys)
  }

  return item
}

/**
 * The check of what `map` and `pipe` return: how deeply it is nested, and how much it would come to if written out.
 *
 * A list can hold the same long list or string any number of times, so it is charged for the length of each one, every
 * time that it appears. Short ones, and records, cost nothing.
 * @param {any} result
 * @param {number} depthAllowed
 * @param {any} engine
 */
export function assertResult (result, depthAllowed, engine) {
  if (!Array.isArray(result)) return assertAllowedDepth(result, depthAllowed)
  let total = 0
  let checked
  for (let i = 0; i < result.length; i++) {
    const value = result[i]
    if (typeof value === 'string') {
      if (value.length > 1024) total += value.length >>> 9
    } else if (typeof value === 'object' && value) {
      // eslint-disable-next-line no-throw-literal
      if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
      if (Array.isArray(value) && value.length > 64) {
        total += value.length
        // Reading it again would not find anything new.
        if (!checked) checked = new Set()
        else if (checked.has(value)) continue
        checked.add(value)
      }
      if (Array.isArray(value)) {
        assertAllowedDepth(value, depthAllowed - 1)
        // A short list can hold long strings too. (A long one is charged for by its length, above.)
        if (value.length <= 64) {
          for (let j = 0; j < value.length; j++) if (typeof value[j] === 'string' && value[j].length > 1024) total += value[j].length >>> 9
        }
      } else chargeRecord(value, depthAllowed - 1, engine)
    }
  }
  if (total) engine.charge(total)
  return result
}

/**
 * Checks an object inside a result. It may be the same one every time, so a large one is charged for on each
 * appearance, straight away: reading it again and again is itself the cost.
 * @param {any} record
 * @param {number} depthAllowed
 * @param {any} engine
 */
function chargeRecord (record, depthAllowed, engine) {
  let keys = 0
  let total = 0
  for (const key in record) {
    keys++
    const value = record[key]
    if (typeof value === 'string') {
      if (value.length > 1024) total += value.length >>> 9
    } else if (typeof value === 'object' && value) {
      // eslint-disable-next-line no-throw-literal
      if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
      if (Array.isArray(value) && value.length > 64) total += value.length
      assertAllowedDepth(value, depthAllowed - 1)
    }
  }
  if (keys > 64) total += keys
  if (total) engine.charge(total)
}

/**
 * The same charge for what `eachKey` returns, whose values can all be the same long list or string. A large object is
 * charged for its keys as well, as a loop can build it many times over.
 * @param {object} result
 * @param {any} engine
 */
export function chargeObject (result, engine) {
  const values = Object.values(result)
  let total = values.length > 64 ? values.length : 0
  for (let i = 0; i < values.length; i++) {
    const value = values[i]
    if (typeof value === 'string') {
      if (value.length > 1024) total += value.length >>> 9
    } else if (Array.isArray(value) && value.length > 64) total += value.length
  }
  if (total) engine.charge(total)
  return result
}

/**
 * For a value that is about to be used as a key or a path, which turns it into text. Lists can share other lists, so a
 * small one in memory can take practically forever to write out: unless `maxDepth` is off, they have to be flat.
 * @param {any} key
 * @param {any} engine
 */
export function assertKey (key, engine) {
  // A path is split up every time it is used, and no real one is this long. A list is written out to make one.
  let length = typeof key === 'string' ? key.length : 0
  if (Array.isArray(key)) {
    length = key.length
    for (let i = 0; i < key.length && length <= 4096; i++) if (typeof key[i] === 'string') length += key[i].length
  }
  // eslint-disable-next-line no-throw-literal
  if (length > 4096) throw { type: 'Invalid Arguments' }
  // Splits longer than this are not remembered, so each use pays for one again.
  if (length > 256) engine.charge(length >>> 6)
  if (Array.isArray(key) && engine.options.maxDepth !== Infinity) assertAllowedDepth(key, 0)
  return key
}

/**
 * For a value that is only ever a number, which a list would have to be written out to become.
 * @param {any} value
 */
export function assertNotList (value) {
  // eslint-disable-next-line no-throw-literal
  if (Array.isArray(value)) throw { type: 'Invalid Arguments' }
  return value
}

/**
 * The same charge as `addAll` makes, for the other operators that work through a list.
 * @template T
 * @param {T} list
 * @param {any} engine
 * @returns {T}
 */
export function chargeList (list, engine) {
  const { length } = /** @type {any} */ (list)
  if (length > 64) engine.charge(length)
  return list
}

/**
 * `in`, charging for a long list. Looking through a list is much cheaper than a loop step, so one unit covers 64 items.
 * That also leaves a long list that is written into the rule costing next to nothing.
 * @param {any} container
 * @param {any} item
 * @param {any} engine
 */
export function containsWithin (container, item, engine) {
  if (Array.isArray(container)) {
    if (container.length > 64) engine.charge(container.length >>> 6)
    // A long string can be compared with every item.
    if (typeof item === 'string' && item.length > 1024) for (let i = 0; i < container.length; i++) chargeText(item, container[i], engine)
  }
  if (typeof container === 'string') {
    // At worst a search looks at the whole of what is sought for every character of the text.
    const sought = typeof item === 'string' ? Math.min(item.length, container.length) : 1
    const cost = (container.length >>> 9) + Math.floor(container.length * sought / 8192)
    if (cost) engine.charge(cost)
  }
  return contains(container, item)
}

/**
 * `+` over a list that is only known when the rule runs. A loop can ask for it many times over, so a long list is
 * charged for; short ones are not worth counting.
 * @param {any[]} list
 * @param {any} engine
 */
export function addAll (list, engine) {
  if (list.length > 64) engine.charge(list.length)
  let result = 0
  for (let i = 0; i < list.length; i++) result = (+result) + (+precoerceNumber(list[i]))
  return result
}

/**
 * Comparing two strings can take as long as the shorter one is, and a loop can compare the same pair many times over.
 * `maxStringLength` applies here to strings from the data too, which are not checked anywhere else.
 * @param {any} a
 * @param {any} b
 * @param {any} engine
 */
export function chargeText (a, b, engine) {
  if (typeof a === 'string' && a.length > 1024 && typeof b === 'string' && b.length > 1024) {
    const length = Math.min(a.length, b.length)
    assertString(length === a.length ? a : b, engine.options.maxStringLength)
    // Only a rule with a loop has a budget, and without a loop a comparison cannot be repeated beyond what is written.
    // (The engine inside an asynchronous one shares the budget of its `parent`.)
    if (engine.evaluating || (engine.parent && engine.parent.evaluating)) engine.charge(length >>> 9)
  }
}

/** `===` in compiled code, when there is a budget to charge. */
export function strictEqual (a, b, engine) {
  chargeText(a, b, engine)
  return a === b
}

/** `!==` in compiled code, when there is a budget to charge. */
export function strictNotEqual (a, b, engine) {
  chargeText(a, b, engine)
  return a !== b
}

/**
 * The `in` operator. Text is only searched for text: a list would have to be written out first.
 * @param {any} container
 * @param {any} item
 */
export function contains (container, item) {
  if (typeof container === 'string') assertNotList(item)
  return (container || []).includes(item)
}

/**
 * The comparison operators' check in compiled code, for the non-strict operators.
 * `prev` is the left operand, and is the first parameter on purpose: compiled code passes it as a variable that the
 * right operand's own code may reassign, so it has to be read before the right operand is evaluated.
 * @param {*} prev
 * @param {*} item
 * @returns {*} The right operand, adjusted where the operators' null handling requires it.
 */
export function checkOperands (prev, item, engine) {
  // Two real numbers need neither a check nor an adjustment.
  // eslint-disable-next-line no-self-compare
  if (typeof item === 'number' && typeof prev === 'number' && item === item && prev === prev) return item
  // Two strings are compared as they are.
  if (typeof item === 'string' && typeof prev === 'string') {
    chargeText(prev, item, engine)
    return item
  }
  return compareCheck(item, prev, false)
}

/**
 * Applies the non-strict comparison operator with that index: <, <=, >, >=, ==, !=
 * It is a switch, rather than a list of functions, so that it is small enough for the engine to inline into `chainLink`.
 * @param {number} operator
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function applyOperator (operator, a, b) {
  switch (operator) {
    case 0: return a < b
    case 1: return a <= b
    case 2: return a > b
    case 3: return a >= b
    // eslint-disable-next-line eqeqeq
    case 4: return a == b
    // eslint-disable-next-line eqeqeq
    default: return a != b
  }
}

/**
 * One link of a chained comparison such as `a < b < c`, in compiled code. This is the body of the interpreter's loop:
 * the left operand is only checked on the first link, and it is the operand as it was given, not as it was adjusted.
 * @param {number} operator Index into the list of the non-strict comparison operators: <, <=, >, >=, ==, !=
 * @param {*} prev
 * @param {*} current
 * @param {boolean} first
 * @returns {boolean}
 */
export function chainLink (operator, prev, current, first, engine) {
  // Two real numbers need no checks.
  // eslint-disable-next-line no-self-compare
  if (typeof prev === 'number' && typeof current === 'number' && prev === prev && current === current) return applyOperator(operator, prev, current)
  if ((typeof current === 'string' || current === null) && (typeof prev === 'string' || prev === null)) {
    chargeText(prev, current, engine)
    if (!applyOperator(operator, prev, current)) return false
  }
  if (Number.isNaN(+precoerceNumber(current)) && prev !== null) throw NaN
  if (first && Number.isNaN(+precoerceNumber(prev))) throw NaN
  return applyOperator(operator, +prev, +current)
}

/**
 * Used to assert in compiled templates that when a numeric comparison is made, both values are numbers.
 * @param {*} item
 * @param {*} prev
 * @returns {number}
 */
export function compareCheck (item, prev, strict) {
  if (strict || ((typeof item === 'string' || item === null) && (typeof prev === 'string' || prev === null))) return item
  if (Number.isNaN(+precoerceNumber(item)) && prev !== null) throw NaN
  if (Number.isNaN(+precoerceNumber(prev))) throw NaN

  // The following two checks allow us to handle null == 0 and 0 == null; it's honestly
  // kind of gross that JavaScript works this way out of the box. Like, why is 0 <= null true,
  // but null == false. It's just weird.
  if (prev === null && !item) return null
  if (item === null && !prev) return 0

  return item
}
