'use strict'
import { buildString, temporary, isDeterministic } from './compiler.js'
import { splitPathMemoized } from './utilities/splitPath.js'
import chainingSupported from './utilities/chainingSupported.js'
import { read, hasUnsafeKey } from './utilities/safeKey.js'
import { assertKey, assertNotList, shortText } from './utilities/downgrade.js'
import { Sync, OriginalImpl, Compiled } from './constants.js'

/** @type {Record<'get' | 'missing' | 'missing_some' | 'var', { method: (...args) => any }>} **/
const legacyMethods = {
  get: {
    [Sync]: true,
    method: ([data, key, defaultValue], context, above, engine) => {
      const notFound = defaultValue === undefined ? null : defaultValue

      const subProps = splitPathMemoized(String(assertKey(key, engine)))
      for (let i = 0; i < subProps.length; i++) {
        if (data === null || data === undefined) return notFound
        // Descending into context
        data = read(data, subProps[i])
        if (data === undefined) return notFound
      }

      if (engine.allowFunctions || typeof data !== 'function') return data
      return null
    },
    deterministic: true,
    compile: (data, buildState) => {
      let defaultValue = null
      let key = data
      let obj = null
      if (Array.isArray(data) && data.length <= 3) {
        obj = data[0]
        key = data[1]
        defaultValue = typeof data[2] === 'undefined' ? null : data[2]

        // Bail out if the key is dynamic; dynamic keys are not really optimized by this block.
        if (key && typeof key === 'object') return false

        key = key.toString()
        const pieces = splitPathMemoized(key)
        if (hasUnsafeKey(pieces)) return false
        const res = !chainingSupported()
          ? `(((a,b) => (typeof a === 'undefined' || a === null) ? b : a)(${pieces.reduce(
                (text, i) => `((a) => a === null || a === undefined ? undefined : a[${JSON.stringify(i)}])(${text})`,
                `(${buildString(obj, buildState)})`
              )}, ${buildString(defaultValue, buildState)}))`
          : `((${buildString(obj, buildState)})${pieces
              .map((i) => `?.[${buildString(i, buildState)}]`)
              .join('')} ?? ${buildString(defaultValue, buildState)})`
        if (buildState.engine.allowFunctions) return res
        return `(typeof (prev = ${res}) === 'function' ? null : prev)`
      }
      return false
    }
  },
  var: {
    [OriginalImpl]: true,
    [Sync]: true,
    method: (key, context, above, engine) => {
      let b
      if (Array.isArray(key)) {
        b = key[1]
        key = key[0]
      }
      let iter = 0
      while (typeof key === 'string' && key.startsWith('../') && iter < above.length) {
        context = above[iter++]
        key = key.substring(3)
        // A performance optimization that allows you to pass the previous above array without spreading it as the last argument
        if (iter === above.length && Array.isArray(context)) {
          iter = 0
          above = context
          context = above[iter++]
        }
      }

      const notFound = b === undefined ? null : b
      if (typeof key === 'undefined' || key === '' || key === null) {
        if (engine.allowFunctions || typeof context !== 'function') return context
        return null
      }
      const subProps = splitPathMemoized(String(assertKey(key, engine)))
      for (let i = 0; i < subProps.length; i++) {
        if (context === null || context === undefined) return notFound

        // Descending into context
        context = read(context, subProps[i])
        if (context === undefined) return notFound
      }

      if (engine.allowFunctions || typeof context !== 'function') return context
      return null
    },
    deterministic: (data, buildState) => {
      if (!buildState.insideIterator) return false
      const [key, fallback] = Array.isArray(data) ? data : [data]
      // A path that is worked out when the rule runs could lead anywhere, and a fallback may read the data.
      if (key && typeof key === 'object') return false
      return !String(key).includes('../../') && isDeterministic(fallback, buildState.engine, buildState)
    },
    optimizeUnary: true,
    compile: (data, buildState) => {
      let key = data
      let defaultValue = null
      if (
        !key ||
          typeof data === 'string' ||
          typeof data === 'number' ||
          (Array.isArray(data) && data.length <= 2)
      ) {
        if (Array.isArray(data)) {
          key = data[0]
          defaultValue = typeof data[1] === 'undefined' ? null : data[1]
        }

        if (key === '../index' && buildState.iteratorCompile) return 'index'

        // this counts the number of var accesses to determine if they're all just using this override.
        // this allows for a small optimization :)
        if (typeof key === 'undefined' || key === null || key === '') return 'context'
        if (typeof key !== 'string' && typeof key !== 'number') return false

        key = key.toString()
        if (key.includes('../')) return false

        const pieces = splitPathMemoized(key)
        if (hasUnsafeKey(pieces)) return false

        // support older versions of node
        if (!chainingSupported()) {
          const res = `((((a,b) => typeof a === 'undefined' ? b : a)(${pieces.reduce(
              (text, i) => `((a) => a === null || a === undefined ? undefined : a[${JSON.stringify(i)}])(${text})`,
              '(context)'
            )}, ${buildString(defaultValue, buildState)})))`
          if (buildState.engine.allowFunctions) return res
          return `(typeof (prev = ${res}) === 'function' ? null : prev)`
        }
        // The default is for a value that is not there; a value that is null is returned as it is.
        const path = `context${pieces.map((i) => `?.[${JSON.stringify(i)}]`).join('')}`
        const res = defaultValue === null
          ? `(${path} ?? null)`
          : `((prev = ${path}) === undefined ? ${buildString(defaultValue, buildState)} : prev)`
        if (buildState.engine.allowFunctions) return res
        return `(typeof (prev = ${res}) === 'function' ? null : prev)`
      }
      return false
    }
  },
  missing: {
    [Sync]: true,
    optimizeUnary: false,
    method: (checked, context, above, engine) => {
      if (!checked.length) return []
      // The answer can be as long as the list of keys, and a loop can ask many times over.
      if (engine && Array.isArray(checked)) engine.charge(checked.length)

      // Check every item in checked
      const missing = []

      for (let i = 0; i < checked.length; i++) {
        // check context for the key, exiting early if any is null
        const path = splitPathMemoized(String(engine ? assertKey(checked[i], engine) : checked[i]))
        let data = context
        let found = true
        for (let j = 0; j < path.length; j++) {
          if (!data) {
            found = false
            break
          }
          data = read(data, path[j])
          if (data === undefined) {
            found = false
            break
          }
        }
        if (!found) missing.push(checked[i])
      }

      return missing
    },
    compile: (data, buildState) => {
      // The method charges for the keys, so a long list of them is left to it.
      if (!Array.isArray(data) || data.length > 64) return false
      if (data.length === 0) return buildState.compile`[]`
      // Only keys that are known now; a key that is worked out when the rule runs is left to the method.
      if (!data.every(key => typeof key === 'string' || typeof key === 'number')) return false
      const paths = data.map(key => splitPathMemoized(String(key)))
      if (paths.some(path => hasUnsafeKey(path))) return false

      // This follows the method step by step: a step is only taken from something truthy, and ends the search if it finds undefined.
      const walker = temporary(buildState)
      // A key with nothing in it has no steps to take, and so is always found (as it is in the method).
      const found = (path) => !path.length ? 'true' : `(${walker} = context) && ${path.map(key => `(${walker} = ${walker}[${JSON.stringify(key)}]) !== undefined`).join(` && ${walker} && `)}`
      const label = (key) => buildString(key, buildState)
      if (data.length === 1) return { [Compiled]: `(${found(paths[0])} ? [] : [${label(data[0])}])` }

      const list = temporary(buildState)
      return { [Compiled]: `(${list} = [], ${paths.map((path, i) => `${found(path)} || ${list}.push(${label(data[i])})`).join(', ')}, ${list})` }
    },
    deterministic: (data, buildState) => {
      if (Array.isArray(data) && data.length === 0) return true
      return false
    }
  },
  missing_some: {
    [Sync]: true,
    optimizeUnary: false,
    method: ([needCount, options], context, above, engine) => {
      assertNotList(shortText(needCount))
      // Anything with a `length` would otherwise be read as a list of that many keys.
      // eslint-disable-next-line no-throw-literal
      if (!Array.isArray(options)) throw { type: 'Invalid Arguments' }
      const missing = legacyMethods.missing.method(options, context, above, engine)
      if (options.length - missing.length >= needCount) return []
      return missing
    },
    compile: ([needCount, options], buildState) => {
      // A count or a key that is worked out when the rule runs is left to the method, which checks it, and a long list of
      // keys is left to it to be charged for.
      if (!Array.isArray(options) || options.length > 64 || (needCount && typeof needCount === 'object') || options.some(key => key && typeof key === 'object')) return false
      let compilation = legacyMethods.missing.compile(options, buildState)
      if (!compilation) compilation = buildState.compile`engine.methods.missing.method(${{ [Compiled]: JSON.stringify(options) }}, context)`
      return buildState.compile`${options.length} - (prev = ${compilation}).length < ${needCount} ? prev : []`
    },
    deterministic: false
  }
}

export default { ...legacyMethods }
