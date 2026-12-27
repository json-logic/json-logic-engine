// Runs the specs in ./properties, and compares what they record with the snapshots beside them.
// `UPDATE_SNAPSHOTS=1 npm test` rewrites the snapshots; read the difference before committing it.
import assert from 'assert'
import fs from 'fs'
import { runSpec } from './properties/runner.js'

const update = Boolean(process.env.UPDATE_SNAPSHOTS)

for (const file of fs.readdirSync('./properties').filter((name) => name.endsWith('.spec.json'))) {
  const specs = JSON.parse(fs.readFileSync(`./properties/${file}`).toString())
  const path = `./properties/${file.replace('.spec.json', '.snapshot.json')}`
  const stored = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path).toString()) : []

  describe(file, () => {
    const recorded = new Map()

    for (const spec of specs) {
      test(spec.name, async () => {
        const cases = await runSpec(spec)
        recorded.set(spec.name, cases)
        if (!update) assert.deepStrictEqual(cases, stored.filter((entry) => entry.description === spec.name), 'The snapshot is out of date')
      }, 60000)
    }

    afterAll(() => {
      // Written only when every spec ran and passed, so that a partial run cannot drop entries.
      if (!update || recorded.size !== specs.length) return
      // One case to a line, so that a change in behaviour is a change to one line.
      const lines = specs.flatMap((spec) => recorded.get(spec.name)).map((entry) => '  ' + JSON.stringify(entry))
      fs.writeFileSync(path, `[\n${lines.join(',\n')}\n]\n`)
    })
  })
}
