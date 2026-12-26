// The slim engines interpret every rule; this checks that they answer as the full interpreter does.
import assert from 'assert'
import fs from 'fs'
import * as full from './index.js'
import * as slim from './slim/index.js'

const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(i => i.isDirectory() ? files(`${dir}/${i.name}`) : i.name.endsWith('.json') ? [`${dir}/${i.name}`] : [])
const cases = files('./suites').flatMap(file => JSON.parse(fs.readFileSync(file).toString())).filter(i => typeof i !== 'string').map(i => Array.isArray(i) ? [i[0], i[1]] : [i.rule, i.data])

const outcome = async (evaluate) => { try { return { value: await evaluate() } } catch (e) { return { threw: (e && (e.type || e.message)) || String(e) } } }

describe('slim', () => {
  for (const name of ['LogicEngine', 'AsyncLogicEngine']) {
    for (const options of [{}, { maxIterations: 1e9 }]) {
      test(`${name} ${JSON.stringify(options)} agrees with the full interpreter`, async () => {
        const expected = new full[name](undefined, { ...options, disableInterpretedOptimization: true })
        const engine = new slim[name](undefined, options)
        for (const [rule, data] of cases) {
          const want = await outcome(() => expected.run(rule, data))
          assert.deepStrictEqual(await outcome(() => engine.run(rule, data)), want, JSON.stringify(rule))
          assert.deepStrictEqual(await outcome(async () => (await engine.build(rule))(data)), want, JSON.stringify(rule))
        }
      })
    }

    test(`${name} enforces maxIterations`, async () => {
      const rule = { map: [[1, 2, 3], { map: [[1, 2, 3], 1] }] }
      await new slim[name](undefined, { maxIterations: 12 }).run(rule)
      await assert.rejects(async () => new slim[name](undefined, { maxIterations: 11 }).run(rule), { type: 'Exceeded Allowed Iterations' })
      await assert.rejects(async () => (await new slim[name](undefined, { maxIterations: 11 }).build(rule))(), { type: 'Exceeded Allowed Iterations' })
    })
  }
})
