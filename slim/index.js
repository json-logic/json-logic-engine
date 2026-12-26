// The interpreter only: no compiler, no optimizer, and so no `eval`.
import FullLogicEngine from '../logic.js'
import FullAsyncLogicEngine from '../asyncLogic.js'
import defaultMethods from '../defaultMethods.js'
import { splitPath, splitPathMemoized } from '../utilities/splitPath.js'
import { assertList, assertString } from '../utilities/limits.js'

/** `build` is still offered, so that code written for the full engine keeps working. It interprets. */
export class LogicEngine extends FullLogicEngine {
  /**
   * @param {Object} [methods]
   * @param {{ permissive?: boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number }} [options]
   */
  constructor (methods, options = {}) {
    super(methods, { ...options, disableInterpretedOptimization: true })
  }

  build (logic) {
    return (data) => this.run(logic, data)
  }
}

export class AsyncLogicEngine extends FullAsyncLogicEngine {
  /**
   * @param {Object} [methods]
   * @param {{ permissive?: boolean, maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, maxIterations?: number, maxRuleDepth?: number }} [options]
   */
  constructor (methods, options = {}) {
    super(methods, { ...options, disableInterpretedOptimization: true })
    this.fallback.disableInterpretedOptimization = true
  }

  async build (logic) {
    return (data) => this.run(logic, data)
  }
}

export { defaultMethods, splitPath, splitPathMemoized, assertList, assertString }
