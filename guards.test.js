// The limits that keep a small rule from using a huge amount of memory or time.
import assert from 'assert'
import { LogicEngine, AsyncLogicEngine, assertList, assertString } from './index.js'

const tooLong = { type: 'Exceeded Allowed Length' }
const tooMany = { type: 'Exceeded Allowed Iterations' }

const configs = []
for (const Engine of [LogicEngine, AsyncLogicEngine]) {
  for (const disableInterpretedOptimization of [false, true]) {
    for (const disableInline of [false, true]) {
      configs.push([`${Engine.name} ${JSON.stringify({ disableInterpretedOptimization, disableInline })}`, (options) => new Engine(undefined, { disableInterpretedOptimization, disableInline, ...options })])
    }
  }
}

const modes = [
  ['run', async (engine, rule, data) => engine.run(rule, data)],
  ['build', async (engine, rule, data) => (await engine.build(rule))(data)]
]

const repeat = (value, times) => Array.from({ length: times }, () => value)
const acc = { val: 'accumulator' }
const doubling = (operator) => ({ reduce: [{ val: 'steps' }, { [operator]: [...repeat(acc, 6), { val: 'current' }] }, operator === 'cat' ? '' : []] })

for (const [name, create] of configs) {
  for (const [mode, evaluate] of modes) {
    describe(`${name} ${mode}`, () => {
      const small = () => create({ maxArrayLength: 4, maxStringLength: 6 })
      const data = { list: [1, 2, 3, 4, 5], ok: [1, 2, 3, 4], word: 'abcd', steps: [1, 2, 3, 4] }

      test('exponential growth stops early', async () => {
        const steps = Array.from({ length: 30 }, (_, i) => i)
        for (const operator of ['merge', 'cat']) {
          await assert.rejects(evaluate(create(), doubling(operator), { steps }), tooLong)
        }
        // The same, written with literals, which can be evaluated while the rule is built.
        const literal = { reduce: [steps, { merge: [acc, acc, { val: 'current' }] }, []] }
        await assert.rejects(evaluate(create(), literal, {}), tooLong)
      })

      test('growth through pipe stops', async () => {
        const rule = { pipe: [[1], ...repeat({ merge: [{ val: [] }, { val: [] }] }, 30)] }
        await assert.rejects(evaluate(create(), rule, {}), tooLong)
      })

      test('cat and merge at and over the limit', async () => {
        const engine = small()
        assert.strictEqual(await evaluate(engine, { cat: [{ val: 'word' }, 'ef'] }, data), 'abcdef')
        await assert.rejects(evaluate(engine, { cat: [{ val: 'word' }, 'efg'] }, data), tooLong)
        await assert.rejects(evaluate(engine, { cat: { val: 'list' } }, { list: ['abcd', 'efg'] }), tooLong)
        assert.deepStrictEqual(await evaluate(engine, { merge: [{ val: 'ok' }] }, data), data.ok)
        await assert.rejects(evaluate(engine, { merge: [{ val: 'ok' }, 5] }, data), tooLong)
        await assert.rejects(evaluate(engine, { merge: { val: 'list' } }, data), tooLong)
      })

      test('every iterator refuses a list that is too long', async () => {
        const engine = small()
        const rules = ['map', 'filter', 'some', 'all', 'every', 'none'].map(i => ({ [i]: [{ val: 'list' }, { '>': [{ val: [] }, 0] }] }))
        rules.push({ reduce: [{ val: 'list' }, { max: [acc, { val: 'current' }] }, 0] })
        // The interpreter has a shortcut for sums and products, however the operands are read.
        for (const read of [(key) => ({ val: key }), (key) => ({ val: [key] }), (key) => ({ var: key })]) {
          rules.push({ reduce: [{ val: 'list' }, { '+': [read('accumulator'), read('current')] }, 0] })
          rules.push({ reduce: [{ val: 'list' }, { '*': [read('current'), read('accumulator')] }, 1] })
        }
        for (const rule of rules) {
          await assert.rejects(evaluate(engine, rule, data), tooLong, JSON.stringify(rule))
          await evaluate(engine, rule, { list: data.ok })
        }
      })

      test('sums and products of accumulator and current', async () => {
        const engine = create()
        for (const read of [(key) => ({ val: key }), (key) => ({ val: [key] }), (key) => ({ var: key })]) {
          const operands = [read('accumulator'), read('current')]
          assert.strictEqual(await evaluate(engine, { reduce: [{ val: 'ok' }, { '+': operands }, 5] }, data), 15)
          assert.strictEqual(await evaluate(engine, { reduce: [{ val: 'ok' }, { '*': operands }, 2] }, data), 48)
          assert.strictEqual(await evaluate(engine, { reduce: [{ val: 'ok' }, { '+': operands }] }, data), 10)
        }
      })

      test('the limits can be lifted', async () => {
        const engine = create({ maxArrayLength: Infinity, maxStringLength: Infinity })
        const list = Array.from({ length: 40000 }, () => 1)
        assert.strictEqual((await evaluate(engine, { map: [{ val: 'list' }, { val: [] }] }, { list })).length, 40000)
        assert.strictEqual((await evaluate(engine, { cat: [{ val: 's' }, 'a'] }, { s: 'a'.repeat(70000) })).length, 70001)
      })

      test('custom operators can use the same limits', async () => {
        const engine = create({ maxArrayLength: 4, maxStringLength: 6 })
        engine.addMethod('repeat', { method: ([text, times], context, above, engine) => assertString(text.repeat(times), engine.options.maxStringLength) }, { sync: true })
        engine.addMethod('twice', { method: ([list], context, above, engine) => assertList(list.concat(list), engine.options.maxArrayLength) }, { sync: true })

        assert.strictEqual(await evaluate(engine, { repeat: [{ val: 'word' }, 1] }, data), 'abcd')
        await assert.rejects(evaluate(engine, { repeat: [{ val: 'word' }, 2] }, data), tooLong)
        await assert.rejects(evaluate(engine, { twice: [{ val: 'ok' }] }, data), tooLong)
      })
    })
  }
}

describe('maxIterations', () => {
  const list = [1, 2, 3, 4]
  const data = { list, grid: [list, list, list] }
  // 3 rows, then 4 items in each of them.
  const nested = { map: [{ val: 'grid' }, { map: [{ val: [] }, { val: [] }] }] }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      describe(`${name} ${mode}`, () => {
        test('nested loops share one budget, which every evaluation starts again', async () => {
          const engine = create({ maxIterations: 15 })
          for (let i = 0; i < 3; i++) await evaluate(engine, nested, data)
          await assert.rejects(evaluate(create({ maxIterations: 14 }), nested, data), tooMany)
        })

        test('every loop is charged', async () => {
          const rules = ['map', 'filter', 'some', 'all', 'every', 'none'].map(i => ({ [i]: [{ val: 'list' }, { '>': [{ val: [] }, 0] }] }))
          for (const op of ['+', '*', 'max']) rules.push({ reduce: [{ val: 'list' }, { [op]: [{ val: 'accumulator' }, { val: 'current' }] }, 1] })
          rules.push({ map: [[1, 2, 3, 4], { val: [] }] })
          rules.push({ reduce: [[1, 2, 3, 4], { '+': [{ val: 'accumulator' }, { val: 'current' }] }, 0] })
          for (const rule of rules) {
            await assert.rejects(evaluate(create({ maxIterations: 3 }), rule, data), tooMany, JSON.stringify(rule))
          }
        })

        test('`try` cannot win the budget back', async () => {
          const loop = { map: [{ val: 'list' }, { val: [] }] }
          await assert.rejects(evaluate(create({ maxIterations: 3 }), { try: [loop, loop] }, data), tooMany)
        })

        test('an odd `length` in the data cannot raise or disable the budget', async () => {
          for (const length of [-1000, NaN, 'x', undefined]) {
            const rule = { and: [{ '!': { some: [{ val: 'odd' }, true] } }, { map: [{ val: 'list' }, { val: [] }] }] }
            await assert.rejects(evaluate(create({ maxIterations: 3 }), rule, { list, odd: { length } }), tooMany, String(length))
          }
        })

        test('custom operators are charged, and what they run draws on the same budget', async () => {
          const engine = create({ maxIterations: 10 })
          engine.addMethod('times', {
            lazy: true,
            ...(engine instanceof AsyncLogicEngine && {
              asyncMethod: async ([count, body], context, above, engine) => {
                engine.charge(count)
                let result = null
                for (let i = 0; i < count; i++) result = await engine.run(body, context)
                return result
              }
            }),
            method: ([count, body], context, above, engine) => {
              engine.charge(count)
              let result = null
              // Running part of a rule without `above` must not start a new budget.
              for (let i = 0; i < count; i++) result = engine.run(body, context)
              return result
            }
          })
          await evaluate(engine, { times: [10, 1] }, data)
          await assert.rejects(evaluate(engine, { times: [11, 1] }, data), tooMany)
          await assert.rejects(evaluate(engine, { times: [3, { map: [{ val: 'list' }, 1] }] }, data), tooMany)
          await assert.rejects(evaluate(engine, { times: [-5, 1] }, data), tooMany)
        })
      })
    }
  }

  describe('async rules', () => {
    const create = (options) => {
      const engine = new AsyncLogicEngine(undefined, options)
      engine.addMethod('later', async ([x]) => new Promise(resolve => setImmediate(() => resolve(x))), { async: true })
      return engine
    }
    const slow = { map: [{ val: 'list' }, { later: [{ val: [] }] }] }
    const slowNested = { map: [{ val: 'grid' }, { map: [{ val: [] }, { later: [{ val: [] }] }] }] }

    for (const [mode, evaluate] of modes) {
      for (const disableInterpretedOptimization of [false, true]) {
        const label = `${mode} ${disableInterpretedOptimization}`

        test(`${label}: loops are charged`, async () => {
          assert.deepStrictEqual(await evaluate(create({ maxIterations: 15, disableInterpretedOptimization }), slowNested, data), data.grid)
          await assert.rejects(evaluate(create({ maxIterations: 14, disableInterpretedOptimization }), slowNested, data), tooMany)
          const reduce = { reduce: [{ val: 'list' }, { '+': [{ val: 'accumulator' }, { later: [{ val: 'current' }] }] }, 0] }
          assert.strictEqual(await evaluate(create({ maxIterations: 4, disableInterpretedOptimization }), reduce, data), 10)
          await assert.rejects(evaluate(create({ maxIterations: 3, disableInterpretedOptimization }), reduce, data), tooMany)
        })

        test(`${label}: evaluations that overlap each have their own budget`, async () => {
          const engine = create({ maxIterations: 4, disableInterpretedOptimization })
          const sync = { map: [{ val: 'list' }, { val: [] }] }
          const results = await Promise.all(Array.from({ length: 20 }, (_, i) => evaluate(engine, i % 2 ? slow : sync, data)))
          for (const result of results) assert.deepStrictEqual(result, list)
        })
      }
    }

    test('a built function can be called again and again, and overlap', async () => {
      const engine = create({ maxIterations: 4 })
      const fn = await engine.build(slow)
      for (const result of await Promise.all([fn(data), fn(data), fn(data)])) assert.deepStrictEqual(result, list)
    })

    test('constant parts that are worked out while building share a budget', async () => {
      // Two separate objects: the same one twice would only be worked out once.
      const rule = () => [{ map: [[1, 2, 3, 4], { val: [] }] }, { map: [[1, 2, 3, 4], { val: [] }] }]
      await assert.rejects(create({ maxIterations: 4 }).build(rule()), tooMany)
      assert.deepStrictEqual(await (await create({ maxIterations: 8 }).build(rule()))({}), [list, list])
    })

    test('every kind of compiled function charges the evaluation that called it', async () => {
      const count = (rule) => ({ length: rule })
      const later = (value) => ({ later: [value] })
      const rules = [
        // A mapper that has to wait is compiled to a function of its own, and so is the loop inside it.
        { map: [{ val: 'grid' }, { map: [{ val: [] }, later({ val: [] })] }] },
        { filter: [{ val: 'grid' }, { some: [{ val: [] }, later(true)] }] },
        { reduce: [{ val: 'grid' }, { '+': [{ val: 'accumulator' }, count({ map: [{ val: 'current' }, later(1)] })] }, 0] },
        { pipe: [later({ val: 'grid' }), { map: [{ val: [] }, { map: [{ val: [] }, later(1)] }] }] },
        { try: [{ map: [{ val: 'grid' }, { map: [{ val: [] }, later(1)] }] }] },
        { if: [later(true), { map: [{ val: 'grid' }, { map: [{ val: [] }, 1] }] }, null] }
      ]
      for (const rule of rules) {
        const expected = await (await create().build(rule))(data)
        const needed = 15
        const engine = create({ maxIterations: needed })
        const fn = await engine.build(rule)
        const results = await Promise.all([fn(data), fn(data), fn(data)])
        for (const result of results) assert.deepStrictEqual(result, expected, JSON.stringify(rule))
        await assert.rejects((await create({ maxIterations: needed - 1 }).build(rule))(data), tooMany, JSON.stringify(rule))
      }
    })

    test('helpers that an operator puts on `methods` by name are kept', async () => {
      const engine = create({ maxIterations: 4 })
      engine.addMethod('twice', {
        method: ([x]) => [x, x],
        compile: ([x], buildState) => {
          buildState.methods.twice = (value) => [value, value]
          return buildState.compile`methods.twice(${x})`
        }
      }, { sync: true })
      const fn = await engine.build({ twice: [{ later: [1] }] })
      assert.deepStrictEqual(await fn(data), [1, 1])
    })

    test('unknown operators are reported as usual', async () => {
      for (const [mode, evaluate] of modes) {
        await assert.rejects(evaluate(create({ maxIterations: 4 }), { nope: [1] }, {}), { type: 'Unknown Operator' }, mode)
      }
    })

    test('the engine inside draws on the same budget, and cannot refill it', async () => {
      const engine = create({ maxIterations: 6 })
      engine.addMethod('inner', { lazy: true, method: ([rule], context, above, engine) => (engine.fallback || engine).run(rule, context) }, { sync: true })
      const loop = () => ({ map: [{ val: 'list' }, { val: [] }] })
      await assert.rejects(engine.run([{ inner: [loop()] }, loop()], data), tooMany)
      await assert.rejects((await engine.build([loop(), { inner: [loop()] }]))(data), tooMany)
    })

    test('charging an engine that is not running anything throws', () => {
      assert.throws(() => create({ maxIterations: 5 }).charge(1), tooMany)
      create({ maxIterations: Infinity }).charge(1e12)
    })
  })
})

describe('compiled arithmetic agrees with the interpreter', () => {
  // A small seeded generator, so that a failure can be reproduced.
  let seed = 7
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  const pick = (list) => list[Math.floor(random() * list.length)]

  const values = [0, -0, 1, -3, 1.5, NaN, '3', '', 'x', null, true, [], [1], {}]
  const read = () => pick([{ val: 'a' }, { val: 'b' }, { var: 'c' }, { val: ['n', 'm'] }, { var: 'missing' }])
  // No single operands: the two disagree about some of those, which is a separate matter.
  const arithmetic = (depth) => ({ [pick(['+', '-', '*', '/', '%'])]: Array.from({ length: pick([2, 2, 3, 4]) }, () => operand(depth - 1)) })
  const operand = (depth) => depth > 0 && random() < 0.4 ? arithmetic(depth) : random() < 0.7 ? read() : pick([0, 1, -5, 0.5, '3', true, null])

  // Left out, as compiled and interpreted rules already differ on them: `undefined`, functions, and results of Infinity.

  // What a rule answered, or the fact that it threw.
  // Adding 0 turns -0 into 0: the interpreter starts its sums at 0, so it never gives -0.
  const outcome = async (evaluate) => { try { return { value: (await evaluate()) + 0 } } catch (e) { return 'threw' } }

  test('on random rules and awkward data', async () => {
    const compiled = new LogicEngine()
    const interpreted = new LogicEngine(undefined, { disableInterpretedOptimization: true })
    for (let i = 0; i < 4000; i++) {
      const rule = arithmetic(3)
      const data = { a: pick(values), b: pick(values), c: pick(values), n: { m: pick(values) } }
      const expected = await outcome(() => interpreted.run(rule, data))
      assert.deepStrictEqual(await outcome(() => compiled.build(rule)(data)), expected, JSON.stringify(rule))
    }
  })
})

describe('the default budget', () => {
  // Reading two levels up stops any of this from being worked out ahead of time.
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  let nested = { map: [ten, { val: [[2]] }] }
  for (let i = 0; i < 8; i++) nested = { map: [ten, nested] }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode} stops deeply nested loops without being asked`, async () => {
        await assert.rejects(evaluate(create(), nested, {}), { type: 'Exceeded Allowed Iterations' })
      })
    }
  }
})

describe('the budget of a built function', () => {
  const data = { list: [1, 2, 3, 4] }
  const loop = { map: [{ val: 'list' }, { val: [] }] }

  for (const [name, create] of configs) {
    test(`${name}: is set up again after a failure`, async () => {
      const engine = create({ maxIterations: 4 })
      const fn = await engine.build(loop)
      for (let i = 0; i < 3; i++) {
        await assert.rejects(async () => fn({ list: [1, 2, 3, 4, 5] }), tooMany)
        assert.deepStrictEqual(await fn(data), data.list)
      }
    })
  }

  test('a built function called by an operator draws on the budget of the evaluation', async () => {
    const engine = new LogicEngine(undefined, { maxIterations: 9 })
    const inner = engine.build(loop)
    engine.addMethod('again', ([x], context) => inner(context), { sync: true })
    assert.deepStrictEqual(engine.build({ again: [1] })(data), data.list)
    assert.throws(() => engine.build([loop, { again: [1] }, { again: [2] }])(data), tooMany)
    assert.throws(() => engine.run([loop, { again: [1] }, { again: [2] }], data), tooMany)
  })
})

describe('deeply nested rules', () => {
  test('take time in proportion to their depth to build', () => {
    let rule = { val: 'a' }
    for (let i = 0; i < 600; i++) rule = { '+': [rule, 1] }
    const start = Date.now()
    assert.strictEqual(new LogicEngine(undefined, { maxRuleDepth: Infinity }).build(rule)({ a: 1 }), 601)
    // Looking through everything below each level again would take seconds here.
    assert.ok(Date.now() - start < 1000)
  })
})

describe('maxRuleDepth', () => {
  const tooNested = { type: 'Exceeded Allowed Rule Depth' }

  test('with optimization off, a rule that has changed is counted again, and an error does not leave the count behind', () => {
    const engine = new LogicEngine(undefined, { maxRuleDepth: 6, disableInterpretedOptimization: true })
    const rule = { '!': [{ '!': [true] }] }
    for (let i = 0; i < 10; i++) assert.strictEqual(engine.run(rule), true)
    rule['!'][0]['!'][0] = { '!': [{ '!': [true] }] }
    for (let i = 0; i < 10; i++) assert.throws(() => engine.run(rule), tooNested)
    for (let i = 0; i < 10; i++) assert.deepStrictEqual(engine.run({ try: [{ throw: 'x' }, { '!': [true] }] }), false)
  })
  /** A rule that is `levels` objects and lists deep. */
  const nested = (levels) => {
    let rule = 1
    for (let i = 0; i < levels; i++) rule = i % 2 ? { '+': rule } : [rule]
    return rule
  }
  const selfReferences = () => {
    const object = {}
    object.and = [object, object]
    const list = []
    list.push(list, list)
    return [object, { '!': list }]
  }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}: rules that are too deep are refused`, async () => {
        const engine = create({ maxRuleDepth: 10 })
        await evaluate(engine, nested(10), {})
        for (let i = 0; i < 2; i++) await assert.rejects(evaluate(engine, nested(11), {}), tooNested)
      })

      test(`${name} ${mode}: the default, and rules which contain themselves`, async () => {
        await assert.rejects(evaluate(create(), nested(501), {}), tooNested)
        await assert.rejects(evaluate(create(), nested(100000), {}), tooNested)
        for (const rule of selfReferences()) await assert.rejects(evaluate(create(), rule, {}), tooNested)
      })
    }
  }
})
