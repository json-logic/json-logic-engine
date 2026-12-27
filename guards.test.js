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
        const expected = await (await create({ maxDepth: Infinity }).build(rule))(data)
        const needed = 15
        const engine = create({ maxIterations: needed, maxDepth: Infinity })
        const fn = await engine.build(rule)
        const results = await Promise.all([fn(data), fn(data), fn(data)])
        for (const result of results) assert.deepStrictEqual(result, expected, JSON.stringify(rule))
        await assert.rejects((await create({ maxIterations: needed - 1, maxDepth: Infinity }).build(rule))(data), tooMany, JSON.stringify(rule))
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
        // The depth limit would refuse this first, so it is turned off.
        await assert.rejects(evaluate(create({ maxDepth: Infinity }), nested, {}), { type: 'Exceeded Allowed Iterations' })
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

describe('operators that build as much as they are given are charged', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const list = Array.from({ length: 10 }, (_, i) => i)
  const data = { list, long: Array.from({ length: 100 }, () => 1), nested: [[1, 2], [3, [4, null]], null] }
  const rules = {
    merge: { merge: [{ val: 'list' }, { val: 'list' }] },
    cat: { cat: ['a', { val: 'list' }, { val: 'list' }] },
    missing: { missing: { merge: [{ val: 'list' }] } }
  }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      for (const [operator, rule] of Object.entries(rules)) {
        test(`${name} ${mode}: ${operator}`, async () => {
          await evaluate(create({ maxIterations: 100 }), rule, data)
          await assert.rejects(evaluate(create({ maxIterations: 5 }), rule, data), tooMany)
        })
      }

      test(`${name} ${mode}: cat of a long list from the data`, async () => {
        await evaluate(create({ maxIterations: 100 }), { cat: { val: 'long' } }, data)
        await assert.rejects(evaluate(create({ maxIterations: 99 }), { cat: { val: 'long' } }, data), tooMany)
      })

      test(`${name} ${mode}: nested lists are written as before`, async () => {
        for (const maxIterations of [100, Infinity]) {
          assert.strictEqual(await evaluate(create({ maxIterations }), { cat: ['<', { val: 'nested' }, '>'] }, data), `<${String(data.nested)}>`)
        }
      })
    }
  }
})

describe('a nested list cannot be turned into text', () => {
  const cur = { var: '' }
  // Thirty small lists, each holding the one before it twice: writing the last one out would take a billion steps.
  const nested = (operation) => ({ pipe: [[1], ...Array(30).fill([cur, cur]), operation] })
  const operations = {
    in: { in: [cur, 'abc'] },
    var: { var: cur },
    val: { val: [[cur]] },
    'val key': { val: [cur, 'a'] },
    exists: { exists: [cur, 'a'] },
    get: { get: [{ preserve: {} }, cur] },
    missing: { missing: [cur] },
    'missing_some keys': { missing_some: [1, [cur]] },
    'missing_some count': { missing_some: [cur, ['a']] },
    'substr start': { substr: ['abc', cur] },
    'substr end': { substr: ['abc', 0, cur] }
  }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [operator, operation] of Object.entries(operations)) {
          await assert.rejects(evaluate(create(), nested(operation), {}), (e) => /Exceeded Allowed Depth|Invalid Arguments/.test(e.type), operator)
        }
        // Flat lists still work where they did.
        assert.strictEqual(await evaluate(create(), { in: [{ val: 'item' }, { val: 'list' }] }, { item: 2, list: [1, 2] }), true)
        assert.strictEqual(await evaluate(create(), { var: { val: 'path' } }, { path: ['a'], a: 1 }), 1)
      })
    }
  }
})

describe('missing_some with a key that is worked out when it runs', () => {
  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        assert.deepStrictEqual(await evaluate(create(), { missing_some: [1, [{ val: 'key' }]] }, { key: 'a', a: 1 }), [])
        assert.deepStrictEqual(await evaluate(create(), { missing_some: [1, [{ val: 'key' }]] }, { key: 'a' }), ['a'])
      })
    }
  }
})

describe('long lists and strings cost budget when they are read over and over', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const data = { long: Array.from({ length: 100 }, () => 1), text: 'x'.repeat(6400) }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        const sum = { '+': { val: 'long' } }
        assert.strictEqual(await evaluate(create({ maxIterations: 100 }), sum, data), 100)
        await assert.rejects(evaluate(create({ maxIterations: 99 }), sum, data), tooMany)
        const piece = { substr: [{ val: 'text' }, 0, 3] }
        assert.strictEqual(await evaluate(create({ maxIterations: 100 }), piece, data), 'xxx')
        await assert.rejects(evaluate(create({ maxIterations: 99 }), piece, data), tooMany)
        // A sum of the whole list is charged once, not once by `reduce` and again by `+`.
        const reduce = { reduce: [{ val: 'long' }, { '+': [{ val: 'accumulator' }, { val: 'current' }] }, 0] }
        assert.strictEqual(await evaluate(create({ maxIterations: 100 }), reduce, data), 100)
      })
    }
  }
})

describe('every operator that works through a list is charged for a long one', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const data = { long: Array.from({ length: 100 }, () => 1), codes: Array.from({ length: 6400 }, (_, i) => i) }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [operator, expected] of Object.entries({ '+': 100, '*': 1, '-': -98, '/': 1, '%': 0, max: 1, min: 1 })) {
          const rule = { [operator]: { val: 'long' } }
          assert.strictEqual(await evaluate(create({ maxIterations: 100 }), rule, data), expected, operator)
          await assert.rejects(evaluate(create({ maxIterations: 99 }), rule, data), tooMany, operator)
        }
        const search = { in: [7, { val: 'codes' }] }
        assert.strictEqual(await evaluate(create({ maxIterations: 100 }), search, data), true)
        await assert.rejects(evaluate(create({ maxIterations: 99 }), search, data), tooMany)
      })
    }
  }
})

describe('maxDepth on what `map` and `pipe` return', () => {
  const tooDeep = { type: 'Exceeded Allowed Depth' }
  const records = [{ name: 'a' }, { name: 'b' }]
  const data = { records, tagged: [{ name: 'a', tags: ['x'] }], grid: [[1, 2], [3]], l: [1] }
  const keep = (key) => ({ filter: [{ val: key }, true] })
  const list = Array.from({ length: 100 }, () => 1)

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        // `map` is allowed one level more than the setting, and `filter` cannot add any.
        assert.deepStrictEqual(await evaluate(create(), keep('records'), data), records)
        assert.deepStrictEqual(await evaluate(create(), { map: [{ val: 'grid' }, { val: [] }] }, data), data.grid)
        assert.deepStrictEqual(await evaluate(create(), keep('tagged'), data), data.tagged)
        await assert.rejects(evaluate(create(), { map: [{ val: 'tagged' }, { val: [] }] }, data), tooDeep)
        // `pipe` is allowed the extra level too.
        assert.deepStrictEqual(await evaluate(create(), { pipe: [{ val: 'records' }, keep([])] }, data), records)
        await assert.rejects(evaluate(create(), { pipe: [{ val: 'tagged' }, { val: [] }] }, data), tooDeep)
        // Reading something deep is fine.
        assert.strictEqual(await evaluate(create(), { pipe: [{ val: 'tagged' }, { val: [0, 'name'] }] }, data), 'a')
      })

      test(`${name} ${mode}: lists built to hold each other are refused, and long shared ones are read once`, async () => {
        let shared = [1]
        for (let i = 0; i < 30; i++) shared = { map: [[shared], [{ val: [] }, { val: [] }]] }
        await assert.rejects(evaluate(create(), shared, {}), tooDeep)
        const repeated = { map: [{ val: 'many' }, { val: [[2], 'list'] }] }
        const start = Date.now()
        await evaluate(create({ maxIterations: Infinity }), { map: [repeated, { val: [] }] }, { many: Array(30000).fill(list), list: Array(30000).fill(1) })
        assert.ok(Date.now() - start < 3000)
      })

      test(`${name} ${mode}: a \`reduce\` follows the setting`, async () => {
        const rule = { reduce: [{ val: 'l' }, { val: 'accumulator' }, [[1]]] }
        await assert.rejects(evaluate(create(), rule, data), tooDeep)
        assert.deepStrictEqual(await evaluate(create({ maxDepth: 1 }), rule, data), [[1]])
      })
    }
  }
})

describe('long `cat` results are charged for', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const data = { short: 'x'.repeat(1024), long: 'x'.repeat(512000) }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        const join = (key) => ({ cat: [{ val: key }, ''] })
        await evaluate(create({ maxIterations: 1 }), join('short'), data)
        await evaluate(create({ maxIterations: 1000 }), join('long'), data)
        await assert.rejects(evaluate(create({ maxIterations: 999 }), join('long'), data), tooMany)
      })
    }
  }
})

describe('a result that holds the same thing many times is charged for every one', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const list = Array.from({ length: 1000 }, () => 1)
  const data = { list, many: Array.from({ length: 2000 }, () => 1), rows: Array.from({ length: 1000 }, () => list.slice(0, 100)), text: 'x'.repeat(100000) }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        const repeat = (key) => ({ map: [{ val: 'many' }, { val: [[2], key] }] })
        await assert.rejects(evaluate(create(), repeat('list'), data), tooMany)
        await assert.rejects(evaluate(create({ maxIterations: 100000 }), repeat('text'), data), tooMany)
        await assert.rejects(evaluate(create(), { pipe: [{ val: [] }, repeat('list')] }, data), tooMany)
        // A real matrix is well within the budget, and short rows are free.
        assert.strictEqual((await evaluate(create(), { map: [{ val: 'rows' }, { val: [] }] }, data)).length, 1000)
      })
    }
  }
})

describe('`eachKey` is charged for what it holds and how large it is', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const data = { list: Array.from({ length: 1000 }, () => 1), text: 'x'.repeat(100000) }
  const keys = (count, value) => ({ eachKey: Object.fromEntries(Array.from({ length: count }, (_, i) => ['k' + i, value])) })

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [rule, cost] of [[keys(3, { val: 'list' }), 3000], [keys(3, { val: 'text' }), 585], [keys(100, { val: ['list', 0] }), 100]]) {
          await evaluate(create({ maxIterations: cost }), rule, data)
          await assert.rejects(evaluate(create({ maxIterations: cost - 1 }), rule, data), tooMany)
        }
        // A small object of small values is free.
        assert.deepStrictEqual(await evaluate(create({ maxIterations: 0 }), keys(2, { val: ['list', 0] }), data), { k0: 1, k1: 1 })
      })
    }
  }
})

describe('large objects inside a result are charged for each time that they appear', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['k' + i, 1]))
  const data = { l: Array.from({ length: 10 }, () => 1), wide, holder: { text: 'x'.repeat(102400) } }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [key, cost] of [['wide', 10 + 1000], ['holder', 10 + 2000]]) {
          const rule = { map: [{ val: 'l' }, { val: [[2], key] }] }
          await evaluate(create({ maxIterations: cost }), rule, data)
          await assert.rejects(evaluate(create({ maxIterations: cost - 1 }), rule, data), tooMany)
        }
      })
    }
  }
})

describe('rules that looped, grew or answered wrongly', () => {
  const data = { k: 'missing', list: [1, 2, 3], wide: Array.from({ length: 100 }, () => 1) }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      describe(`${name} ${mode}`, () => {
        test('climbing past the top stops', async () => {
          for (const climb of [1e12, 'Infinity', -1e12]) {
            assert.strictEqual(await evaluate(create(), { val: [[climb]] }, data), null)
            assert.deepStrictEqual(await evaluate(create(), { map: [[1], { val: [[climb], 'k'] }] }, data), [null])
          }
        })

        test('nested `try` takes time in proportion to its depth', async () => {
          let rule = 1
          for (let i = 0; i < 100; i++) rule = { try: [rule] }
          assert.strictEqual(await evaluate(create(), rule, data), 1)
        })

        test('`missing_some` needs a list of keys', async () => {
          for (const keys of [{ eachKey: { length: 1e9 } }, { cat: ['a', 'b'] }]) {
            await assert.rejects(evaluate(create(), { missing_some: [1, keys] }, data), { type: 'Invalid Arguments' })
          }
        })

        test('`keys` is charged for a long list', async () => {
          assert.strictEqual((await evaluate(create({ maxIterations: 100 }), { keys: [{ val: 'wide' }] }, data)).length, 100)
          await assert.rejects(evaluate(create({ maxIterations: 99 }), { keys: [{ val: 'wide' }] }, data), { type: 'Exceeded Allowed Iterations' })
        })

        test('a path that is worked out inside an iterator reads the data', async () => {
          for (const operator of ['var', 'val']) {
            const rule = { map: [[1], { [operator]: [{ val: [[2], 'k'] }] }] }
            assert.deepStrictEqual(await evaluate(create(), rule, { k: 'found', found: 1 }), [null])
          }
          assert.deepStrictEqual(await evaluate(create(), { map: [[1], { var: [{ val: [[2], 'k'] }, 'none'] }] }, data), ['none'])
          assert.deepStrictEqual(await evaluate(create(), { map: [[1], { var: ['nope', { val: [[2], 'k'] }] }] }, data), ['missing'])
        })

        test('`eachKey` keeps a `__proto__` key', async () => {
          const rule = JSON.parse('{"eachKey":{"__proto__":{"val":"k"},"b":2}}')
          const result = await evaluate(create(), rule, data)
          assert.deepStrictEqual(Object.keys(result), ['__proto__', 'b'])
          assert.strictEqual(Object.getPrototypeOf(result), Object.prototype)
        })

        test('`filter` with a constant test still only filters lists', async () => {
          assert.deepStrictEqual(await evaluate(create(), { filter: ['abc', true] }, data), [])
          assert.deepStrictEqual(await evaluate(create(), { filter: [{ val: 'list' }, true] }, data), data.list)
          await assert.rejects(evaluate(create({ maxArrayLength: 2 }), { filter: [{ val: 'list' }, true] }, data), { type: 'Exceeded Allowed Length' })
        })
      })
    }
  }
})

describe('long text is only read where long text makes sense', () => {
  const long = ' '.repeat(100000)
  const data = { long, list: [long], digits: '1'.repeat(1024), text: 'x'.repeat(100000) + 'needle' }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        const engine = create()
        // Nothing this long is read as a number.
        for (const rule of [{ '+': [{ val: 'long' }, 1] }, { '-': [{ val: 'long' }, 1] }, { '*': { val: 'list' } }, { '+': { val: 'long' } }, { '<': [{ val: 'long' }, 1] }, { try: [{ '+': [{ val: 'long' }, 1] }] }]) {
          await assert.rejects(evaluate(engine, rule, data), () => true, JSON.stringify(rule))
        }
        assert.strictEqual(await evaluate(engine, { '>': [{ val: 'digits' }, 1] }, data), true)
        // Nor used as a path, by itself or in a list.
        for (const rule of [{ var: { val: 'long' } }, { var: [{ val: 'list' }] }, { get: [{ val: '' }, { val: 'long' }] }, { missing: [{ val: 'long' }] }]) {
          await assert.rejects(evaluate(engine, rule, data), { type: 'Invalid Arguments' }, JSON.stringify(rule))
        }
        // Long text can still be searched, at a price.
        const search = { in: ['needle', { val: 'text' }] }
        assert.strictEqual(await evaluate(engine, search, data), true)
        await assert.rejects(evaluate(create({ maxIterations: 100 }), search, data), { type: 'Exceeded Allowed Iterations' })
        assert.strictEqual(await evaluate(create({ maxIterations: 0 }), { in: ['b', 'abc'] }, data), true)
      })
    }
  }
})

describe('`eachKey` builds at most 1,000 keys', () => {
  const keys = (count) => ({ eachKey: Object.fromEntries(Array.from({ length: count }, (_, i) => ['k' + i, { val: 'a' }])) })

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        assert.strictEqual(Object.keys(await evaluate(create(), keys(1000), { a: 1 })).length, 1000)
        await assert.rejects(evaluate(create(), keys(1001), { a: 1 }), { type: 'Exceeded Allowed Length' })
      })
    }
  }
})

describe('a large object that is tested over and over is charged for', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['k' + i, 1]))
  const data = { wide, small: { a: 1 }, l: [1, 2] }
  const o = { val: 'wide' }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        // Truthiness is only charged for with optimization off: otherwise a rule cannot hold a large object at all.
        const unoptimized = create().disableInterpretedOptimization && mode === 'run'
        const tests = unoptimized ? [{ '!': [o] }, { '!!': [o] }, { if: [o, 1, 2] }, { and: [o, 1] }, { or: [o, 1] }] : []
        for (const rule of [...tests, { length: [o] }]) {
          await evaluate(create({ maxIterations: 110 }), rule, data)
          await assert.rejects(evaluate(create({ maxIterations: 99 }), rule, data), tooMany, JSON.stringify(rule))
        }
        // `reduce` checks the initial value, and what each step returns: here one step over one item.
        const reduce = { reduce: [[1], { val: 'accumulator' }, o] }
        await evaluate(create({ maxIterations: 310 }), reduce, data)
        await assert.rejects(evaluate(create({ maxIterations: 199 }), reduce, data), tooMany)
        // Small objects cost nothing.
        assert.strictEqual(await evaluate(create({ maxIterations: 0 }), { '!!': [{ val: 'small' }] }, data), true)
      })
    }
  }
})

describe('`reduce` with an initial value from the data', () => {
  const data = { start: 100, obj: { a: 1 } }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        const sum = { reduce: [[1, 2], { '+': [{ var: 'accumulator' }, { var: 'current' }] }, { var: 'start' }] }
        assert.strictEqual(await evaluate(create(), sum, data), 103)
        assert.deepStrictEqual(await evaluate(create(), { reduce: [[1], { var: 'accumulator' }, { var: 'obj' }] }, data), data.obj)
      })
    }
  }
})

describe('objects written into a rule have at most 1,000 keys', () => {
  const tooLong = { type: 'Exceeded Allowed Length' }
  const object = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => ['k' + i, 1]))

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      const optimized = !(create().disableInterpretedOptimization && mode === 'run')
      test(`${name} ${mode}`, async () => {
        assert.strictEqual(await evaluate(create(), { '!!': [{ preserve: object(1000) }] }, {}), true)
        if (!optimized) return
        for (const rule of [{ '!!': [{ preserve: object(1001) }] }, { '!!': [{ preserve: [{ deep: object(1001) }] }] }]) {
          await assert.rejects(evaluate(create(), rule, {}), tooLong)
        }
      })
    }
  }
})

describe('brackets around a single operator', () => {
  const data = { list: [0, 1], zero: [0] }
  const cases = [
    [{ '!!': [{ var: 'list' }] }, true],
    [{ '!': [{ var: 'list' }] }, false],
    [{ '!': [{ merge: [{ var: 'zero' }] }] }, false],
    [{ '!!': [{ filter: [{ var: 'zero' }, true] }] }, true],
    [{ cat: [{ var: 'list' }] }, '0,1']
  ]

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}: an array result is one argument, not the list of arguments`, async () => {
        for (const [rule, expected] of cases) assert.strictEqual(await evaluate(create(), rule, data), expected, JSON.stringify(rule))
      })
    }
  }
})

describe('some, all, none, get, pipe and negation agree across modes', () => {
  const data = { list: [2, 3], obj: { k: 1 } }
  const position = { val: [[1], 'index'] }
  const method = { get: [{ val: 'obj' }, 'toString'] }
  const cases = [
    [{ some: [{ val: 'list' }, position] }, true],
    [{ none: [{ val: 'list' }, position] }, false],
    [{ all: [{ val: 'list' }, { val: [[1], 'iterator', 1] }] }, true],
    [method, null],
    [{ get: [{ val: 'obj' }, 'toString', 5] }, null],
    [{ get: [1, 'toString'] }, null],
    [{ get: [{ val: 'obj' }, { cat: ['to', 'String'] }] }, null],
    [{ get: [{ val: 'obj' }, 'k'] }, 1],
    [{ try: [{ pipe: 1 }, 1] }, 1],
    [{ pipe: [] }, undefined],
    [{ try: [{ '-': 'b' }, 1] }, 1]
  ]

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [rule, expected] of cases) assert.strictEqual(await evaluate(create(), rule, data), expected, JSON.stringify(rule))
      })
    }
  }

  test('get returns a function only when functions are allowed', async () => {
    for (const [, create] of configs) {
      for (const [, evaluate] of modes) assert.strictEqual(typeof await evaluate(Object.assign(create(), { allowFunctions: true }), method, data), 'function')
    }
  })
})

describe('data lookups do not return functions unless they are allowed', () => {
  const data = { obj: { k: 1 }, list: [1] }
  const lookups = [
    { val: 'toString' },
    { val: ['toString'] },
    { val: ['obj', 'toString'] },
    { var: 'toString' },
    { var: 'obj.toString' },
    { get: [{ val: 'obj' }, 'toString'] },
    { val: { cat: ['to', 'String'] } },
    { map: [{ val: 'list' }, { val: 'toString' }] },
    { map: [{ val: 'list' }, { val: [[2], 'toString'] }] }
  ]

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const rule of lookups) {
          const result = await evaluate(create(), rule, data)
          assert.strictEqual(Array.isArray(result) ? result[0] : result, null, JSON.stringify(rule))
        }
      })
    }
  }
})

describe('costs that grow with the size of what is handled', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const many = Array.from({ length: 10000 }, (_, i) => i)
  const data = {
    x: 'a',
    many,
    text: 'y'.repeat(65536),
    path: '.'.repeat(4096),
    object: Object.fromEntries(many.map(i => ['k' + i, 1]))
  }
  const each = (action) => ({ map: [{ val: 'many' }, action] })
  const text = { val: [[2], 'text'] }
  const attacks = {
    'long strings made by cat and kept by map': each({ cat: [text, 'z'] }),
    'long strings in short lists': each([text, text]),
    'a large object from the data, tested over and over': each({ '!!': [{ val: [[2], 'object'] }] }),
    'long keys given to missing': each({ missing: [{ val: [[2], 'path'] }] }),
    'a long path that is worked out again and again': each({ var: { val: [[2], 'path'] } })
  }
  const nested = (depth) => depth ? { try: [{ '+': { val: 'x' } }, nested(depth - 1)] } : { val: 'type' }
  const shared = Array.from({ length: 40 }, () => [[{ val: [] }, { val: [] }]])

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}: is charged for`, async () => {
        for (const [attack, rule] of Object.entries(attacks)) await assert.rejects(evaluate(create({ maxIterations: 100000 }), rule, data), tooMany, attack)
      })

      test(`${name} ${mode}: nested try is compiled once per branch`, async () => {
        assert.strictEqual(await evaluate(create(), nested(1), data), 'NaN')
        // The second branch reads the error, which has no `x`: that is 0, and ends the search.
        assert.strictEqual(await evaluate(create(), nested(40), data), 0)
      })

      test(`${name} ${mode}: try falls back to what the error says, not to the data`, async () => {
        assert.strictEqual(await evaluate(create(), { try: [{ '+': { val: 'x' } }, { val: 'x' }] }, data), null)
        assert.strictEqual(await evaluate(create(), { try: [{ '+': { val: 'x' } }, 5] }, data), 5)
      })

      test(`${name} ${mode}: a thrown value is not written out`, async () => {
        const rule = { try: [{ pipe: [[1, 2], ...shared, { throw: { val: [] } }] }, { val: 'type' }] }
        assert.strictEqual(await evaluate(create(), rule, data), 'Array')
      })
    }
  }
})

describe('a long list of keys written into a rule is charged for each time', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  const keys = Array.from({ length: 1000 }, (_, i) => 'k' + i)
  const data = { many: Array.from({ length: 2000 }, (_, i) => i) }
  const each = (action) => ({ map: [{ val: 'many' }, { '!': action }] })

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const rule of [{ missing: keys }, { missing_some: [1, keys] }]) {
          await assert.rejects(evaluate(create(), each(rule), data), tooMany, Object.keys(rule)[0])
        }
        assert.deepStrictEqual(await evaluate(create(), { missing: keys }, { k0: 1 }), keys.slice(1))
        assert.deepStrictEqual(await evaluate(create(), { missing_some: [1, keys] }, { k0: 1 }), [])
      })
    }
  }
})

describe('long strings cost budget each time that they are compared', () => {
  const tooMany = { type: 'Exceeded Allowed Iterations' }
  // Separate strings that differ only at the end: as much work to compare as there can be.
  const text = (end) => Buffer.from('x'.repeat(100000) + end).toString()
  const data = { many: Array.from({ length: 2000 }, (_, i) => i), a: text('a'), b: text('b'), list: [text('b'), text('c')], one: 'x' }
  const a = { val: [[2], 'a'] }
  const b = { val: [[2], 'b'] }
  const list = { val: [[2], 'list'] }
  const rules = {}
  for (const operator of ['===', '!==', '==', '!=', '<', '<=', '>', '>=']) {
    rules[operator] = { [operator]: [a, b] }
    // In the longer form the first pair has to hold for the second to be looked at.
    rules[`${operator} in a chain`] = { [operator]: [a, ['!==', '!=', '<', '<='].includes(operator) ? b : a, a] }
  }
  rules.in = { in: [a, list] }

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const [label, rule] of Object.entries(rules)) {
          // The non-strict chains go on to read the strings as numbers, which they are too long to be. That is caught, so
          // that every item compares them; a spent budget then stops the loop which follows.
          const repeated = label.includes('chain') ? { merge: [{ map: [{ val: 'many' }, { try: [rule, false] }] }, { map: [{ val: 'many' }, 1] }] } : { map: [{ val: 'many' }, rule] }
          await assert.rejects(evaluate(create({ maxIterations: 100000 }), repeated, data), tooMany, label)
        }
      })

      test(`${name} ${mode}: a comparison outside any loop can be repeated without using anything up`, async () => {
        const engine = create({ maxIterations: 1000 })
        for (const rule of [{ '===': [{ val: 'a' }, { val: 'b' }] }, { '<': [{ val: 'a' }, { val: 'b' }] }]) {
          for (let i = 0; i < 20; i++) await evaluate(engine, rule, data)
        }
      })

      test(`${name} ${mode}: strings from the data are held to maxStringLength when compared`, async () => {
        const engine = () => create({ maxStringLength: 50000 })
        for (const [label, rule] of Object.entries(rules)) await assert.rejects(evaluate(engine(), { map: [{ val: 'many' }, rule] }, data), { type: 'Exceeded Allowed Length' }, label)
        // Only the work is limited: against something short, there is none to speak of.
        assert.strictEqual(await evaluate(engine(), { '===': [{ val: 'a' }, ''] }, data), false)
        assert.strictEqual(await evaluate(engine(), { '!=': [{ val: 'a' }, null] }, data), true)
      })

      test(`${name} ${mode}: answers are unchanged, and ordinary strings are free`, async () => {
        const engine = () => create({ maxIterations: 1000 })
        for (const [rule, expected] of [
          [{ '===': [{ val: 'a' }, { val: 'a' }] }, true],
          [{ '===': [{ val: 'a' }, { val: 'b' }] }, false],
          [{ '!==': [{ val: 'a' }, { val: 'b' }] }, true],
          [{ '===': [1, 1, 1] }, true],
          [{ '===': [1, 1, 2] }, false],
          [{ '!==': [1, 2, 3] }, true],
          [{ '<': [{ val: 'a' }, { val: 'b' }] }, true],
          [{ in: [{ val: 'b' }, { val: 'list' }] }, true]
        ]) assert.strictEqual(await evaluate(engine(), rule, data), expected, JSON.stringify(rule))
        // One comparison each, over 2,000 items, costs no more than the loop.
        await evaluate(create({ maxIterations: 2000 }), { map: [{ val: 'many' }, { '===': [{ val: [[2], 'one'] }, { val: [[2], 'one'] }] }] }, data)
      })
    }
  }
})

describe('an error in part of a rule is only raised if that part runs', () => {
  const data = { a: 1 }
  const parts = [{ max: [] }, { '-': [] }, { '/': [1, 0] }, { '<': ['x', 1] }, { '<': ['x', 1, 2] }, { map: 1 }, { val: [{ max: [] }] }, { var: { max: [] } }, { eachKey: { k: { max: [] } } }]

  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const part of parts) {
          for (const rule of [{ '??': [1, part] }, { if: [true, 1, part] }, { if: [{ val: 'a' }, 1, part] }, { try: [1, part] }]) {
            assert.strictEqual(await evaluate(create(), rule, data), 1, JSON.stringify(rule))
          }
          await assert.rejects(evaluate(create(), part, data), JSON.stringify(part))
          assert.strictEqual(await evaluate(create(), { try: [part, 'caught'] }, data), 'caught', JSON.stringify(part))
        }
      })
    }

    test(`${name}: an unknown operator is still reported when building`, async () => {
      await assert.rejects(async () => create().build({ if: [true, 1, { nothing: [] }] }), { type: 'Unknown Operator' })
    })
  }
})

describe('`cat` of nothing is an empty string', () => {
  for (const [name, create] of configs) {
    for (const [mode, evaluate] of modes) {
      test(`${name} ${mode}`, async () => {
        for (const rule of [{ cat: null }, { cat: [null] }, { cat: { val: 'missing' } }]) assert.strictEqual(await evaluate(create(), rule, {}), '', JSON.stringify(rule))
      })
    }
  }
})
