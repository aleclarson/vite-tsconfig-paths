import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FSWatcher } from 'vite'
import { createTsconfigResolvers } from '../src/resolver'

test.for([
  ['real', 'real'],
  ['real', 'link'],
  ['link', 'real'],
  ['link', 'link'],
])(
  'unlinks a config loaded via %s and reported via %s',
  async ([project, event], { onTestFinished }) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-'))
    )
    onTestFinished(() => rmSync(root, { recursive: true }))
    const real = join(root, 'real')
    mkdirSync(real)
    symlinkSync(real, join(root, 'link'), 'junction')
    const config = join(real, 'tsconfig.json')
    const importer = join(real, 'index.ts')
    writeFileSync(config, JSON.stringify({ compilerOptions: { baseUrl: '.' } }))
    writeFileSync(importer, '')

    const resolvers = createTsconfigResolvers({
      projectRoot: root,
      workspaceRoot: root,
      projects: [join(project, 'tsconfig.json')],
      logger: { error() {}, hasErrorLogged: () => false },
    })
    const watcher = new EventEmitter() as FSWatcher
    watcher.add = vi.fn()
    resolvers.reset()
    resolvers.watch(watcher)
    const get = () => resolvers.get(importer)[Symbol.asyncIterator]().next()
    expect((await get()).done).toBe(false)

    unlinkSync(config)
    watcher.emit('all', 'unlink', join(root, event, 'tsconfig.json'))
    expect((await get()).done).toBe(true)
  }
)
