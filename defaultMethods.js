// @ts-check
'use strict'

import asyncIterators from './async_iterators.js'
import { Sync, isSync, Unfound, OriginalImpl, Compiled } from './constants.js'
import declareSync from './utilities/declareSync.js'
import { build, buildString, processBuiltString, temporary } from './compiler.js'
import chainingSupported from './utilities/chainingSupported.js'
import legacyMethods from './legacy.js'
import { precoerceNumber, assertAllowedDepth, assertKey, assertNotList, contains, containsWithin, assertResult, chargeObject, shortText, errorType, chargeText } from './utilities/downgrade.js'
import { assertString, chargeString, mergeArrays, startLoop, joinList } from './utilities/limits.js'
import { readable, read, allStaticSafeKeys } from './utilities/safeKey.js'

const INVALID_ARGUMENTS = { type: 'Invalid Arguments' }

function isDeterministic (method, engine, buildState) {
  if (Array.isArray(method)) {
    return method.every((i) => isDeterministic(i, engine, buildState))
  }
  if (method && typeof method === 'object') {
    const func = Object.keys(method)[0]
    const lower = method[func]

    if (engine.isData(method, func) || func === undefined) return true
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

function isSyncDeep (method, engine, buildState) {
  if (Array.isArray(method)) {
    return method.every((i) => isSyncDeep(i, engine, buildState))
  }

  if (method && typeof method === 'object') {
    const func = Object.keys(method)[0]
    const lower = method[func]
    if (engine.isData(method, func) || func === undefined) return true
    // eslint-disable-next-line no-throw-literal
    if (!engine.methods[func]) throw { type: 'Unknown Operator', key: func }
    if (engine.methods[func].lazy) return typeof engine.methods[func][Sync] === 'function' ? engine.methods[func][Sync](lower, buildState) : engine.methods[func][Sync]
    return typeof engine.methods[func][Sync] === 'function' ? engine.methods[func][Sync](lower, buildState) : engine.methods[func][Sync] && isSyncDeep(lower, engine, buildState)
  }

  return true
}

/**
 * What to call in the generated code to test the truthiness of an operand.
 * An operator that always returns a boolean (see `returnsBoolean`) doesn't need to go through `engine.truthy`,
 * as long as that is the stock one (which returns a boolean as it is).
 * @param {*} item The operand, as it is in the logic.
 * @param {import('./compiler.js').BuildState} buildState
 */
function truthyFor (item, buildState) {
  const { engine } = buildState
  if (item && typeof item === 'object' && !Array.isArray(item) && engine.truthy && engine.truthy.isStock) {
    const keys = Object.keys(item)
    if (keys.length === 1 && engine.methods[keys[0]] && engine.methods[keys[0]].returnsBoolean) return { [Compiled]: '' }
  }
  return { [Compiled]: 'engine.truthy' }
}

/**
 * Runs the logic with the given data.
 */
function runOptimizedOrFallback (logic, engine, data, above) {
  if (!logic) return logic
  if (typeof logic !== 'object') return logic

  if (!engine.disableInterpretedOptimization && engine.optimizedMap.has(logic)) {
    const optimized = engine.optimizedMap.get(logic)
    if (typeof optimized === 'function') return optimized(data, above)
    return optimized
  }

  return engine.run(logic, data, { above })
}

// The order matters: it is the operator's index in `chainLink`.
const chainOperators = ['<', '<=', '>', '>=', '==', '!=']
const oldAll = createArrayIterativeMethod('every', true)
const defaultMethods = {
  '+': (data, context, above, engine) => {
    if (!data) return 0
    if (typeof data === 'string') return precoerceNumber(+shortText(data))
    if (typeof data === 'number') return precoerceNumber(+data)
    if (typeof data === 'boolean') return precoerceNumber(+data)
    if (typeof data === 'object' && !Array.isArray(data)) throw NaN
    if (engine && data.length > 64) engine.charge(data.length)
    let res = 0
    for (let i = 0; i < data.length; i++) {
      if (data[i] && typeof data[i] === 'object') throw NaN
      res += +shortText(data[i])
    }
    if (Number.isNaN(res)) throw NaN
    return res
  },
  '*': (data, context, above, engine) => {
    if (data.length === 0) return 1
    if (engine && data.length > 64) engine.charge(data.length)
    let res = 1
    for (let i = 0; i < data.length; i++) {
      if (data[i] && typeof data[i] === 'object') throw NaN
      res *= +shortText(data[i])
    }
    if (Number.isNaN(res)) throw NaN
    return res
  },
  '/': (data, context, above, engine) => {
    if (data[0] && typeof data[0] === 'object') throw NaN

    if (data.length === 0) throw INVALID_ARGUMENTS
    if (data.length === 1) {
      if (!+shortText(data[0]) || (data[0] && typeof data[0] === 'object')) throw NaN
      return 1 / +data[0]
    }
    if (engine && data.length > 64) engine.charge(data.length)
    let res = +shortText(data[0])
    for (let i = 1; i < data.length; i++) {
      if ((data[i] && typeof data[i] === 'object') || !data[i]) throw NaN
      res /= +shortText(data[i])
    }
    if (Number.isNaN(res) || res === Infinity) throw NaN
    return res
  },
  '-': (data, context, above, engine) => {
    if (!data) return 0
    if (typeof data === 'string') return precoerceNumber(-shortText(data))
    if (typeof data === 'number') return precoerceNumber(-data)
    if (typeof data === 'boolean') return precoerceNumber(-data)
    if (typeof data === 'object' && !Array.isArray(data)) throw NaN
    if (data[0] && typeof data[0] === 'object') throw NaN
    if (data.length === 0) throw INVALID_ARGUMENTS
    if (data.length === 1) return precoerceNumber(-shortText(data[0]))
    if (engine && data.length > 64) engine.charge(data.length)
    let res = shortText(data[0])
    for (let i = 1; i < data.length; i++) {
      if (data[i] && typeof data[i] === 'object') throw NaN
      res -= +shortText(data[i])
    }
    if (Number.isNaN(res)) throw NaN
    return res
  },
  '%': (data, context, above, engine) => {
    if (data[0] && typeof data[0] === 'object') throw NaN

    if (data.length < 2) throw INVALID_ARGUMENTS
    if (engine && data.length > 64) engine.charge(data.length)
    let res = +shortText(data[0])
    for (let i = 1; i < data.length; i++) {
      if (data[i] && typeof data[i] === 'object') throw NaN
      res %= +shortText(data[i])
    }
    if (Number.isNaN(res)) throw NaN
    return res
  },
  throw: (type) => {
    if (Array.isArray(type)) type = type[0]
    if (typeof type === 'object') throw type

    // eslint-disable-next-line no-throw-literal
    throw { type }
  },
  max: (data, context, above, engine) => {
    if (!data.length || typeof data[0] !== 'number') throw INVALID_ARGUMENTS
    if (engine && data.length > 64) engine.charge(data.length)
    let max = data[0]
    for (let i = 1; i < data.length; i++) {
      if (typeof data[i] !== 'number') throw INVALID_ARGUMENTS
      if (data[i] > max) max = data[i]
    }
    return max
  },
  min: (data, context, above, engine) => {
    if (!data.length || typeof data[0] !== 'number') throw INVALID_ARGUMENTS
    if (engine && data.length > 64) engine.charge(data.length)
    let min = data[0]
    for (let i = 1; i < data.length; i++) {
      if (typeof data[i] !== 'number') throw INVALID_ARGUMENTS
      if (data[i] < min) min = data[i]
    }
    return min
  },
  in: ([item, array], context, above, engine) => engine ? containsWithin(array, item, engine) : contains(array, item),
  preserve: {
    lazy: true,
    method: declareSync((i) => i, true),
    [Sync]: () => true
  },
  if: {
    [OriginalImpl]: true,
    method: (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS

      if (input.length === 1) return runOptimizedOrFallback(input[0], engine, context, above)
      if (input.length < 2) return null

      input = [...input]
      if (input.length % 2 !== 1) input.push(null)

      // fallback to the default if the condition is false
      const onFalse = input.pop()

      // while there are still conditions
      while (input.length) {
        const check = input.shift()
        const onTrue = input.shift()

        const test = runOptimizedOrFallback(check, engine, context, above)

        // if the condition is true, run the true branch
        if (engine.truthy(test)) return runOptimizedOrFallback(onTrue, engine, context, above)
      }

      return runOptimizedOrFallback(onFalse, engine, context, above)
    },
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    deterministic: (data, buildState) => {
      return isDeterministic(data, buildState.engine, buildState)
    },
    asyncMethod: async (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS

      // check the bounds
      if (input.length === 1) return engine.run(input[0], context, { above })
      if (input.length < 2) return null

      input = [...input]

      if (input.length % 2 !== 1) input.push(null)

      // fallback to the default if the condition is false
      const onFalse = input.pop()

      // while there are still conditions
      while (input.length) {
        const check = input.shift()
        const onTrue = input.shift()

        const test = await engine.run(check, context, { above })

        // if the condition is true, run the true branch
        if (engine.truthy(test)) return engine.run(onTrue, context, { above })
      }

      return engine.run(onFalse, context, { above })
    },
    lazy: true
  },
  '<': createComparator('<', (a, b) => a < b),
  '<=': createComparator('<=', (a, b) => a <= b),
  '>': createComparator('>', (a, b) => a > b),
  '>=': createComparator('>=', (a, b) => a >= b),
  // eslint-disable-next-line eqeqeq
  '==': createComparator('==', (a, b) => a == b),
  '===': createComparator('===', (a, b) => a === b),
  // eslint-disable-next-line eqeqeq
  '!=': createComparator('!=', (a, b) => a != b),
  '!==': createComparator('!==', (a, b) => a !== b),
  or: {
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (arr, context, above, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS
      if (!arr.length) return null

      let item
      for (let i = 0; i < arr.length; i++) {
        item = runOptimizedOrFallback(arr[i], engine, context, above)
        if (engine.truthy(item)) return item
      }

      return item
    },
    asyncMethod: async (arr, _1, _2, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS
      if (!arr.length) return null

      let item
      for (let i = 0; i < arr.length; i++) {
        item = await engine.run(arr[i], _1, { above: _2 })
        if (engine.truthy(item)) return item
      }

      return item
    },
    deterministic: (data, buildState) => isDeterministic(data, buildState.engine, buildState),
    compile: (data, buildState) => {
      let res = buildState.compile``
      if (Array.isArray(data)) {
        if (!data.length) return buildState.compile`null`
        for (let i = 0; i < data.length; i++) res = buildState.compile`${res} ${truthyFor(data[i], buildState)}(prev = ${data[i]}) ? prev : `
        res = buildState.compile`${res} prev`
        return res
      }
      return false
    },
    lazy: true
  },
  '??': {
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (arr, context, above, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS

      let item
      for (let i = 0; i < arr.length; i++) {
        item = runOptimizedOrFallback(arr[i], engine, context, above)
        if (item !== null && item !== undefined) return item
      }

      if (item === undefined) return null
      return item
    },
    asyncMethod: async (arr, _1, _2, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS

      let item
      for (let i = 0; i < arr.length; i++) {
        item = await engine.run(arr[i], _1, { above: _2 })
        if (item !== null && item !== undefined) return item
      }

      if (item === undefined) return null
      return item
    },
    deterministic: (data, buildState) => isDeterministic(data, buildState.engine, buildState),
    compile: (data, buildState) => {
      if (!chainingSupported()) return false

      if (Array.isArray(data) && data.length) {
        return `(${data.map((i, x) => {
          const built = buildString(i, buildState)
          // Every operand that is code is parenthesized, the last one too: `??` can't be mixed with `||` or `&&` unless they are.
          if (Array.isArray(i) || !i || typeof i !== 'object') return built
          return '(' + built + ')'
        }).join(' ?? ')})`
      }
      return `(${buildString(data, buildState)}).reduce((a,b) => (a) ?? b, null)`
    },
    lazy: true
  },
  try: {
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (arr, context, above, engine) => {
      if (!Array.isArray(arr)) arr = [arr]

      let item
      let lastError
      for (let i = 0; i < arr.length; i++) {
        try {
          // Todo: make this message thing more robust.
          if (lastError) item = runOptimizedOrFallback(arr[i], engine, { type: errorType(lastError) }, [null, context, above])
          else item = runOptimizedOrFallback(arr[i], engine, context, above)
          return item
        } catch (e) {
          if (Number.isNaN(e)) lastError = { message: 'NaN' }
          else lastError = e
        }
      }

      throw lastError
    },
    asyncMethod: async (arr, _1, _2, engine) => {
      if (!Array.isArray(arr)) arr = [arr]

      let item
      let lastError
      for (let i = 0; i < arr.length; i++) {
        try {
          // Todo: make this message thing more robust.
          if (lastError) item = await engine.run(arr[i], { type: errorType(lastError) }, { above: [null, _1, _2] })
          else item = await engine.run(arr[i], _1, { above: _2 })
          return item
        } catch (e) {
          if (Number.isNaN(e)) lastError = { message: 'NaN' }
          else lastError = e
        }
      }

      throw lastError
    },
    deterministic: (data, buildState) => {
      // Each branch is looked through once: doing the first one twice doubles the work at every level of nesting.
      const [first, ...rest] = Array.isArray(data) ? data : [data]
      return isDeterministic(first, buildState.engine, { ...buildState, insideTry: true }) && isDeterministic(rest, buildState.engine, { ...buildState, insideIterator: true, insideTry: true })
    },
    lazy: true,
    compile: (data, buildState) => {
      if (!Array.isArray(data) || !data.length) return false
      let res

      try {
        // This is a very specific optimization to speed up the common case of trying to coerce a value to a number, and falling back to a different value.
        // Only for a constant fallback: anything else would be compiled a second time below, doubling the work at every level of
        // nesting, and belongs in the `catch`, where it reads the error rather than the data.
        if (data[0] && typeof data[0] === 'object' && '+' in data[0] && data.length > 1 && (!data[1] || typeof data[1] !== 'object')) {
          res = buildState.compile`((context, above) => { try { const precoerceNumber = shortText; return Number.isNaN(prev = ${data[0]}) ? ${data[1]} : prev  } catch(err) { above = [null, context, above]; context = { type: errorType(err) }; `
        } else {
          res = buildState.compile`((context, above) => { try { return ${data[0]} } catch(err) { above = [null, context, above]; context = { type: errorType(err) }; `
        }
      } catch (err) {
        // eslint-disable-next-line no-ex-assign
        if (Number.isNaN(err)) err = { type: 'NaN' }
        res = { [Compiled]: `((context, above) => { { above = [null, context, above]; context = ${JSON.stringify(err)}; ` }
      }

      if (data.length > 1) {
        for (let i = 1; i < data.length; i++) {
          try {
            if (i === data.length - 1) res = buildState.compile`${res} try { return ${data[i]} } catch(err) { throw err; } `
            else res = buildState.compile`${res} try { return ${data[i]} } catch(err) { context = { type: errorType(err) }; } `
          } catch (err) {
            // eslint-disable-next-line no-ex-assign
            if (Number.isNaN(err)) err = { type: 'NaN' }
            if (i === data.length - 1) res = buildState.compile`${res} throw ${{ [Compiled]: JSON.stringify(err) }} `
            else res = buildState.compile`${res} ${{ [Compiled]: `context = ${JSON.stringify(err)};` }}`
          }
        }
      } else {
        if (res[Compiled].includes('err')) res = buildState.compile`${res} throw err;`
        else res = buildState.compile`${res} throw context;`
      }

      res = buildState.compile`${res} } })(context, above)`
      if (res[Compiled].includes('await')) res[Compiled] = res[Compiled].replace('((context', 'await (async (context')

      return res
    }
  },
  and: {
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (arr, context, above, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS
      if (!arr.length) return null

      let item
      for (let i = 0; i < arr.length; i++) {
        item = runOptimizedOrFallback(arr[i], engine, context, above)
        if (!engine.truthy(item)) return item
      }
      return item
    },
    asyncMethod: async (arr, _1, _2, engine) => {
      if (!Array.isArray(arr)) throw INVALID_ARGUMENTS
      if (!arr.length) return null
      let item
      for (let i = 0; i < arr.length; i++) {
        item = await engine.run(arr[i], _1, { above: _2 })
        if (!engine.truthy(item)) return item
      }
      return item
    },
    lazy: true,
    deterministic: (data, buildState) => isDeterministic(data, buildState.engine, buildState),
    compile: (data, buildState) => {
      let res = buildState.compile``
      if (Array.isArray(data)) {
        if (!data.length) return buildState.compile`null`
        for (let i = 0; i < data.length; i++) res = buildState.compile`${res} !${truthyFor(data[i], buildState)}(prev = ${data[i]}) ? prev : `
        res = buildState.compile`${res} prev`
        return res
      }

      return false
    }
  },
  substr: ([string, from, end], context, above, engine) => {
    assertNotList(shortText(from))
    assertNotList(shortText(end))
    // Taking a piece of a string that was joined together makes a copy of all of it, which the piece then holds on to.
    // So it is the whole string that is charged for, and only a long one.
    if (string.length > 1024) engine.charge(string.length >>> 6)
    if (end < 0) {
      const result = string.substr(from)
      return result.substr(0, result.length + end)
    }
    return string.substr(from, end)
  },
  length: {
    method: (data, context, above, engine) => {
      if (!data) throw INVALID_ARGUMENTS
      const parsed = runOptimizedOrFallback(data, engine, context, above)
      const i = Array.isArray(data) ? parsed[0] : parsed
      if (typeof i === 'string' || Array.isArray(i)) return i.length
      if (i && typeof i === 'object') return countKeys(i, engine)
      throw INVALID_ARGUMENTS
    },
    asyncMethod: async (data, context, above, engine) => {
      if (!data) throw INVALID_ARGUMENTS
      const parsed = await runOptimizedOrFallback(data, engine, context, above)
      const i = Array.isArray(data) ? parsed[0] : parsed
      if (typeof i === 'string' || Array.isArray(i)) return i.length
      if (i && typeof i === 'object') return countKeys(i, engine)
      throw INVALID_ARGUMENTS
    },
    deterministic: (data, buildState) => isDeterministic(data, buildState.engine, buildState),
    lazy: true
  },
  exists: {
    method: (key, context, above, engine) => {
      const result = defaultMethods.val.method(key, context, above, engine, Unfound)
      return result !== Unfound
    },
    deterministic: false
  },
  val: {
    [OriginalImpl]: true,
    [Sync]: true,
    method: (args, context, above, engine, /** @type {null | Symbol} */ unFound = null) => {
      if (Array.isArray(args) && args.length === 1 && !Array.isArray(args[0])) args = args[0]
      // A unary optimization
      if (!Array.isArray(args)) {
        if (unFound && !(context && args in context && readable(context, args))) return unFound
        if (context === null || context === undefined) return null
        const result = read(context, args)
        if (typeof result === 'undefined') return null
        if (typeof result === 'function' && !engine.allowFunctions) return unFound
        return result
      }
      let result = context
      let start = 0
      // This block handles scope traversal
      if (Array.isArray(args[0]) && args[0].length === 1) {
        start++
        const climb = +Math.abs(assertNotList(shortText(args[0][0])))
        let pos = 0
        for (let i = 0; i < climb; i++) {
          result = above[pos++]
          if (i === above.length - 1 && Array.isArray(result)) {
            above = result
            result = result[0]
            pos = 1
          }
          // Past the top there is nothing more to find, however far the rule asks to go.
          if (result === undefined && pos >= above.length) break
        }
      }
      // This block handles traversing the path
      for (let i = start; i < args.length; i++) {
        if (typeof args[i] === 'object') assertKey(args[i], engine)
        if (unFound && !(result && args[i] in result && readable(result, args[i]))) return unFound
        if (result === null || result === undefined) return null
        result = read(result, args[i])
      }
      if (typeof result === 'undefined') return unFound
      if (typeof result === 'function' && !engine.allowFunctions) return unFound
      return result
    },
    optimizeUnary: true,
    deterministic: (data, buildState) => {
      if (!buildState.insideIterator) return false
      let path = Array.isArray(data) ? data : [data]
      if (Array.isArray(path[0]) && path[0].length === 1) {
        const [climb] = path[0]
        if ((climb && typeof climb === 'object') || Math.abs(climb) >= 2) return false
        path = path.slice(1)
      }
      // A path that is worked out when the rule runs could lead anywhere.
      return path.every(key => !key || typeof key !== 'object')
    },
    compile: (data, buildState) => {
      function wrapNull (data) {
        let res
        if (!chainingSupported()) res = buildState.compile`(((a) => a === null || a === undefined ? null : a)(${data}))`
        else res = buildState.compile`(${data} ?? null)`
        if (!buildState.engine.allowFunctions) res = buildState.compile`(typeof (prev = ${res}) === 'function' ? null : prev)`
        return res
      }

      if (typeof data === 'object' && !Array.isArray(data)) {
        // If the input for this function can be inlined, we will do so right here.
        if (isSyncDeep(data, buildState.engine, buildState) && isDeterministic(data, buildState.engine, buildState) && !buildState.engine.disableInline) data = (buildState.engine.fallback || buildState.engine).run(data, buildState.context, { above: buildState.above })
        else return false
      }
      if (Array.isArray(data) && Array.isArray(data[0])) {
        // A very, very specific optimization.
        if (buildState.iteratorCompile && Math.abs(data[0][0] || 0) === 1 && data[1] === 'index') return buildState.compile`index`
        return false
      }
      if (Array.isArray(data) && data.length === 1) data = data[0]
      // Only literal keys are read without a check; anything dynamic, or that reaches the prototype chain, is left to the method.
      if (!allStaticSafeKeys(Array.isArray(data) ? data : [data])) return false
      if (data === null) return wrapNull(buildState.compile`context`)
      if (!Array.isArray(data)) {
        if (chainingSupported()) return wrapNull(buildState.compile`context?.[${data}]`)
        // Without optional chaining, step over null/undefined only; `(context || 0)` would
        // also replace falsy values such as '' (whose `length` is 0).
        return wrapNull(buildState.compile`((a) => a === null || a === undefined ? undefined : a[${data}])(context)`)
      }
      if (Array.isArray(data)) {
        let res = buildState.compile`context`
        for (let i = 0; i < data.length; i++) {
          if (data[i] === null) continue
          if (chainingSupported()) res = buildState.compile`${res}?.[${data[i]}]`
          else res = buildState.compile`((a) => a === null || a === undefined ? undefined : a[${data[i]}])(${res})`
        }
        return wrapNull(buildState.compile`(${res})`)
      }
      return false
    }
  },
  map: createArrayIterativeMethod('map'),
  some: {
    ...createArrayIterativeMethod('some', true),
    method: (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS
      let [selector, mapper] = input

      selector = startLoop(runOptimizedOrFallback(selector, engine, context, above) || [], engine.options.maxArrayLength, engine)

      for (let i = 0; i < selector.length; i++) {
        if (engine.truthy(runOptimizedOrFallback(mapper, engine, selector[i], [{ iterator: selector, index: i }, context, above]))) return true
      }
      return false
    }
  },
  all: {
    [Sync]: oldAll[Sync],
    method: (args, context, above, engine) => {
      if (!Array.isArray(args)) throw INVALID_ARGUMENTS
      const selector = startLoop(runOptimizedOrFallback(args[0], engine, context, above) || [], engine.options.maxArrayLength, engine)
      if (Array.isArray(selector) && selector.length === 0) return false

      const mapper = args[1]

      for (let i = 0; i < selector.length; i++) {
        if (!engine.truthy(runOptimizedOrFallback(mapper, engine, selector[i], [{ iterator: selector, index: i }, context, above]))) return false
      }
      return true
    },
    asyncMethod: async (args, context, above, engine) => {
      if (Array.isArray(args)) {
        const first = await engine.run(args[0], context, above)
        // As in the synchronous method, a list that is missing (or otherwise falsy) counts as an empty one.
        if (!first || (Array.isArray(first) && first.length === 0)) return false
      }
      return oldAll.asyncMethod(args, context, above, engine)
    },
    compile: (data, buildState) => {
      if (!Array.isArray(data)) return false
      // Like the method, a list that is missing (or otherwise falsy) counts as an empty one, and `all` is false for an empty list.
      return buildState.compile`!(prev = ${data[0]}) || (Array.isArray(prev) && prev.length === 0) ? false : ${oldAll.compile([{ [Compiled]: 'prev' }, data[1]], buildState)}`
    },
    deterministic: oldAll.deterministic,
    lazy: oldAll.lazy
  },
  none: {
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    lazy: true,
    method: (val, context, above, engine) => !defaultMethods.some.method(val, context, above, engine),
    asyncMethod: async (val, context, above, engine) => !(await defaultMethods.some.asyncMethod(val, context, above, engine)),
    compile: (data, buildState) => {
      const result = defaultMethods.some.compile(data, buildState)
      return result ? buildState.compile`!(${result})` : false
    }
  },
  merge: {
    method: (args, context, above, engine) => Array.isArray(args) ? mergeArrays(args, engine.options.maxArrayLength, engine.options.maxIterations === Infinity ? undefined : engine) : [args],
    compile: (data, buildState) => {
      const max = maxLength(buildState, 'maxArrayLength')
      const budget = { [Compiled]: buildState.engine.options.maxIterations === Infinity ? '' : ', engine' }
      if (Array.isArray(data)) return buildState.compile`mergeArrays(${data}, ${max}${budget})`
      return buildState.compile`mergeArrays(coerceArray(${data}), ${max}${budget})`
    },
    [Sync]: true
  },
  filter: createArrayIterativeMethod('filter', true),
  reduce: {
    deterministic: (data, buildState) => {
      return (
        isDeterministic(data[0], buildState.engine, buildState) &&
        isDeterministic(data[1], buildState.engine, {
          ...buildState,
          insideIterator: true
        }) &&
        // The initial value may be read from the data as well.
        isDeterministic(data[2], buildState.engine, buildState)
      )
    },
    compile: (data, buildState) => {
      if (!Array.isArray(data)) throw INVALID_ARGUMENTS
      const { async } = buildState
      let [selector, mapper, defaultValue] = data
      selector = loopOver({ [Compiled]: `(${buildString(selector, buildState)} || [])` }, buildState)[Compiled]
      if (typeof defaultValue !== 'undefined') {
        defaultValue = buildString(defaultValue, buildState)
      }
      const mapState = {
        ...buildState,
        extraArguments: 'above',
        avoidInlineAsync: true
      }
      const body = buildString(mapper, mapState)
      // The names of the temporaries have to stay unique across the whole function, now that the mapper's code may be part of it.
      buildState.temporaries = mapState.temporaries
      const verifyAccumulator = buildState.engine.options.maxDepth === Infinity ? '' : 'assertAllowedDepth'
      const depth = verifyAccumulator ? `, ${Number(buildState.engine.options.maxDepth)}, engine` : ''

      // Plain synchronous code that has no use for the scopes above it goes right into the callback, instead of being called through `methods`.
      if (!(async && (mapState.asyncDetected || selector.includes('await'))) && !body.includes(', above')) {
        const call = `((context) => { ${declarations(body)}return ${body} })({ accumulator: a, current: b })`
        if (typeof defaultValue !== 'undefined') return `${selector}.reduce((a,b) => ${verifyAccumulator}(${call}${depth}), ${verifyAccumulator}(${defaultValue}${depth}))`
        return `${selector}.reduce((a,b) => ${verifyAccumulator}(${call}${depth}))`
      }

      mapper = processBuiltString(mapper, body, mapState)
      const aboveArray = mapper.aboveDetected ? '[null, context, above]' : 'null'
      buildState.methods.push(mapper)

      if (async) {
        if (!isSync(mapper) || selector.includes('await')) {
          buildState.asyncDetected = true
          if (typeof defaultValue !== 'undefined') {
            return `await asyncIterators.reduce(${selector}, (a,b) => methods[${buildState.methods.length - 1}]({ accumulator: a, current: b }, ${aboveArray}), ${defaultValue}, ${buildState.engine.options.maxDepth}, engine)`
          }
          return `await asyncIterators.reduce(${selector}, (a,b) => methods[${buildState.methods.length - 1}]({ accumulator: a, current: b }, ${aboveArray}), undefined, ${buildState.engine.options.maxDepth}, engine)`
        }
      }

      if (typeof defaultValue !== 'undefined') {
        return `${selector}.reduce((a,b) => ${verifyAccumulator}(methods[${buildState.methods.length - 1}]({ accumulator: a, current: b }, ${aboveArray})${depth}), ${verifyAccumulator}(${defaultValue}${depth}))`
      }
      return `${selector}.reduce((a,b) => ${verifyAccumulator}(methods[${buildState.methods.length - 1}]({ accumulator: a, current: b }, ${aboveArray})${depth}))`
    },
    method: (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS
      let [selector, mapper, defaultValue] = input

      defaultValue = assertAllowedDepth(runOptimizedOrFallback(defaultValue, engine, context, above), engine.options.maxDepth, engine)
      selector = startLoop(runOptimizedOrFallback(selector, engine, context, above) || [], engine.options.maxArrayLength, engine)
      let func = (accumulator, current) => assertAllowedDepth(engine.run(mapper, { accumulator, current }, { above: [selector, context, above] }), engine.options.maxDepth, engine)

      if (engine.optimizedMap.has(mapper) && typeof engine.optimizedMap.get(mapper) === 'function') {
        const optimized = engine.optimizedMap.get(mapper)
        func = (accumulator, current) => assertAllowedDepth(optimized({ accumulator, current }, [selector, context, above]), engine.options.maxDepth, engine)
      }

      if (typeof defaultValue === 'undefined') return selector.reduce(func)

      return selector.reduce(func, defaultValue)
    },
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    asyncMethod: async (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS
      let [selector, mapper, defaultValue] = input

      defaultValue = assertAllowedDepth(await engine.run(defaultValue, context, { above }), engine.options.maxDepth, engine)
      selector = startLoop((await engine.run(selector, context, { above })) || [], engine.options.maxArrayLength, engine)
      return asyncIterators.reduce(
        selector,
        (accumulator, current) => {
          return engine.run(
            mapper,
            {
              accumulator,
              current
            },
            {
              above: [selector, context, above]
            }
          )
        },
        defaultValue,
        engine.options.maxDepth,
        engine
      )
    },
    lazy: true
  },
  '!': (value, _1, _2, engine) => Array.isArray(value) ? !engine.truthy(value[0]) : !engine.truthy(value),
  '!!': (value, _1, _2, engine) => Boolean(Array.isArray(value) ? engine.truthy(value[0]) : engine.truthy(value)),
  cat: {
    [OriginalImpl]: true,
    [Sync]: true,
    method: (arr, context, above, engine) => {
      const max = engine.options.maxStringLength
      if (typeof arr === 'string') return assertString(arr, max)
      // Nothing joins to nothing, as it does inside a list.
      if (arr === null || arr === undefined) return ''
      if (!Array.isArray(arr)) return assertString(arr.toString(), max)
      // The list may come from the data rather than be written into the rule, and a loop can ask many times over. The
      // handful of arguments that are written out are not worth counting.
      if (arr.length > 64) engine.charge(arr.length)
      let res = ''
      for (let i = 0; i < arr.length; i++) {
        if (arr[i] === null || arr[i] === undefined) continue
        res += typeof arr[i] === 'object' ? joinList(arr[i], engine) : arr[i]
      }
      return chargeString(res, max, engine)
    },
    deterministic: true,
    optimizeUnary: true,
    compile: (data, buildState) => {
      if (typeof data === 'string') return JSON.stringify(data)
      if (typeof data === 'number') return '"' + JSON.stringify(data) + '"'
      if (!Array.isArray(data)) return false
      let res = buildState.compile`''`
      for (let i = 0; i < data.length; i++) {
        const item = data[i]
        // Like the interpreter, nulls are left out rather than written as "null".
        if (item === null) continue
        // Literals can't be null; anything else is only known when it runs.
        if (typeof item !== 'object') res = buildState.compile`${res} + ${item}`
        // A list is charged for as it is written out (see joinList). Strings, the usual case, are just added.
        else if (buildState.engine.options.maxIterations !== Infinity) res = buildState.compile`${res} + ((prev = ${item}) == null ? '' : typeof prev === 'object' ? joinList(prev, engine) : prev)`
        else if (Array.isArray(item)) res = buildState.compile`${res} + ${item}`
        else res = buildState.compile`${res} + ((prev = ${item}) == null ? '' : prev)`
      }
      const max = maxLength(buildState, 'maxStringLength')
      if (buildState.engine.options.maxIterations !== Infinity) return buildState.compile`chargeString(${res}, ${max}, engine)`
      return buildState.compile`assertString(${res}, ${max})`
    }
  },
  keys: ([obj], context, above, engine) => {
    if (typeof obj !== 'object') return []
    const result = Object.keys(obj)
    if (result.length > 64) engine.charge(result.length)
    return result
  },
  pipe: {
    lazy: true,
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (args, context, above, engine) => {
      if (!Array.isArray(args)) throw new Error('Data for pipe must be an array')
      let answer = engine.run(args[0], context, { above: [args, context, above] })
      for (let i = 1; i < args.length; i++) answer = engine.run(args[i], answer, { above: [args, context, above] })
      return assertResult(answer, engine.options.maxDepth + 1, engine)
    },
    asyncMethod: async (args, context, above, engine) => {
      if (!Array.isArray(args)) throw new Error('Data for pipe must be an array')
      let answer = await engine.run(args[0], context, { above: [args, context, above] })
      for (let i = 1; i < args.length; i++) answer = await engine.run(args[i], answer, { above: [args, context, above] })
      return assertResult(answer, engine.options.maxDepth + 1, engine)
    },
    compile: (args, buildState) => {
      // The method is what rejects anything else.
      if (!Array.isArray(args) || !args.length) return false
      let res = buildState.compile`${args[0]}`
      for (let i = 1; i < args.length; i++) res = buildState.compile`${build(args[i], { ...buildState, extraArguments: 'above', avoidInlineAsync: true })}(${res}, [null, context, above])`
      return checkedCode(res, buildState)
    },
    deterministic: (data, buildState) => {
      // An empty pipe is left to the method: there is no value to write into the code.
      if (!Array.isArray(data) || !data.length) return false
      data = [...data]
      const first = data.shift()
      return isDeterministic(first, buildState.engine, buildState) && isDeterministic(data, buildState.engine, { ...buildState, insideIterator: true })
    }
  },
  eachKey: {
    lazy: true,
    [Sync]: (data, buildState) => isSyncDeep(Object.values(data[Object.keys(data)[0]]), buildState.engine, buildState),
    method: (object, context, above, engine) => {
      assertKeyCount(object)
      const result = Object.keys(object).reduce((accumulator, key) => {
        const item = object[key]
        Object.defineProperty(accumulator, key, {
          enumerable: true,
          value: engine.run(item, context, { above })
        })
        return accumulator
      }, {})
      return chargeObject(result, engine)
    },
    deterministic: (data, buildState) => {
      if (data && typeof data === 'object') {
        return Object.values(data).every((i) => {
          return isDeterministic(i, buildState.engine, buildState)
        })
      }
      throw INVALID_ARGUMENTS
    },
    compile: (data, buildState) => {
      // what's nice about this is that I don't have to worry about whether it's async or not, the lower entries take care of that ;)
      // however, this is not engineered support yields, I will have to make a note of that & possibly support it at a later point.
      if (data && typeof data === 'object') {
        assertKeyCount(data)
        const result = `({ ${Object.keys(data)
          .reduce((accumulator, key) => {
            accumulator.push(
              // @ts-ignore Never[] is not accurate
              // Written plainly, `__proto__` would set the object's prototype rather than a key.
              `${key === '__proto__' ? '["__proto__"]' : JSON.stringify(key)}: ${buildString(data[key], buildState)}`
            )
            return accumulator
          }, [])
          .join(',')} })`
        return buildState.engine.options.maxIterations === Infinity ? result : `chargeObject(${result}, engine)`
      }
      throw INVALID_ARGUMENTS
    },
    asyncMethod: async (object, context, above, engine) => {
      assertKeyCount(object)
      const result = await asyncIterators.reduce(
        Object.keys(object),
        async (accumulator, key) => {
          const item = object[key]
          Object.defineProperty(accumulator, key, {
            enumerable: true,
            value: await engine.run(item, context, { above })
          })
          return accumulator
        },
        {},
        Infinity
      )
      return chargeObject(result, engine)
    }
  }
}

/** A size limit, written into the compiled code as a number. */
function maxLength (buildState, option) {
  return { [Compiled]: String(Number(buildState.engine.options[option])) }
}

/**
 * Code for the list that a loop goes through. The budget is only charged if there is a limit, so that there is
 * nothing to pay for otherwise.
 */
function loopOver (list, buildState) {
  const { maxArrayLength, maxIterations } = buildState.engine.options
  const max = Number(maxArrayLength)
  if (maxIterations === Infinity) return { [Compiled]: `assertList(${list[Compiled]}, ${max})` }
  const code = list[Compiled]
  // Where the code is known to give a real list, the charge is written out, and the function is only called to throw.
  if (!code.startsWith('(Array.isArray')) return { [Compiled]: `startLoop(${code}, ${max}, engine)` }
  const name = temporary(buildState)
  return { [Compiled]: `(((${name} = ${code}).length > ${max} || (engine.budget -= ${name}.length) < 0) ? startLoop(${name}, ${max}, engine) : ${name})` }
}

/**
 * The declarations for code that goes into a callback. Variables of its own are much faster than ones that it captures
 * from the function around it.
 */
function declarations (body) {
  const temporaries = [...new Set(body.match(/\b_t\d+\b/g) || [])]
  return `${body.includes('prev') ? 'let prev; ' : ''}${temporaries.length ? `let ${temporaries.join(', ')}; ` : ''}`
}

/**
 * `eachKey` builds no more keys than this. A rule can hand the object around and test it over and over, and each test
 * lists all of its keys again.
 */
function assertKeyCount (object) {
  // eslint-disable-next-line no-throw-literal
  if (object && Object.keys(object).length > 1000) throw { type: 'Exceeded Allowed Length' }
}

/** The number of keys, charging for a large object: counting them takes as long as there are keys. */
function countKeys (object, engine) {
  const count = Object.keys(object).length
  if (count > 64) engine.charge(count)
  return count
}

/** Whether comparing strings needs to go through a check, for the budget or for `maxStringLength`. */
function comparisonsAreLimited ({ options }) {
  return options.maxIterations !== Infinity || options.maxStringLength !== Infinity
}

function createComparator (name, func) {
  const opStr = { [Compiled]: name }
  const strict = name.length === 3
  return {
    returnsBoolean: true,
    method: (args, context, above, engine) => {
      if (!Array.isArray(args) || args.length <= 1) throw INVALID_ARGUMENTS
      if (args.length === 2) {
        const a = runOptimizedOrFallback(args[0], engine, context, above)
        const b = runOptimizedOrFallback(args[1], engine, context, above)
        if (strict || ((typeof a === 'string' || a === null) && (typeof b === 'string' || b === null))) {
          chargeText(a, b, engine)
          return func(a, b)
        }
        if (Number.isNaN(+precoerceNumber(a))) throw NaN
        if (Number.isNaN(+precoerceNumber(b)) && a !== null) throw NaN
        return func(+a, +b)
      }
      let prev = runOptimizedOrFallback(args[0], engine, context, above)
      for (let i = 1; i < args.length; i++) {
        const current = runOptimizedOrFallback(args[i], engine, context, above)
        if (strict || ((typeof current === 'string' || current === null) && (typeof prev === 'string' || prev === null))) {
          chargeText(prev, current, engine)
          if (!func(prev, current)) return false
        }
        if (Number.isNaN(+precoerceNumber(current)) && prev !== null) throw NaN
        if (i === 1 && Number.isNaN(+precoerceNumber(prev))) throw NaN
        if (!func(+prev, +current)) return false
        prev = current
      }
      return true
    },
    asyncMethod: async (args, context, above, engine) => {
      if (!Array.isArray(args) || args.length <= 1) throw INVALID_ARGUMENTS
      if (args.length === 2) {
        const a = await runOptimizedOrFallback(args[0], engine, context, above)
        const b = await runOptimizedOrFallback(args[1], engine, context, above)
        if (strict || ((typeof a === 'string' || a === null) && (typeof b === 'string' || b === null))) {
          chargeText(a, b, engine)
          return func(a, b)
        }
        if (Number.isNaN(+precoerceNumber(a))) throw NaN
        if (Number.isNaN(+precoerceNumber(b)) && a !== null) throw NaN
        return func(+a, +b)
      }
      let prev = await runOptimizedOrFallback(args[0], engine, context, above)
      for (let i = 1; i < args.length; i++) {
        const current = await runOptimizedOrFallback(args[i], engine, context, above)
        if (strict || ((typeof current === 'string' || current === null) && (typeof prev === 'string' || prev === null))) {
          chargeText(prev, current, engine)
          if (!func(prev, current)) return false
        }
        if (Number.isNaN(+precoerceNumber(current)) && prev !== null) throw NaN
        if (i === 1 && Number.isNaN(+precoerceNumber(prev))) throw NaN
        if (!func(+prev, +current)) return false
        prev = current
      }
      return true
    },
    compile: (data, buildState) => {
      if (!Array.isArray(data)) return false
      if (data.length < 2) return false
      // The strict operators compare the values as they are; there is nothing to check.
      if (strict) {
        // With a budget, long strings are charged for, which takes a call. (`===` or `!==`.)
        if (comparisonsAreLimited(buildState.engine)) {
          const call = { [Compiled]: name === '===' ? 'strictEqual' : 'strictNotEqual' }
          let res = buildState.compile`${call}((prev = ${data[0]}), (prev = ${data[1]}), engine)`
          for (let i = 2; i < data.length; i++) res = buildState.compile`(${res} && ${call}(prev, (prev = ${data[i]}), engine))`
          return res
        }
        // Each operand is parenthesized: some compile to a bare ternary, which `===` would otherwise bind to only partly.
        if (data.length === 2) return buildState.compile`((${data[0]}) ${opStr} (${data[1]}))`
        let res = buildState.compile`((prev = ${data[0]}) ${opStr} (prev = ${data[1]}))`
        for (let i = 2; i < data.length; i++) res = buildState.compile`(${res} && prev ${opStr} (prev = ${data[i]}))`
        return res
      }
      // The left operand is passed first, so that it is read before the right operand's code can reassign `prev`.
      if (data.length === 2) return buildState.compile`((prev = ${data[0]}) ${opStr} checkOperands(prev, ${data[1]}, engine))`
      // A chain such as `a < b < c`. Every operand gets a temporary of its own, so that no operand's code can overwrite another's.
      const operator = chainOperators.indexOf(name)
      const names = data.map(() => ({ [Compiled]: temporary(buildState) }))
      let res = buildState.compile`(${names[0]} = ${data[0]}, ${names[1]} = ${data[1]}, chainLink(${{ [Compiled]: String(operator) }}, ${names[0]}, ${names[1]}, true, engine)`
      for (let i = 2; i < data.length; i++) res = buildState.compile`${res} && (${names[i]} = ${data[i]}, chainLink(${{ [Compiled]: String(operator) }}, ${names[i - 1]}, ${names[i]}, false, engine))`
      return buildState.compile`${res})`
    },
    [OriginalImpl]: true,
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    deterministic: (data, buildState) => isDeterministic(data, buildState.engine, buildState),
    lazy: true
  }
}

/**
 * `map` returns a `T[]`, and `T` may itself be a list or a record, so its result is allowed one level more than
 * `maxDepth`: the limit applies to each `T`. The other iterators need no check: `filter` only hands back items that it
 * was given, so it cannot make anything deeper.
 */
function assertResultDepth (name, result, engine) {
  return name === 'map' ? assertResult(result, engine.options.maxDepth + 1, engine) : result
}

/** Code for a result of `map` or `pipe`, checked if there is any limit to check it against. */
function checkedCode (code, buildState) {
  const { maxDepth, maxIterations } = buildState.engine.options
  if (maxDepth === Infinity && maxIterations === Infinity) return code
  return buildState.compile`assertResult(${code}, ${{ [Compiled]: String(Number(maxDepth) + 1) }}, engine)`
}

/**
 * Adds the check of a `map` result to the code that it compiles to.
 */
function checkedResult (name, compileLoop) {
  if (name !== 'map') return compileLoop
  return (data, buildState) => {
    const code = compileLoop(data, buildState)
    return code && checkedCode(code, buildState)
  }
}

function createArrayIterativeMethod (name, useTruthy = false) {
  const method = {
    deterministic: (data, buildState) => {
      return (
        isDeterministic(data[0], buildState.engine, buildState) &&
        isDeterministic(data[1], buildState.engine, {
          ...buildState,
          insideIterator: true
        })
      )
    },
    [OriginalImpl]: true,
    [Sync]: (data, buildState) => isSyncDeep(data, buildState.engine, buildState),
    method: (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS
      let [selector, mapper] = input

      selector = runOptimizedOrFallback(selector, engine, context, above) || []
      if (!Array.isArray(selector)) selector = []
      const result = startLoop(selector, engine.options.maxArrayLength, engine)[name]((i, index) => {
        if (!mapper || typeof mapper !== 'object') return useTruthy ? engine.truthy(mapper) : mapper
        const result = runOptimizedOrFallback(mapper, engine, i, [{ iterator: selector, index }, context, above])
        return useTruthy ? engine.truthy(result) : result
      })
      return assertResultDepth(name, result, engine)
    },
    asyncMethod: async (input, context, above, engine) => {
      if (!Array.isArray(input)) throw INVALID_ARGUMENTS
      let [selector, mapper] = input
      selector = (await engine.run(selector, context, { above })) || []
      if (!Array.isArray(selector)) selector = []
      const result = await asyncIterators[name](startLoop(selector, engine.options.maxArrayLength, engine), async (i, index) => {
        if (!mapper || typeof mapper !== 'object') return useTruthy ? engine.truthy(mapper) : mapper
        const result = await engine.run(mapper, i, {
          above: [{ iterator: selector, index }, context, above]
        })
        return useTruthy ? engine.truthy(result) : result
      })
      return assertResultDepth(name, result, engine)
    },
    compile: checkedResult(name, (data, buildState) => {
      if (!Array.isArray(data)) throw INVALID_ARGUMENTS
      const { async } = buildState
      const [selector, mapper] = data

      const mapState = {
        ...buildState,
        avoidInlineAsync: true,
        iteratorCompile: true,
        extraArguments: 'index, above'
      }

      const body = buildString(mapper, mapState)
      // The names of the temporaries have to stay unique across the whole function, now that the mapper's code is part of it.
      buildState.temporaries = mapState.temporaries

      // When the mapper is plain synchronous code that has no use for the scopes above it, its code goes right into the callback.
      // That saves a call (through `methods`) for every item, and lets the engine see the whole loop at once.
      if (!mapState.asyncDetected && !body.includes(', above')) {
        const test = useTruthy ? truthyFor(mapper, buildState) : { [Compiled]: '' }
        const declare = { [Compiled]: declarations(body) }
        // `map` is faster as a loop (for the small arrays that are typical, about twice as fast as the built-in), but the others are not.
        // Like the built-in, the loop leaves out the holes of an array that has them, and keeps them in the result.
        if (name === 'map') return buildState.compile`((_list) => { const _out = new Array(_list.length); for (let index = 0; index < _list.length; index++) { if (!(index in _list)) continue; const context = _list[index]; ${declare}_out[index] = ${{ [Compiled]: body }} } return _out })(${loopOver(buildState.compile`(Array.isArray(prev = ${selector}) ? prev : [])`, buildState)})`
        return buildState.compile`${loopOver(buildState.compile`(Array.isArray(prev = ${selector}) ? prev : [])`, buildState)}[${name}]((context, index) => { ${declare}return ${test}(${{ [Compiled]: body }}) })`
      }

      const method = processBuiltString(mapper, body, mapState)
      const aboveArray = method.aboveDetected ? buildState.compile`[{ iterator: z, index: x }, context, above]` : buildState.compile`null`
      const useTruthyMethod = useTruthy ? buildState.compile`engine.truthy` : buildState.compile``

      if (async) {
        if (!isSync(method)) {
          buildState.asyncDetected = true
          return buildState.compile`await asyncIterators[${name}](${loopOver(buildState.compile`(Array.isArray(prev = ${selector}) ? prev : [])`, buildState)}, async (i, x, z) => ${useTruthyMethod}(${method}(i, x, ${aboveArray})))`
        }
      }

      return buildState.compile`${loopOver(buildState.compile`(Array.isArray(prev = ${selector}) ? prev : [])`, buildState)}[${name}]((i, x, z) => ${useTruthyMethod}(${method}(i, x, ${aboveArray})))`
    }),
    lazy: true
  }

  return method
}

defaultMethods.every = defaultMethods.all
defaultMethods['?:'] = defaultMethods.if
// declare all of the functions here synchronous
Object.keys(defaultMethods).forEach((item) => {
  if (typeof defaultMethods[item] === 'function') {
    defaultMethods[item][Sync] = true
  }
  defaultMethods[item].deterministic =
    typeof defaultMethods[item].deterministic === 'undefined'
      ? true
      : defaultMethods[item].deterministic
})

// @ts-ignore Allow custom attribute
defaultMethods.if.compile = function (data, buildState) {
  if (!Array.isArray(data)) return false
  if (data.length === 0) return buildState.compile`null`
  if (data.length === 1) return buildState.compile`(${data[0]})`

  data = [...data]
  if (data.length % 2 !== 1) data.push(null)
  const onFalse = data.pop()

  let res = buildState.compile``
  while (data.length) {
    const condition = data.shift()
    const onTrue = data.shift()
    res = buildState.compile`${res} ${truthyFor(condition, buildState)}(${condition}) ? ${onTrue} : `
  }

  return buildState.compile`(${res} ${onFalse})`
}

/**
 * Transforms the operands of the arithmetic operation to numbers.
 */
function numberCoercion (i, buildState) {
  if (Array.isArray(i)) return precoerceNumber(NaN)

  if (typeof i === 'number' || typeof i === 'boolean') return '+' + buildString(i, buildState)
  if (typeof i === 'string') return '+' + precoerceNumber(+i)

  // check if it's already a number once built
  const f = buildString(i, buildState)

  // regex match
  if (/^-?\d+(\.\d*)?$/.test(f)) return '+' + f

  // if it starts with " it's a string
  if (f.startsWith('"')) return '+' + precoerceNumber(+JSON.parse(f))
  if (f === 'true') return '1'
  if (f === 'false') return '0'
  if (f === 'null') return '0'
  if (f.startsWith('[') || f.startsWith('{')) return precoerceNumber(NaN)

  return `(+precoerceNumber(${f}))`
}

const ARITHMETIC = ['+', '-', '*', '/', '%']
const LITERAL_TYPES = ['number', 'string', 'boolean']
const NOT_PLAIN = 0
// Constants are left to the usual path, which works them out while building.
const CONSTANT = 1
const HAS_READ = 2

/** Whether the operand is a `var` or `val` of a path that is written into the rule. */
function isRead (operand, engine) {
  if (!operand || typeof operand !== 'object') return false
  const keys = Object.keys(operand)
  const name = keys[0]
  if (keys.length !== 1 || (name !== 'var' && name !== 'val') || !engine.methods[name][OriginalImpl]) return false
  const path = operand[name]
  return LITERAL_TYPES.includes(typeof path) || (name === 'val' && Array.isArray(path) && path.every(i => LITERAL_TYPES.includes(typeof i)))
}

/**
 * Sorts out whether this is arithmetic on nothing but reads, literals, and more of the same. The only thing that such an
 * expression can throw is NaN, so it only needs to be checked once, at the end.
 *
 * The answers are kept for the build, as it asks about every level of a rule: looking through everything below each
 * level again would make the time grow with the cube of the depth.
 * @returns {number} NOT_PLAIN, CONSTANT, or HAS_READ.
 */
function classify (operand, buildState) {
  if (operand === null || LITERAL_TYPES.includes(typeof operand)) return CONSTANT
  if (typeof operand !== 'object' || Array.isArray(operand)) return NOT_PLAIN
  if (!buildState.arithmetic) buildState.arithmetic = new WeakMap()
  let kind = buildState.arithmetic.get(operand)
  if (kind !== undefined) return kind

  const { engine } = buildState
  const keys = Object.keys(operand)
  const name = keys[0]
  kind = NOT_PLAIN
  if (isRead(operand, engine)) kind = HAS_READ
  // An operator that has been replaced has to be called.
  else if (keys.length === 1 && ARITHMETIC.includes(name) && engine.methods[name] === defaultMethods[name]) {
    const data = operand[name]
    if (Array.isArray(data) && data.length > 1) {
      kind = CONSTANT
      for (let i = 0; i < data.length && kind !== NOT_PLAIN; i++) {
        const inner = classify(data[i], buildState)
        if (inner !== CONSTANT) kind = inner
      }
    }
  }

  buildState.arithmetic.set(operand, kind)
  return kind
}

/** The code for plain arithmetic, without the check of the result. */
function plainArithmetic (name, data, buildState) {
  return data.map((operand, x) => {
    let code
    const read = isRead(operand, buildState.engine)
    if (!read && classify(operand, buildState) === HAS_READ) {
      const inner = Object.keys(operand)[0]
      code = `(${plainArithmetic(inner, operand[inner], buildState)})`
    } else if (read) {
      // Numbers, which are the usual case, are used as they are.
      const value = temporary(buildState)
      code = `(typeof (${value} = ${buildString(operand, buildState)}) === 'number' ? ${value} : toNumber(${value}))`
    } else code = numberCoercion(operand, buildState)
    // As in the usual path, a zero that is written as a divisor is refused while building.
    if (name === '/' && x && code === '+0') precoerceNumber(NaN)
    // Dividing by zero gives Infinity rather than NaN, so divisors are still checked here.
    return name === '/' && x ? `precoerceNumber(${code} || NaN)` : code
  }).join(` ${name} `)
}

/** Compiles arithmetic that needs only one check, if it is that kind. */
function compilePlain (name, data, buildState) {
  if (classify({ [name]: data }, buildState) !== HAS_READ) return false
  return `precoerceNumber(${plainArithmetic(name, data, buildState)})`
}

// @ts-ignore Allow custom attribute
defaultMethods['+'].compile = function (data, buildState) {
  if (Array.isArray(data)) {
    const plain = compilePlain('+', data, buildState)
    if (plain) return plain
    if (data.length === 0) return '(+0)'
    return `precoerceNumber(${data.map(i => numberCoercion(i, buildState)).join(' + ')})`
  }
  if (typeof data === 'string' || typeof data === 'number' || typeof data === 'boolean') return `precoerceNumber(+${buildString(data, buildState)})`
  if (buildState.engine.options.maxIterations !== Infinity) return buildState.compile`(Array.isArray(prev = ${data}) ? addAll(prev, engine) : precoerceNumber(+precoerceNumber(prev)))`
  return buildState.compile`(Array.isArray(prev = ${data}) ? prev.reduce((a,b) => (+a)+(+precoerceNumber(b)), 0) : precoerceNumber(+precoerceNumber(prev)))`
}

/** Code for a list that an operator is about to work through, charged for if there is a limit. */
function charged (code, buildState) {
  return buildState.engine.options.maxIterations === Infinity ? code : `chargeList(${code}, engine)`
}

// Like `substr` below, these are given `engine` without `above`.
for (const name of ['max', 'min', 'keys']) {
  // @ts-ignore Allow custom attribute
  defaultMethods[name].compile = function (data, buildState) {
    return buildState.compile`engine.methods[${name}](coerceArray(${data}), null, null, engine)`
  }
}

// Passes `engine` without `above`, which would stop the code around it from being inlined.
// @ts-ignore Allow custom attribute
defaultMethods.substr.compile = function (data, buildState) {
  return buildState.compile`engine.methods.substr(coerceArray(${data}), null, null, engine)`
}

// @ts-ignore Allow custom attribute
defaultMethods['%'].compile = function (data, buildState) {
  if (Array.isArray(data)) {
    const plain = compilePlain('%', data, buildState)
    if (plain) return plain
    if (data.length < 2) throw INVALID_ARGUMENTS
    return `precoerceNumber(${data.map(i => numberCoercion(i, buildState)).join(' % ')})`
  }
  return `${charged(`assertSize(${buildString(data, buildState)}, 2)`, buildState)}.reduce((a,b) => (+precoerceNumber(a))%(+precoerceNumber(b)))`
}

// @ts-ignore Allow custom attribute
defaultMethods.in.compile = function (data, buildState) {
  if (!Array.isArray(data)) return false
  const list = data[1]
  // A short list of literals becomes a chain of comparisons: nothing is allocated, and nothing has to be searched.
  // (`includes` and `===` only differ for NaN, which a literal list from JSON cannot contain.)
  if (Array.isArray(list) && list.length <= 16 && list.every(i => i === null || typeof i === 'string' || typeof i === 'boolean' || (typeof i === 'number' && !Number.isNaN(i)))) {
    if (!list.length) return buildState.compile`(${data[0]}, false)`
    return buildState.compile`((prev = ${data[0]}) === ${list[0]}${{ [Compiled]: list.slice(1).map(i => ` || prev === ${JSON.stringify(i)}`).join('') }})`
  }
  // A long list of literals becomes a Set, built once at compile time. Set#has hashes a string the first time it sees
  // it, and on Node 26 that costs as much as scanning about 256 short strings, so shorter lists compile as before.
  // Set#has and Array#includes both compare by SameValueZero, so the answer is the same.
  if (Array.isArray(list) && list.length > 256 && list.every(i => i === null || ['string', 'number', 'boolean'].includes(typeof i))) {
    buildState.values.push(new Set(list))
    return buildState.compile`${{ [Compiled]: `values[${buildState.values.length - 1}].has` }}(${data[0]})`
  }
  // A list or text that is written into the rule costs nothing: its size is the rule's.
  if (comparisonsAreLimited(buildState.engine) && data[1] && typeof data[1] === 'object') return buildState.compile`containsWithin(${data[1]}, ${data[0]}, engine)`
  return buildState.compile`contains(${data[1]}, ${data[0]})`
}

// @ts-ignore Allow custom attribute
defaultMethods['-'].compile = function (data, buildState) {
  if (Array.isArray(data)) {
    const plain = compilePlain('-', data, buildState)
    if (plain) return plain
    if (data.length === 0) throw INVALID_ARGUMENTS
    return `${data.length === 1 ? '-' : ''}precoerceNumber(${data.map(i => numberCoercion(i, buildState)).join(' - ')})`
  }
  if (typeof data === 'string' || typeof data === 'number') return `(-${buildString(data, buildState)})`
  return buildState.compile`(Array.isArray(prev = ${data}) ? prev.length === 1 ? -precoerceNumber(prev[0]) : ${{ [Compiled]: charged('assertSize(prev, 1)', buildState) }}.reduce((a,b) => (+precoerceNumber(a))-(+precoerceNumber(b))) : -precoerceNumber(+precoerceNumber(prev)))`
}
// @ts-ignore Allow custom attribute
defaultMethods['/'].compile = function (data, buildState) {
  if (Array.isArray(data)) {
    const plain = compilePlain('/', data, buildState)
    if (plain) return plain
    if (data.length === 0) throw INVALID_ARGUMENTS
    if (data.length === 1) data = [1, data[0]]
    return `precoerceNumber(${data.map((i, x) => {
      let res = numberCoercion(i, buildState)
      if (x && res === '+0') precoerceNumber(NaN)
      if (x) res = `precoerceNumber(${res} || NaN)`
      return res
    }).join(' / ')})`
  }
  return `assertSize(prev = ${buildString(data, buildState)}, 1) && prev.length === 1 ? 1 / precoerceNumber(prev[0] || NaN) : ${charged('prev', buildState)}.reduce((a,b) => (+precoerceNumber(a))/(+precoerceNumber(b || NaN)))`
}
// @ts-ignore Allow custom attribute
defaultMethods['*'].compile = function (data, buildState) {
  if (Array.isArray(data)) {
    const plain = compilePlain('*', data, buildState)
    if (plain) return plain
    if (data.length === 0) return '1'
    return `precoerceNumber(${data.map(i => numberCoercion(i, buildState)).join(' * ')})`
  }
  return `${charged(`(${buildString(data, buildState)})`, buildState)}.reduce((a,b) => (+precoerceNumber(a))*(+precoerceNumber(b)), 1)`
}

// @ts-ignore Allow custom attribute
defaultMethods['!'].compile = function (
  data,
  buildState
) {
  if (Array.isArray(data)) return buildState.compile`(!${truthyFor(data[0], buildState)}(${data[0]}))`
  return buildState.compile`(!${truthyFor(data, buildState)}(${data}))`
}

defaultMethods.not = defaultMethods['!']

// @ts-ignore Allow custom attribute
defaultMethods['!!'].compile = function (data, buildState) {
  if (Array.isArray(data)) return buildState.compile`(!!${truthyFor(data[0], buildState)}(${data[0]}))`
  return buildState.compile`(!!${truthyFor(data, buildState)}(${data}))`
}
defaultMethods.none.deterministic = defaultMethods.some.deterministic

// These always return a boolean, which lets compiled code skip `engine.truthy` for them (see truthyFor).
for (const name of ['in', '!', '!!', 'some', 'all', 'none']) defaultMethods[name].returnsBoolean = true

// @ts-ignore
defaultMethods.throw.deterministic = (data, buildState) => {
  return buildState.insideTry && isDeterministic(data, buildState.engine, buildState)
}

// @ts-ignore Allowing a optimizeUnary attribute that can be used for performance optimizations
defaultMethods['+'].optimizeUnary = defaultMethods['-'].optimizeUnary = defaultMethods['!'].optimizeUnary = defaultMethods['!!'].optimizeUnary = defaultMethods.cat.optimizeUnary = defaultMethods.throw.optimizeUnary = true

export default {
  ...defaultMethods,
  ...legacyMethods
}
