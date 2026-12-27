// This is the synchronous version of the optimizer; which the Async one should be based on.
import { isDeterministic, isDeferrable } from './compiler.js'
import { OriginalImpl } from './constants.js'
import { coerceArray } from './utilities/coerceArray.js'
import { precoerceNumber, chargeText } from './utilities/downgrade.js'
import { startLoop } from './utilities/limits.js'
import { splitPathMemoized } from './utilities/splitPath.js'
import { isUnsafeKey, hasUnsafeKey } from './utilities/safeKey.js'

/**
 * Turns an expression like { '+': [1, 2] } into a function that can be called with data.
 * @param {*} logic
 * @param {*} engine
 * @param {string} methodName
 * @param {any[]} above
 * @returns A method that can be called to execute the logic.
 */
function getMethod (logic, engine, methodName, above) {
  const method = engine.methods[methodName]
  const called = method.method ? method.method : method

  if (method.lazy) {
    const args = logic[methodName]
    return (data, abv) => called(args, data, abv || above, engine)
  }

  let args = logic[methodName]
  if ((!args || typeof args !== 'object') && !method.optimizeUnary) args = [args]
  if (Array.isArray(args) && args.length === 1 && method.optimizeUnary && (!args[0] || typeof args[0] !== 'object')) args = args[0]

  if (Array.isArray(args)) {
    const optimizedArgs = args.map(l => optimize(l, engine, above))
    if (optimizedArgs.every(l => typeof l !== 'function')) return (data, abv) => called(optimizedArgs, data, abv || above, engine)

    if (optimizedArgs.length === 1) {
      const first = optimizedArgs[0]
      return (data, abv) => called([first(data, abv)], data, abv || above, engine)
    }

    if (optimizedArgs.length === 2) {
      const [first, second] = optimizedArgs
      if (typeof first === 'function' && typeof second === 'function') return (data, abv) => called([first(data, abv), second(data, abv)], data, abv || above, engine)
      if (typeof first === 'function') return (data, abv) => called([first(data, abv), second], data, abv || above, engine)
      return (data, abv) => called([first, second(data, abv)], data, abv || above, engine)
    }

    return (data, abv) => {
      const evaluatedArgs = optimizedArgs.map(l => typeof l === 'function' ? l(data, abv) : l)
      return called(evaluatedArgs, data, abv || above, engine)
    }
  } else {
    const optimizedArgs = optimize(args, engine, above)
    if (method.optimizeUnary) {
      const singleLayer = (data) => !data || typeof data[optimizedArgs] === 'undefined' || (typeof data[optimizedArgs] === 'function' && !engine.allowFunctions) ? null : data[optimizedArgs]
      if (typeof optimizedArgs === 'function') return (data, abv) => called(optimizedArgs(data, abv), data, abv || above, engine)
      if ((methodName === 'var' || methodName === 'val') && engine.methods[methodName][OriginalImpl]) {
        if (!optimizedArgs && methodName !== 'val') return (data) => (data === null || typeof data === 'undefined' || (typeof data === 'function' && !engine.allowFunctions)) ? null : data
        if (isUnsafeKey(optimizedArgs)) return (data, abv) => called(optimizedArgs, data, abv || above, engine)
        if (methodName === 'val' || typeof optimizedArgs === 'number' || (!optimizedArgs.includes('.') && !optimizedArgs.includes('\\'))) return singleLayer

        if (methodName === 'var' && !optimizedArgs.startsWith('../')) {
          const path = splitPathMemoized(String(optimizedArgs))
          if ((path.length === 2 || path.length === 3) && !hasUnsafeKey(path)) return pathAccessor(path, engine)
        }
      }
      return (data, abv) => called(optimizedArgs, data, abv || above, engine)
    }

    if (typeof optimizedArgs === 'function') return (data, abv) => called(coerceArray(optimizedArgs(data, abv)), data, abv || above, engine)
    return (data, abv) => called(coerceArray(optimizedArgs), data, abv || above, engine)
  }
}

const comparisons = {
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  // eslint-disable-next-line eqeqeq
  '==': (a, b) => a == b,
  '===': (a, b) => a === b,
  // eslint-disable-next-line eqeqeq
  '!=': (a, b) => a != b,
  '!==': (a, b) => a !== b
}

/**
 * Builds a fast reader for a path of one to three keys, unrolled for speed.
 *
 * Only null and undefined end a path early. Testing each step for truthiness
 * instead (`data && data[a] && data[a][b]`) returns a falsy value found along
 * the way, such as 0, false or '', in place of the value at the end of the path.
 * @param {(string|number)[]} path
 * @param {*} engine
 * @returns {(data: any) => any}
 */
function pathAccessor (path, engine) {
  const finish = (value) => value === undefined || (typeof value === 'function' && !engine.allowFunctions) ? null : value
  const [first, second, third] = path

  if (path.length === 1) return (data) => data === null || data === undefined ? null : finish(data[first])

  if (path.length === 2) {
    return (data) => {
      if (data === null || data === undefined) return null
      const a = data[first]
      return a === null || a === undefined ? null : finish(a[second])
    }
  }

  return (data) => {
    if (data === null || data === undefined) return null
    const a = data[first]
    if (a === null || a === undefined) return null
    const b = a[second]
    return b === null || b === undefined ? null : finish(b[third])
  }
}

/**
 * The shortcut for a `reduce` that only adds up or multiplies its list, held to the same size limit as `reduce` itself.
 * @param {'+'|'*'} name
 */
function fold (name, root, defaultValue, engine, above) {
  const method = engine.methods[name]
  const called = method.method ? method.method : method
  const list = optimize(root, engine, above)
  const initial = optimize(defaultValue, engine, above)
  const run = (data, abv) => {
    const items = startLoop((typeof list === 'function' ? list(data, abv) : list) || [], engine.options.maxArrayLength, engine)
    // With nothing to combine, `reduce` answers with the initial value, and throws if there is none.
    if (Array.isArray(items) && !items.length) return typeof defaultValue === 'undefined' ? items.reduce(Boolean) : typeof initial === 'function' ? initial(data, abv) : initial
    // The list has been charged for already, so the operator is not given the engine to charge it again.
    const total = called(method.optimizeUnary ? items : coerceArray(items), data, abv || above)
    const start = typeof defaultValue === 'undefined' ? (name === '+' ? 0 : 1) : typeof initial === 'function' ? initial(data, abv) : initial
    return called([total, start], data, abv || above, engine)
  }
  // A list that is written into the rule is only folded ahead of time if that cannot throw.
  return typeof list === 'function' || typeof initial === 'function' || !list || !list.length || engine.options.maxIterations !== Infinity ? run : run()
}

/**
 * Macro-type replacements to lift inefficient logic into more efficient forms.
 */
function checkIdioms (logic, engine, above) {
  // Hyper-Optimizations for val calls.
  if (logic.val && engine.methods.val[OriginalImpl] && Array.isArray(logic.val) && logic.val.length <= 3 && logic.val.every(i => typeof i !== 'object') && !hasUnsafeKey(logic.val)) {
    if (logic.val.length >= 1) return pathAccessor(logic.val, engine)
  }

  if ((logic.if || logic['?:']) && engine.methods.if[OriginalImpl] && Array.isArray(logic.if || logic['?:']) && (logic.if || logic['?:']).length === 3) {
    const [condition, truthy, falsy] = logic.if || logic['?:']
    const C = optimize(condition, engine, above)
    const T = optimize(truthy, engine, above)
    const F = optimize(falsy, engine, above)

    if (typeof C === 'function' && typeof T === 'function' && typeof F === 'function') return (data, abv) => engine.truthy(C(data, abv)) ? T(data, abv) : F(data, abv)
    if (typeof C === 'function' && typeof T === 'function') return (data, abv) => engine.truthy(C(data, abv)) ? T(data, abv) : F
    if (typeof C === 'function' && typeof F === 'function') return (data, abv) => engine.truthy(C(data, abv)) ? T : F(data, abv)
    if (typeof C === 'function') return (data, abv) => engine.truthy(C(data, abv)) ? T : F

    // Otherwise, C is not a function, and we can just return the result of the evaluation.
    return engine.truthy(C) ? T : F
  }

  // Hyper-Optimizations for Comparison Operators.
  // Own keys only: anything added to Object.prototype must not be taken for a comparison.
  for (const comparison of Object.keys(comparisons)) {
    if (logic[comparison] && Array.isArray(logic[comparison]) && engine.methods[comparison][OriginalImpl]) {
      const _comparisonFunc = comparisons[comparison]

      // Long strings are charged for and checked, as they are by the operator's method.
      const comparisonFunc = comparison.length === 3
        ? function comparisonFunc (a, b) {
          chargeText(a, b, engine)
          return _comparisonFunc(a, b)
        }
        : function comparisonFunc (a, b) {
          if ((typeof a === 'string' || a === null) && (typeof b === 'string' || b === null)) {
            chargeText(a, b, engine)
            return _comparisonFunc(a, b)
          }
          if (Number.isNaN(+precoerceNumber(a))) throw NaN
          if (Number.isNaN(+precoerceNumber(b)) && a !== null) throw NaN
          return _comparisonFunc(+a, +b)
        }

      if (logic[comparison].length === 2) {
        const [a, b] = logic[comparison]
        const A = optimize(a, engine, above)
        const B = optimize(b, engine, above)
        if (typeof A === 'function' && typeof B === 'function') return (data, abv) => comparisonFunc(A(data, abv), B(data, abv))
        if (typeof A === 'function') return (data, abv) => comparisonFunc(A(data, abv), B)
        if (typeof B === 'function') return (data, abv) => comparisonFunc(A, B(data, abv))
        return comparisonFunc(A, B)
      }

      if (logic[comparison].length === 3) {
        const [a, b, c] = logic[comparison]
        const A = optimize(a, engine, above)
        const B = optimize(b, engine, above)
        const C = optimize(c, engine, above)
        let prev
        if (typeof A === 'function' && typeof B === 'function' && typeof C === 'function') return (data, abv) => comparisonFunc(A(data, abv), (prev = B(data, abv))) && comparisonFunc(prev, C(data, abv))
        if (typeof A === 'function' && typeof B === 'function') return (data, abv) => comparisonFunc(A(data, abv), (prev = B(data, abv))) && comparisonFunc(prev, C)
        if (typeof A === 'function' && typeof C === 'function') return (data, abv) => comparisonFunc(A(data, abv), B) && comparisonFunc(B, C(data, abv))
        if (typeof B === 'function' && typeof C === 'function') return (data, abv) => comparisonFunc(A, (prev = B(data, abv))) && comparisonFunc(prev, C(data, abv))
        if (typeof A === 'function') return (data, abv) => comparisonFunc(A(data, abv), B) && comparisonFunc(B, C)
        if (typeof B === 'function') return (data, abv) => comparisonFunc(A, (prev = B(data, abv))) && comparisonFunc(prev, C)
        if (typeof C === 'function') return (data, abv) => comparisonFunc(A, B) && comparisonFunc(B, C(data, abv))
        return comparisonFunc(A, B) && comparisonFunc(B, C)
      }
    }
  }

  if (logic.reduce && Array.isArray(logic.reduce)) {
    const [root, mapper, defaultValue] = logic.reduce
    if (isFold(mapper, '+', engine)) return fold('+', root, defaultValue, engine, above)
    if (isFold(mapper, '*', engine)) return fold('*', root, defaultValue, engine, above)
  }
}

/**
 * The key that a `var` or `val` reads, when it is written out as a single name.
 */
function readKey (operand, engine) {
  if (!operand) return
  if (operand.var) return operand.var
  if (!operand.val || !engine.methods.val[OriginalImpl]) return
  return Array.isArray(operand.val) && operand.val.length === 1 ? operand.val[0] : operand.val
}

/**
 * Whether a `reduce` mapper does nothing but combine `accumulator` and `current` with the operator.
 */
function isFold (mapper, name, engine) {
  const operands = mapper && mapper[name]
  if (!operands || operands.length !== 2) return false
  const first = readKey(operands[0], engine)
  const second = readKey(operands[1], engine)
  return (first === 'accumulator' && second === 'current') || (first === 'current' && second === 'accumulator')
}

function optimizeOperation (logic, engine, above) {
  const idiomEnhancement = checkIdioms(logic, engine, above)
  if (typeof idiomEnhancement !== 'undefined') return idiomEnhancement

  const keys = Object.keys(logic)
  const methodName = keys[0]

  if (keys.length === 0) return logic

  const isData = engine.isData(logic, methodName)
  if (isData) return () => logic

  // eslint-disable-next-line no-throw-literal
  if (keys.length > 1) throw { type: 'Unknown Operator' }

  // If we have a deterministic function, we can just return the result of the evaluation,
  // basically inlining the operation.
  const deterministic = !engine.disableInline && isDeterministic(logic, engine, { engine })

  if (engine.methods[methodName]) {
    const result = getMethod(logic, engine, methodName, above)
    if (deterministic) return result()
    return result
  }

  // eslint-disable-next-line no-throw-literal
  throw { type: 'Unknown Operator', key: methodName }
}

/**
 * Processes the logic for the engine once so that it doesn't need to be traversed again.
 * @param {*} logic
 * @param {*} engine
 * @param {any[]} above
 * @returns A function that optimizes the logic for the engine in advance.
 */
export function optimize (logic, engine, above = []) {
  if (Array.isArray(logic)) {
    const arr = logic.map(l => optimize(l, engine, above))
    if (arr.every(l => typeof l !== 'function')) return arr
    return (data, abv) => arr.map(l => typeof l === 'function' ? l(data, abv) : l)
  };

  if (logic && typeof logic === 'object') {
    try {
      return optimizeOperation(logic, engine, above)
    } catch (error) {
      // Raised only if this part of the rule runs: see `isDeferrable`.
      if (!isDeferrable(error)) throw error
      return () => { throw error }
    }
  }

  return logic
}
