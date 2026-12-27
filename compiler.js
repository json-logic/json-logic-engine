// @ts-check
'use strict'

import {
  isSync,
  Sync,
  Compiled
} from './constants.js'

// asyncIterators is required for the compiler to operate as intended.
import asyncIterators from './async_iterators.js'
import { coerceArray } from './utilities/coerceArray.js'
import { countArguments } from './utilities/countArguments.js'
import { precoerceNumber, toNumber, assertSize, compareCheck, checkOperands, chainLink, assertAllowedDepth, contains, addAll, chargeList, containsWithin, assertResult, chargeObject, shortText, errorType, strictEqual, strictNotEqual } from './utilities/downgrade.js'
import { assertList, assertString, chargeString, mergeArrays, startLoop, joinList } from './utilities/limits.js'

/**
 * Provides a simple way to compile logic into a function that can be run.
 * @param {string[]} strings
 * @param  {...any} items
 * @returns {{ [Compiled]: string }}
 */
function compileTemplate (strings, ...items) {
  let res = ''
  const buildState = this
  for (let i = 0; i < strings.length; i++) {
    res += strings[i]
    if (i < items.length) {
      if (typeof items[i] === 'function') {
        this.methods.push(items[i])
        if (!isSync(items[i])) buildState.asyncDetected = true
        res += (isSync(items[i]) ? '' : ' await ') + 'methods[' + (buildState.methods.length - 1) + ']'
      } else if (items[i] && typeof items[i][Compiled] !== 'undefined') res += items[i][Compiled]
      else res += buildString(items[i], buildState)
    }
  }
  return { [Compiled]: res }
}

/**
 * @typedef BuildState
 * Used to keep track of the compilation.
 * @property {*} [engine]
 * @property {Object} [notTraversed]
 * @property {Object} [methods]
 * @property {Object} [state]
 * @property {Array} [processing]
 * @property {*} [async]
 * @property {Array} [above]
 * @property {Boolean} [asyncDetected]
 * @property {*} [values]
 * @property {Boolean} [avoidInlineAsync]
 * @property {string} [extraArguments]
 * @property {boolean} [budget] Whether the function should set up the budget for `maxIterations`.
 * @property {number} [temporaries] How many temporaries (see `temporary`) the function being built has asked for so far.
 * @property {(strings: string[], ...items: any[]) => { compiled: string }} [compile] A function that can be used to compile a template.
 */

/**
 * Checks if the value passed in is a primitive JS object / value.
 * @param {*} x
 * @returns
 */
function isPrimitive (x, preserveObject) {
  if (typeof x === 'number' && (x === Infinity || x === -Infinity || Number.isNaN(x))) return false
  return (
    x === null ||
    x === undefined ||
    ['Number', 'String', 'Boolean'].includes(x.constructor.name) ||
    (!preserveObject && x.constructor.name === 'Object')
  )
}

/**
 * Checks if the method & its inputs are deterministic.
 * @param {*} method
 * @param {*} engine
 * @param {BuildState} buildState
 * @returns
 */
export function isDeterministic (method, engine, buildState) {
  if (Array.isArray(method)) {
    return method.every((i) => isDeterministic(i, engine, buildState))
  }

  if (method && typeof method === 'object') {
    const func = Object.keys(method)[0]
    const lower = method[func]

    if (engine.isData(method, func)) return true
    if (func === undefined) return true

    // eslint-disable-next-line no-throw-literal
    if (!engine.methods[func]) throw { type: 'Unknown Operator', key: func }

    if (engine.methods[func].lazy) {
      return typeof engine.methods[func].deterministic === 'function'
        ? engine.methods[func].deterministic(lower, buildState)
        : engine.methods[func].deterministic
    }

    return typeof engine.methods[func].deterministic === 'function'
      ? engine.methods[func].deterministic(lower, buildState)
      : engine.methods[func].deterministic &&
      isDeterministic(lower, engine, buildState)
  }

  return true
}

/**
 * Checks if the method & its inputs are synchronous.
 * @param {*} method
 * @param {*} engine
 */
export function isDeepSync (method, engine) {
  if (!engine.async) return true

  if (Array.isArray(method)) return method.every(i => isDeepSync(i, engine))

  if (method && typeof method === 'object') {
    const keys = Object.keys(method)
    if (keys.length === 0) return true
    const func = keys[0]
    // An unknown operator is reported by whatever evaluates the rule next.
    if (engine.isData(method, func) || !engine.methods[func]) return true

    const lower = method[func]
    if (!isSync(engine.methods[func])) return false

    if (engine.methods[func].lazy) {
      if (typeof engine.methods[func][Sync] === 'function' && engine.methods[func][Sync](method, { engine })) return true
      return false
    }

    return isDeepSync(lower, engine)
  }

  return true
}

/**
 * Gives out the name of a variable that only the caller's generated code uses (declared automatically; see processBuiltString).
 * Unlike `prev`, which is shared, nothing else can overwrite it while the caller's code is running.
 * @param {BuildState} buildState
 * @returns {string}
 */
export function temporary (buildState) {
  buildState.temporaries = (buildState.temporaries || 0) + 1
  return `_t${buildState.temporaries}`
}

/**
 * Marks where the result of an inlined async call will be substituted into the generated code.
 * It uses NUL characters, because every string literal in the generated code goes through JSON.stringify,
 * which always escapes NUL; so this text can't appear in a rule's own strings.
 * @param {number} index
 */
function placeholder (index) {
  return `\u0000${index}\u0000`
}

/**
 * Async calls are started while the code is being built, and are only awaited at the end (or when the compiled function runs).
 * If building fails in between, nothing would ever listen to a rejection, and Node terminates the process on those.
 * This marks the rejection as handled; whoever awaits the promise later still receives it.
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
function unhandledSafe (promise) {
  promise.catch(() => {})
  return promise
}

/**
 * What runs an asynchronous part of a rule ahead of time. With a limit it needs a budget of its own, as it carries on
 * after the build that started it has moved on.
 */
function evaluator (engine) {
  return engine.options.maxIterations === Infinity ? engine : engine.createRuntime()
}

/**
 * Whether an error met while preparing a rule belongs to the part of the rule that caused it, and so is only raised if
 * that part runs: it may be in a branch that is never taken. A misspelled operator is reported straight away, and a spent
 * budget is about the work being done now, not about the rule.
 * @param {any} error
 */
export function isDeferrable (error) {
  return !error || (error.type !== 'Unknown Operator' && error.type !== 'Exceeded Allowed Iterations')
}

/** What generated code does where preparing the rule ran into an error. */
function rethrow (error) {
  throw error
}

/**
 * Builds the string for the function that will be evaluated.
 * @param {*} method
 * @param {BuildState} buildState
 * @returns
 */
function buildString (method, buildState = {}) {
  const {
    notTraversed = [],
    async,
    processing = [],
    values = [],
    engine
  } = buildState
  function pushValue (value, preserveObject = false) {
    // JSON has no negative zero, so it needs writing out.
    if (isPrimitive(value, preserveObject)) return value === 0 && 1 / value < 0 ? '-0' : JSON.stringify(value)
    values.push(value)
    return `values[${values.length - 1}]`
  }

  function defer (error) {
    if (!isDeferrable(error)) throw error
    values.push(error)
    return `rethrow(values[${values.length - 1}])`
  }

  if (Array.isArray(method)) {
    let res = ''
    for (let i = 0; i < method.length; i++) {
      if (i > 0) res += ','
      res += buildString(method[i], buildState)
    }
    return '[' + res + ']'
  }

  let asyncDetected = false

  function makeAsync (result) {
    buildState.asyncDetected = buildState.asyncDetected || asyncDetected
    if (async && asyncDetected) return `await ${result}`
    return result
  }

  if (method && typeof method === 'object') {
    const keys = Object.keys(method)
    const func = keys[0]

    if (!func) return pushValue(method)
    if (!engine.methods[func] || keys.length > 1) {
      // Check if this is supposed to be "data" rather than a function.
      if (engine.isData(method, func)) return pushValue(method, true)
      // eslint-disable-next-line no-throw-literal
      throw { type: 'Unknown Operator', key: func }
    }

    try {
      if (
        !buildState.engine.disableInline &&
        engine.methods[func] &&
        isDeterministic(method, engine, buildState)
      ) {
        if (isDeepSync(method, engine)) {
          return pushValue((engine.fallback || engine).run(method), true)
        } else if (!buildState.avoidInlineAsync) {
          processing.push(unhandledSafe(evaluator(engine).run(method).then(pushValue, defer)))
          return placeholder(processing.length - 1)
        } else {
          buildState.asyncDetected = true
          return `(await ${pushValue(unhandledSafe(evaluator(engine).run(method)))})`
        }
      }
    } catch (error) {
      return defer(error)
    }

    let lower = method[func]
    if ((!lower || typeof lower !== 'object') && (!engine.methods[func].lazy)) lower = [lower]

    if (engine.methods[func] && engine.methods[func].compile) {
      let str
      try {
        str = engine.methods[func].compile(lower, buildState)
      } catch (error) {
        return defer(error)
      }
      if (str[Compiled]) str = str[Compiled]

      if ((str || '').startsWith('await')) buildState.asyncDetected = true

      if (str !== false) return str
    }

    let coerce = engine.methods[func].optimizeUnary ? '' : 'coerceArray'
    if (!coerce && Array.isArray(lower) && lower.length === 1 && !Array.isArray(lower[0])) lower = lower[0]
    else if (coerce && Array.isArray(lower)) coerce = ''

    const argumentsDict = [', context', ', context, above', ', context, above, engine']

    if (typeof engine.methods[func] === 'function') {
      asyncDetected = !isSync(engine.methods[func])
      const argumentsNeeded = argumentsDict[countArguments(engine.methods[func]) - 1] || argumentsDict[2]
      return makeAsync(`engine.methods["${func}"](${coerce}(` + buildString(lower, buildState) + ')' + argumentsNeeded + ')')
    } else {
      asyncDetected = Boolean(async && engine.methods[func] && engine.methods[func].asyncMethod)
      const argCount = countArguments(asyncDetected ? engine.methods[func].asyncMethod : engine.methods[func].method)
      let argumentsNeeded = argumentsDict[argCount - 1] || argumentsDict[2]

      if (asyncDetected && typeof engine.methods[func][Sync] === 'function' && engine.methods[func][Sync](lower, { engine })) {
        asyncDetected = false
        argumentsNeeded = argumentsNeeded.replace('engine', 'engine.fallback')
      }

      if (engine.methods[func] && !engine.methods[func].lazy) {
        return makeAsync(`engine.methods["${func}"]${asyncDetected ? '.asyncMethod' : '.method'}(${coerce}(` + buildString(lower, buildState) + ')' + argumentsNeeded + ')')
      } else {
        notTraversed.push(lower)
        return makeAsync(`engine.methods["${func}"]${asyncDetected ? '.asyncMethod' : '.method'}(` + `notTraversed[${notTraversed.length - 1}]` + argumentsNeeded + ')')
      }
    }
  }
  return pushValue(method)
}

/**
 * Synchronously compiles the logic to a function that can run the logic more optimally.
 * @param {*} method
 * @param {BuildState} [buildState]
 * @returns
 */
function build (method, buildState = {}) {
  Object.assign(
    buildState,
    Object.assign(
      {
        notTraversed: [],
        methods: [],
        state: {},
        processing: [],
        async: buildState.engine.async,
        asyncDetected: false,
        values: [],
        compile: compileTemplate
      },
      buildState
    )
  )
  const budget = takeBudgetRequest(buildState)
  const str = buildString(method, buildState)
  return processBuiltString(method, str, buildState, budget)
}

/**
 * Asynchronously compiles the logic to a function that can run the logic more optimally. Also supports async logic methods.
 * @param {*} method
 * @param {BuildState} [buildState]
 * @returns
 */
async function buildAsync (method, buildState = {}) {
  Object.assign(
    buildState,
    Object.assign(
      {
        notTraversed: [],
        methods: [],
        state: {},
        processing: [],
        async: buildState.engine.async,
        asyncDetected: false,
        values: [],
        compile: compileTemplate
      },
      buildState
    )
  )
  const budget = takeBudgetRequest(buildState)
  const str = buildString(method, buildState)
  buildState.processing = await Promise.all(buildState.processing || [])
  return processBuiltString(method, str, buildState, budget)
}

/**
 * Whether the function being built has to give its evaluation a budget, which only the outermost function does.
 * @param {BuildState} buildState
 */
function takeBudgetRequest (buildState) {
  const { budget, engine } = buildState
  buildState.budget = false
  return Boolean(budget) && engine.options.maxIterations !== Infinity
}

// The names that the generated code may refer to; see processBuiltString.
const SCOPE_NAMES = ['values', 'methods', 'notTraversed', 'asyncIterators', 'engine', 'above', 'coerceArray', 'precoerceNumber', 'toNumber', 'assertSize', 'compareCheck', 'checkOperands', 'chainLink', 'assertAllowedDepth', 'assertList', 'assertString', 'chargeString', 'mergeArrays', 'startLoop', 'joinList', 'contains', 'addAll', 'chargeList', 'containsWithin', 'assertResult', 'chargeObject', 'shortText', 'errorType', 'strictEqual', 'strictNotEqual', 'rethrow']
const LITERAL = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|"(?:[^"\\]|\\.)*")$/
const VALUE_REFERENCE = /^values\[(\d+)\]$/

/**
 * When the whole rule folded into a constant (a JSON literal, or a reference to one of the pushed values),
 * the function is just that constant, and compiling source for it with eval would be wasted work.
 * @param {string} str
 * @param {any[]} values
 * @returns {{ value: any } | undefined}
 */
function asConstant (str, values) {
  if (LITERAL.test(str)) return { value: JSON.parse(str) }
  const reference = VALUE_REFERENCE.exec(str)
  if (reference) return { value: values[+reference[1]] }
}

/**
 * Takes the string that's been generated and does some post-processing on it to be evaluated.
 * @param {*} method
 * @param {*} str
 * @param {BuildState} buildState
 * @returns
 */
function processBuiltString (method, str, buildState, budget = false) {
  const {
    engine,
    methods,
    notTraversed,
    processing = [],
    values
  } = buildState

  const above = []

  // The replacer is a function so that `$'`, `` $` `` and `$&` in a result are not interpreted as replacement patterns.
  processing.forEach((item, x) => {
    str = str.replace(placeholder(x), () => item)
  })

  if (!buildState.asyncDetected) {
    const constant = asConstant(str, values)
    if (constant) return Object.assign(() => constant.value, { [Sync]: true, deterministic: true, aboveDetected: false })
  }

  // Only the helpers that the code refers to are declared (a name that merely appears inside a string is harmless);
  // compiling the source dominates the cost of building, and the full list was about half of the text of a small rule.
  const scope = { values, methods, notTraversed, asyncIterators, engine, above, coerceArray, precoerceNumber, toNumber, assertSize, compareCheck, checkOperands, chainLink, assertAllowedDepth, assertList, assertString, chargeString, mergeArrays, startLoop, joinList, contains, addAll, chargeList, containsWithin, assertResult, chargeObject, shortText, errorType, strictEqual, strictNotEqual, rethrow }
  // Code that neither loops nor calls an operator cannot charge, so it needs no budget. (A rule whose own strings contain
  // these names is only treated as if it might.) Code that has to wait is given a runtime of its own instead.
  const budgeted = budget && !buildState.asyncDetected && /startLoop|chargeString|joinList|mergeArrays|addAll|chargeList|containsWithin|assertResult|chargeObject|methods|notTraversed/.test(str)
  const used = SCOPE_NAMES.filter((name) => str.includes(name) || (budgeted && name === 'engine'))
  // Temporaries that the compilers asked for by name (see the comparison operators) are declared next to `prev`.
  const temporaries = [...new Set(str.match(/\b_t\d+\b/g) || [])]
  let body = `${str.includes('prev') ? 'let prev;' : ''} ${temporaries.length ? 'let ' + temporaries.join(', ') + ';' : ''} const result = ${str}; return result`
  // Setting up the budget is written into each function rather than wrapped around it: a wrapper that every rule shares
  // keeps the JavaScript engine from inlining any of them.
  if (budgeted) body = `const outermost = !engine.evaluating; if (outermost) { engine.evaluating = true; engine.budget = engine.options.maxIterations } try { ${body} } finally { if (outermost) { engine.evaluating = false;${engine.async ? ' engine.budget = 0' : ''} } }`
  const final = `(${used.join(', ')}) => ${buildState.asyncDetected ? 'async' : ''} (context ${buildState.extraArguments ? ',' + buildState.extraArguments : ''}) => { ${body} }`
  // console.log(str)
  // console.log(final)
  // eslint-disable-next-line no-eval
  const factory = (typeof globalThis !== 'undefined' ? globalThis : global).eval(final)
  const compiled = factory(...used.map((name) => scope[name]))

  // With a limit on an asynchronous engine, every evaluation has a runtime of its own (see `createRuntime`). The source
  // is compiled once; this makes a copy of the function that refers to that runtime, which only creates a closure.
  if (engine.async && engine.options.maxIterations !== Infinity) {
    compiled.methodList = methods
    compiled.forRuntime = (runtime, boundMethods) => factory(...used.map((name) => name === 'engine' ? runtime : name === 'methods' ? boundMethods : scope[name]))
  }

  return Object.assign(
    compiled, {
      [Sync]: !buildState.asyncDetected,
      deterministic: !str.includes('('),
      aboveDetected: typeof str === 'string' && str.includes(', above')
    })
}

export { build }
export { buildAsync }
export { buildString }
export { processBuiltString }

export default {
  build,
  buildAsync,
  buildString
}
