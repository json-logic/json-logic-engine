// @ts-check
'use strict'

import defaultMethods from './defaultMethods.js'

import { build } from './compiler.js'
import declareSync from './utilities/declareSync.js'
import omitUndefined from './utilities/omitUndefined.js'
import { optimize } from './optimizer.js'
import { coerceArray } from './utilities/coerceArray.js'
import { createMethodTable } from './utilities/methodTable.js'
import { charge, DEFAULT_MAX_ITERATIONS } from './utilities/limits.js'
import { assertRuleDepth } from './utilities/ruleDepth.js'
import { OriginalImpl } from './constants.js'

// Shared, so that a call with no options allocates nothing.
const NO_OPTIONS = Object.freeze({})
const NO_ABOVE = Object.freeze([])

/**
 * An engine capable of running synchronous JSON Logic.
 */
class LogicEngine {
  /**
   * Creates a new instance of the Logic Engine.
  *
   * @param {Object} methods An object that stores key-value pairs between the names of the commands & the functions they execute.
   * @param {{ disableInline?: Boolean, disableInterpretedOptimization?: Boolean, permissive?: boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number }} options
   */
  constructor (
    methods = defaultMethods,
    options = { disableInline: false, disableInterpretedOptimization: false, permissive: false, maxDepth: 0, maxArrayLength: 1 << 15, maxStringLength: 1 << 22, maxIterations: DEFAULT_MAX_ITERATIONS, maxRuleDepth: 500 }
  ) {
    this.disableInline = options.disableInline
    this.disableInterpretedOptimization = options.disableInterpretedOptimization
    // Otherwise inherited names such as `constructor` or `__proto__` would look like operators.
    this.methods = createMethodTable(methods)

    this.optimizedMap = new WeakMap()
    this.missesSinceSeen = 0

    // What is left of `maxIterations` for the evaluation that is running, and whether one is.
    this.budget = Infinity
    // How far into a rule `run` is, which is counted when interpreting with optimization off.
    this.depth = 0
    this.evaluating = false

    /** @type {{ disableInline?: Boolean, disableInterpretedOptimization?: Boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number }} */
    this.options = { disableInline: options.disableInline, disableInterpretedOptimization: options.disableInterpretedOptimization, maxDepth: options.maxDepth || 0, maxArrayLength: options.maxArrayLength || (1 << 15), maxStringLength: options.maxStringLength || (1 << 22), maxIterations: typeof options.maxIterations === 'number' ? options.maxIterations : DEFAULT_MAX_ITERATIONS, maxRuleDepth: options.maxRuleDepth || 500 }
    if (!this.isData) {
      if (!options.permissive) this.isData = () => false
      else this.isData = (data, key) => !this.methods[key]
    }
  }

  /**
   * Takes from the budget of the running evaluation, and throws once `maxIterations` is used up.
   * Operators that loop should call this before they start, with the number of steps they are about to take.
   * @param {number} cost
   */
  charge (cost) {
    charge(this, cost)
  }

  /**
   * Runs a function as one evaluation, with one budget shared by everything that it runs.
   * @template T
   * @param {() => T} evaluate
   * @returns {T}
   */
  withBudget (evaluate) {
    if (this.evaluating) return evaluate()
    this.evaluating = true
    this.budget = this.options.maxIterations
    try {
      return evaluate()
    } finally {
      this.evaluating = false
    }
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
   * @returns {{ result: *, func: string }}
   */
  _parse (logic, context, above, func, length) {
    const data = logic[func]

    if (this.isData(logic, func)) return logic

    // eslint-disable-next-line no-throw-literal
    if (!this.methods[func] || length > 1) throw { type: 'Unknown Operator', key: func }

    // A small but useful micro-optimization for some of the most common functions.
    // Later on, I could define something to shut this off if var / val are redefined.
    if ((func === 'var' || func === 'val') && this.methods[func][OriginalImpl]) {
      const input = (!data || typeof data !== 'object') ? data : this.run(data, context, { above })
      return this.methods[func].method(input, context, above, this, null)
    }

    if (typeof this.methods[func] === 'function') {
      const input = (!data || typeof data !== 'object') ? [data] : coerceArray(this.run(data, context, { above }))
      return this.methods[func](input, context, above, this)
    }

    if (typeof this.methods[func] === 'object') {
      const { method, lazy } = this.methods[func]
      const parsedData = !lazy ? ((!data || typeof data !== 'object') ? [data] : coerceArray(this.run(data, context, { above }))) : data
      return method(parsedData, context, above, this)
    }

    throw new Error(`Method '${func}' is not set up properly.`)
  }

  /**
   *
   * @param {String} name The name of the method being added.
   * @param {((args: any, context: any, above: any[], engine: LogicEngine) => any) |{ lazy?: Boolean, traverse?: Boolean, method: (args: any, context: any, above: any[], engine: LogicEngine) => any, deterministic?: Function | Boolean }} method
   * @param {{ deterministic?: Boolean, optimizeUnary?: Boolean }} annotations This is used by the compiler to help determine if it can optimize the function being generated.
   */
  addMethod (name, method, { deterministic, optimizeUnary } = {}) {
    if (typeof method === 'function') method = { method, lazy: false }
    else method = { ...method, lazy: typeof method.traverse !== 'undefined' ? !method.traverse : method.lazy }
    Object.assign(method, omitUndefined({ deterministic, optimizeUnary }))
    this.methods[name] = declareSync(method)
  }

  /**
   * Adds a batch of functions to the engine
   * @param {String} name
   * @param {Object} obj
   * @param {{ deterministic?: Boolean, async?: Boolean, sync?: Boolean }} annotations Not recommended unless you're sure every function from the module will match these annotations.
   */
  addModule (name, obj, annotations) {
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
   * @returns {*}
   */
  run (logic, data = {}, options = NO_OPTIONS) {
    const { above = NO_ABOVE } = options

    // A rule is checked before its plan is made. With optimization off nothing is remembered about it, and the depth is
    // counted while it is evaluated instead (below). Rules that operators pass on to be run have been checked already.
    if (!this.evaluating && !options.above && (!this.disableInterpretedOptimization && !this.optimizedMap.has(logic))) assertRuleDepth(logic, this.options.maxRuleDepth)

    // OPTIMIZER BLOCK //
    if (!this.disableInterpretedOptimization && typeof logic === 'object' && logic) {
      if (this.missesSinceSeen > 500) {
        this.disableInterpretedOptimization = true
        this.missesSinceSeen = 0
      }

      if (!this.optimizedMap.has(logic)) {
        this.prepare(logic, above)
        this.missesSinceSeen++
      } else this.missesSinceSeen = 0

      const grab = this.optimizedMap.get(logic)
      // A rule that has reduced to a constant has nothing left to charge for.
      if (typeof grab !== 'function') return grab
      if (this.evaluating || this.options.maxIterations === Infinity) return grab(data, above)

      // `withBudget` written out, so that there is no closure to create.
      this.evaluating = true
      this.budget = this.options.maxIterations
      try {
        return grab(data, above)
      } finally {
        this.evaluating = false
      }
    }
    // END OPTIMIZER BLOCK //

    // Only something that can be evaluated needs a budget.
    if (!this.evaluating && this.options.maxIterations !== Infinity && logic && typeof logic === 'object') {
      this.evaluating = true
      this.budget = this.options.maxIterations
      try {
        return this.run(logic, data, options)
      } finally {
        this.evaluating = false
      }
    }

    if (!logic || typeof logic !== 'object') return logic

    if (++this.depth > this.options.maxRuleDepth) {
      // Only this level is taken back off here; the levels above do their own, as the error passes through them.
      this.depth--
      // eslint-disable-next-line no-throw-literal
      throw { type: 'Exceeded Allowed Rule Depth' }
    }
    try {
      if (Array.isArray(logic)) {
        const res = new Array(logic.length)
        for (let i = 0; i < logic.length; i++) res[i] = this.run(logic[i], data, { above })
        return res
      }

      const keys = Object.keys(logic)
      if (keys.length > 0) return this._parse(logic, data, above, keys[0], keys.length)
      return logic
    } finally {
      this.depth--
    }
  }

  // Kept out of `run`: a closure there would cost something on every call.
  prepare (logic, above) {
    // Parts of a rule that are worked out ahead of time are charged too.
    const plan = () => this.optimizedMap.set(logic, optimize(logic, this, above))
    if (this.options.maxIterations === Infinity) plan()
    else this.withBudget(plan)
  }

  /**
   *
   * @param {*} logic The logic to be built.
   * @param {{ top?: Boolean, above?: any }} options
   * @returns {Function}
   */
  build (logic, options = {}) {
    const { above = [], top = true } = options
    assertRuleDepth(logic, this.options.maxRuleDepth)
    if (this.options.maxIterations === Infinity) {
      const constructedFunction = build(logic, { engine: this, above })
      if (top === false && constructedFunction.deterministic) return constructedFunction()
      return constructedFunction
    }

    // Parts of the rule that are worked out while building share a budget as well. The function that comes back sets up
    // its own budget when it is called.
    const constructedFunction = this.withBudget(() => build(logic, { engine: this, above, budget: true }))
    if (top === false && constructedFunction.deterministic) return constructedFunction()
    return constructedFunction
  }
}
// The compiler can skip calling this for operands that are already booleans, as long as it is the stock one.
Object.assign(LogicEngine.prototype.truthy, { isStock: true })

export default LogicEngine
