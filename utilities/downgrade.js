/**
 * Used to precoerce a data value to a number, for the purposes of coalescing.
 * @param {any} item
 */
export function precoerceNumber (item) {
  if (Number.isNaN(item)) throw NaN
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
 */
export function assertAllowedDepth (item, depthAllowed = 0) {
  if (!item) return item
  if (depthAllowed === Infinity) return item
  if (typeof item !== 'object') return item

  // checks for depthAllowed levels of depth being objects
  if (Array.isArray(item)) {
    for (let i = 0; i < item.length; i++) {
      if (typeof item[i] === 'object' && item[i]) {
        // eslint-disable-next-line no-throw-literal
        if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
        assertAllowedDepth(item[i], depthAllowed - 1)
      }
    }
  } else {
    const keys = Object.keys(item)
    for (let i = 0; i < keys.length; i++) {
      const val = item[keys[i]]
      if (typeof val === 'object' && val) {
        // eslint-disable-next-line no-throw-literal
        if (depthAllowed === 0) throw { type: 'Exceeded Allowed Depth' }
        assertAllowedDepth(val, depthAllowed - 1)
      }
    }
  }

  return item
}

/**
 * The comparison operators' check in compiled code, for the non-strict operators.
 * `prev` is the left operand, and is the first parameter on purpose: compiled code passes it as a variable that the
 * right operand's own code may reassign, so it has to be read before the right operand is evaluated.
 * @param {*} prev
 * @param {*} item
 * @returns {*} The right operand, adjusted where the operators' null handling requires it.
 */
export function checkOperands (prev, item) {
  // Two real numbers need neither a check nor an adjustment.
  // eslint-disable-next-line no-self-compare
  if (typeof item === 'number' && typeof prev === 'number' && item === item && prev === prev) return item
  // Two strings are compared as they are.
  if (typeof item === 'string' && typeof prev === 'string') return item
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
export function chainLink (operator, prev, current, first) {
  // Two real numbers need no checks.
  // eslint-disable-next-line no-self-compare
  if (typeof prev === 'number' && typeof current === 'number' && prev === prev && current === current) return applyOperator(operator, prev, current)
  if ((typeof current === 'string' || current === null) && (typeof prev === 'string' || prev === null)) if (!applyOperator(operator, prev, current)) return false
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
