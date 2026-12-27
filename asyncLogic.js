// @ts-check
'use strict'

import defaultMethods from './defaultMethods.js'
import LogicEngine from './logic.js'
import { isSync, OriginalImpl } from './constants.js'
import declareSync from './utilities/declareSync.js'
import { buildAsync, isDeepSync } from './compiler.js'
import omitUndefined from './utilities/omitUndefined.js'
import { optimize } from './async_optimizer.js'
import { coerceArray } from './utilities/coerceArray.js'
import { createMethodTable } from './utilities/methodTable.js'
import { charge, DEFAULT_MAX_ITERATIONS } from './utilities/limits.js'
import { assertRuleDepth } from './utilities/ruleDepth.js'

/**
 * An engine capable of running asynchronous JSON Logic.
 */
class AsyncLogicEngine {
  /**
   * Creates a new instance of the Logic Engine.
   *
   * "compatible" applies a few patches to make it compatible with the preferences of mainline JSON Logic.
   * The main changes are:
   * - In mainline: "all" will return false if the array is empty; by default, we return true.
   * - In mainline: empty arrays are falsey; in our implementation, they are truthy.
   *
   * @param {Object} methods An object that stores key-value pairs between the names of the commands & the functions they execute.
   * @param {{ disableInline?: Boolean, disableInterpretedOptimization?: boolean, permissive?: boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number }} options
   */
  constructor (
    methods = defaultMethods,
    options = { disableInline: false, disableInterpretedOptimization: false, permissive: false, maxDepth: 0, maxArrayLength: 1 << 15, maxStringLength: 1 << 22, maxIterations: DEFAULT_MAX_ITERATIONS, maxRuleDepth: 500 }
  ) {
    // Otherwise inherited names such as `constructor` or `__proto__` would look like operators.
    this.methods = createMethodTable(methods)
    /** @type {{disableInline?: Boolean, disableInterpretedOptimization?: Boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number}} */
    this.options = { disableInline: options.disableInline, disableInterpretedOptimization: options.disableInterpretedOptimization, maxDepth: options.maxDepth || 0, maxArrayLength: options.maxArrayLength || (1 << 15), maxStringLength: options.maxStringLength || (1 << 22), maxIterations: typeof options.maxIterations === 'number' ? options.maxIterations : DEFAULT_MAX_ITERATIONS, maxRuleDepth: options.maxRuleDepth || 500 }
    this.disableInline = options.disableInline
    this.disableInterpretedOptimization = options.disableInterpretedOptimization
    // With a limit, nothing can be charged outside of an evaluation, so the budget is empty until one starts.
    this.budget = this.options.maxIterations === Infinity ? Infinity : 0
    this.evaluating = false
    this.async = true
    this.fallback = new LogicEngine(methods, options)

    this.optimizedMap = new WeakMap()
    this.missesSinceSeen = 0

    if (!this.isData) {
      if (!options.permissive) this.isData = () => false
      else this.isData = (data, key) => !this.methods[key]
    }

    this.fallback.isData = this.isData

    // The synchronous engine runs parts of this engine's rules, so it has to draw on the same budget.
    // @ts-ignore
    this.fallback.parent = this
    this.fallback.charge = chargeParent

    if (this.options.maxIterations !== Infinity) {
      // Which rules can be evaluated without waiting on anything.
      this.syncRules = new WeakMap()
    }
  }

  /**
   * Takes from the budget of the running evaluation, and throws once `maxIterations` is used up.
   * Call it on the `engine` that the operator was given, which belongs to that evaluation.
   * @param {number} cost
   */
  charge (cost) {
    charge(this, cost)
  }

  /**
   * Evaluates something synchronous with a budget of its own. Nothing else can run in the meantime.
   * @template T
   * @param {() => T} evaluate
   * @returns {T}
   */
  withBudget (evaluate) {
    this.evaluating = true
    this.budget = this.options.maxIterations
    try {
      return evaluate()
    } finally {
      this.evaluating = false
      this.budget = 0
    }
  }

  /**
   * A view of this engine for one asynchronous evaluation. Evaluations can interleave, so each needs its own budget.
   * It interprets the rule, because plans and compiled functions hold on to the engine that they were made for.
   * @returns {AsyncLogicEngine}
   */
  createRuntime () {
    const runtime = Object.create(this)
    const fallback = Object.create(this.fallback)
    runtime.budget = this.options.maxIterations
    runtime.evaluating = fallback.evaluating = true
    runtime.disableInterpretedOptimization = fallback.disableInterpretedOptimization = true
    runtime.optimizedMap = fallback.optimizedMap = NO_PLANS
    runtime.fallback = fallback
    fallback.parent = runtime
    return runtime
  }

  isSyncRule (logic) {
    if (!logic || typeof logic !== 'object') return true
    let sync = this.syncRules.get(logic)
    if (sync === undefined) {
      sync = isDeepSync(logic, this)
      if (!this.disableInterpretedOptimization) this.syncRules.set(logic, sync)
    }
    return sync
  }

  /**
   * Determines the truthiness of a value.
   * You can override this method to change the way truthiness is determined.
   * @param {*} value
   * @returns
   */
  truthy (value) {
    if (!value) return value
    // The following check could be erased, as it'd be caught by the iterator check,
    // but it's here for performance reasons.
    if (Array.isArray(value)) return value.length > 0
    if (typeof value === 'object') {
      if (value[Symbol.iterator]) {
        if ('length' in value && value.length === 0) return false
        if ('size' in value && value.size === 0) return false
      }
      if (value.constructor.name === 'Object') {
        // Listing the keys takes as long as there are keys, and a rule can test the same object over and over. A rule that
        // is prepared ahead of time cannot hold a large one; with optimization off there is no such check, so it is charged.
        const count = Object.keys(value).length
        // @ts-ignore The engine inside an asynchronous one has a `parent`.
        if (count > 64 && this.disableInterpretedOptimization && (this.evaluating || (this.parent && this.parent.evaluating))) this.charge(count)
        return count > 0
      }
    }
    return value
  }

  /**
   * An internal method used to parse through the JSON Logic at a lower level.
   * @param {*} logic The logic being executed.
   * @param {*} context The context of the logic being run (input to the function.)
   * @param {*} above The context above (can be used for handlebars-style data traversal.)
   * @returns {Promise<*>}
   */
  async _parse (logic, context, above, func, length) {
    const data = logic[func]

    if (this.isData(logic, func)) return logic

    // eslint-disable-next-line no-throw-literal
    if (!this.methods[func] || length > 1) throw { type: 'Unknown Operator', key: func }

    // A small but useful micro-optimization for some of the most common functions.
    // Later on, I could define something to shut this off if var / val are redefined.
    if ((func === 'var' || func === 'val') && this.methods[func][OriginalImpl]) {
      const input = (!data || typeof data !== 'object') ? data : this.fallback.run(data, context, { above })
      return this.methods[func].method(input, context, above, this)
    }

    if (typeof this.methods[func] === 'function') {
      const input = (!data || typeof data !== 'object') ? [data] : await this.run(data, context, { above })
      const result = await this.methods[func](coerceArray(input), context, above, this)
      return Array.isArray(result) ? Promise.all(result) : result
    }

    if (typeof this.methods[func] === 'object') {
      const { asyncMethod, method, lazy } = this.methods[func]
      const parsedData = !lazy ? ((!data || typeof data !== 'object') ? [data] : coerceArray(await this.run(data, context, { above }))) : data
      const result = await (asyncMethod || method)(parsedData, context, above, this)
      return Array.isArray(result) ? Promise.all(result) : result
    }

    throw new Error(`Method '${func}' is not set up properly.`)
  }

  /**
   *
   * @param {String} name The name of the method being added.
   * @param {((args: any, context: any, above: any[], engine: AsyncLogicEngine) => any) | { lazy?: Boolean, traverse?: Boolean, method?: (args: any, context: any, above: any[], engine: AsyncLogicEngine) => any, asyncMethod?: (args: any, context: any, above: any[], engine: AsyncLogicEngine) => Promise<any>, deterministic?: Function | Boolean }} method
   * @param {{ deterministic?: Boolean, async?: Boolean, sync?: Boolean, optimizeUnary?: boolean }} annotations This is used by the compiler to help determine if it can optimize the function being generated.
   */
  addMethod (
    name,
    method,
    { deterministic, async, sync, optimizeUnary } = {}
  ) {
    if (typeof async === 'undefined' && typeof sync === 'undefined') sync = false
    if (typeof sync !== 'undefined') async = !sync
    if (typeof async !== 'undefined') sync = !async

    if (typeof method === 'function') {
      if (async) method = { asyncMethod: method, lazy: false }
      else method = { method, lazy: false }
    } else method = { ...method, lazy: typeof method.traverse !== 'undefined' ? !method.traverse : method.lazy }

    Object.assign(method, omitUndefined({ deterministic, optimizeUnary }))
    // @ts-ignore
    this.fallback.addMethod(name, method, { deterministic })
    this.methods[name] = declareSync(method, sync)
  }

  /**
   * Adds a batch of functions to the engine
   * @param {String} name
   * @param {Object} obj
   * @param {{ deterministic?: Boolean, async?: Boolean, sync?: Boolean }} annotations Not recommended unless you're sure every function from the module will match these annotations.
   */
  addModule (name, obj, annotations = {}) {
    Object.getOwnPropertyNames(obj).forEach((key) => {
      if (typeof obj[key] === 'function' || typeof obj[key] === 'object') this.addMethod(`${name}${name ? '.' : ''}${key}`, obj[key], annotations)
    })
  }

  /**
   * Runs the logic against the data.
   *
   * NOTE: With interpreted optimizations enabled, it will cache the execution plan for the logic for
   * future invocations; if you plan to modify the logic, you should disable this feature, by passing
   * `disableInterpretedOptimization: true` in the constructor.
   *
   * If it detects that a bunch of dynamic objects are being passed in, and it doesn't see the same object,
   * it will disable the interpreted optimization.
   *
   * @param {*} logic The logic to be executed
   * @param {*} data The data being passed in to the logic to be executed against.
   * @param {{ above?: any }} options Options for the invocation
   * @returns {Promise}
   */
  async run (logic, data = {}, options = {}) {
    const { above = [] } = options

    // Rules that operators pass on to be run are part of one that has been checked already.
    if (!this.evaluating && !options.above && (this.disableInterpretedOptimization || !this.optimizedMap.has(logic))) assertRuleDepth(logic, this.options.maxRuleDepth)

    if (this.options.maxIterations !== Infinity && !this.evaluating) return this.runWithLimit(logic, data, options)

    // OPTIMIZER BLOCK //
    if (!this.disableInterpretedOptimization && typeof logic === 'object' && logic) {
      if (this.missesSinceSeen > 500) {
        this.disableInterpretedOptimization = true
        this.missesSinceSeen = 0
      }
      if (!this.optimizedMap.has(logic)) {
        this.optimizedMap.set(logic, optimize(logic, this, above))
        this.missesSinceSeen++
        const grab = this.optimizedMap.get(logic)
        return typeof grab === 'function' ? grab(data, above) : grab
      } else {
        this.missesSinceSeen = 0
        const grab = this.optimizedMap.get(logic)
        return typeof grab === 'function' ? grab(data, above) : grab
      }
    }
    // END OPTIMIZER BLOCK //

    if (Array.isArray(logic)) {
      const res = new Array(logic.length)
      // Note: In the past, it used .map and Promise.all; this can be changed in the future
      // if we want it to run concurrently.
      for (let i = 0; i < logic.length; i++) res[i] = await this.run(logic[i], data, { above })
      return res
    }

    if (logic && typeof logic === 'object' && Object.keys(logic).length > 0) {
      const keys = Object.keys(logic)
      if (keys.length > 0) {
        const func = keys[0]
        return this._parse(logic, data, above, func, keys.length)
      }
    }

    return logic
  }

  // Kept out of `run`, so that the closure here costs nothing when there is no limit.
  runWithLimit (logic, data, options) {
    if (this.disableInterpretedOptimization || !this.isSyncRule(logic)) return this.createRuntime().run(logic, data, options)

    const { above = [] } = options
    let plan = logic
    this.withBudget(() => {
      if (logic && typeof logic === 'object') {
        // As in `run`: if the rules keep changing, caching their plans is not worth it.
        if (this.missesSinceSeen > 500) {
          this.disableInterpretedOptimization = true
          this.missesSinceSeen = 0
        }
        if (!this.optimizedMap.has(logic)) {
          this.optimizedMap.set(logic, optimize(logic, this, above))
          this.missesSinceSeen++
        } else this.missesSinceSeen = 0
        plan = this.optimizedMap.get(logic)
      }
    })
    // A constant has nothing left to charge for.
    if (typeof plan !== 'function') return plan
    return this.withBudget(() => plan(data, above))
  }

  /**
   *
   * @param {*} logic The logic to be built.
   * @param {{ top?: Boolean, above?: any }} options
   * @returns {Promise<Function>}
   */
  async build (logic, options = {}) {
    const { above = [], top = true } = options
    assertRuleDepth(logic, this.options.maxRuleDepth)
    this.fallback.truthy = this.truthy
    // @ts-ignore
    this.fallback.allowFunctions = this.allowFunctions
    const compile = () => buildAsync(logic, { engine: this, above, async: true, budget: true })
    const limited = this.options.maxIterations !== Infinity
    // Parts of the rule that are worked out while building share a budget. All of that happens before the first wait.
    let constructedFunction = await (limited && !this.evaluating ? this.withBudget(compile) : compile())

    // A rule that has to wait cannot share the budget, so it runs against a runtime of its own. Any other rule sets up its
    // own budget, and a constant has no loops left to run.
    if (limited && !constructedFunction.deterministic && constructedFunction.forRuntime && !isDeepSync(logic, this)) {
      const compiled = constructedFunction
      constructedFunction = (context) => bindRuntime(compiled, this.createRuntime())(context)
    }

    const result = declareSync((...args) => {
      if (top === true) {
        try {
          const result = typeof constructedFunction === 'function' ? constructedFunction(...args) : constructedFunction
          return Promise.resolve(result)
        } catch (err) {
          return Promise.reject(err)
        }
      }

      return typeof constructedFunction === 'function' ? constructedFunction(...args) : constructedFunction
    }, top !== true && isSync(constructedFunction))

    if (top === false && constructedFunction.deterministic) return result()
    return (typeof constructedFunction === 'function' || top === true) ? result : constructedFunction
  }
}
/**
 * A copy of a compiled function, and of the functions that it calls, referring to the runtime of one evaluation.
 */
function bindRuntime (compiled, runtime) {
  const { methodList } = compiled
  // A custom operator's `compile` may have put helpers on the list by name, so the copy has to keep those too.
  const methods = Object.assign(new Array(methodList.length), methodList)
  // Functions that were not compiled here are used as they are.
  for (let i = 0; i < methodList.length; i++) if (methodList[i].forRuntime) methods[i] = methodList[i].forRuntime(runtime, methods)
  return compiled.forRuntime(runtime, methods)
}

/** The `charge` of the synchronous engine that an asynchronous engine keeps for itself. */
function chargeParent (cost) {
  this.parent.charge(cost)
}

// Plans are never stored by a runtime, so they can all share this.
const NO_PLANS = new WeakMap()

// The compiler can skip calling this for operands that are already booleans, as long as it is the stock one.
Object.assign(AsyncLogicEngine.prototype.truthy, { isStock: true })

export default AsyncLogicEngine
