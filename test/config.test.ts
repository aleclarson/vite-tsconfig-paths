import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { createLimiter, findAllProjects, loadProjectGraph } from '../src/config'
import { normalize } from '../src/path'

const readdirTracker = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  root: '',
  wait: Promise.resolve(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()

  return {
    ...actual,
    async readdir(path: string, options: { withFileTypes: true }) {
      if (!readdirTracker.root || !path.startsWith(readdirTracker.root)) {
        return actual.readdir(path, options)
      }

      readdirTracker.active++
      readdirTracker.maxActive = Math.max(
        readdirTracker.maxActive,
        readdirTracker.active
      )
      try {
        await readdirTracker.wait
        return await actual.readdir(path, options)
      } finally {
        readdirTracker.active--
      }
    },
  }
})

describe('loadProjectGraph', () => {
  test('parses JSONC, multiple extends, packages, symlinks, and configDir', () => {
    const root = mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-config-'))
    write(root, 'bases/first.json', '{ "compilerOptions": { "strict": true } }')
    write(
      root,
      'packages/shared/package.json',
      JSON.stringify({ name: '@fixture/shared', tsconfig: 'tsconfig.json' })
    )
    write(
      root,
      'packages/shared/tsconfig.json',
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
    )
    mkdirSync(join(root, 'node_modules/@fixture'), { recursive: true })
    symlinkSync(
      join(root, 'packages/shared'),
      join(root, 'node_modules/@fixture/shared'),
      'dir'
    )
    write(
      root,
      'tsconfig.json',
      `{
        // JSONC is supported.
        "extends": ["./bases/first.json", "@fixture/shared"],
        "include": ["\${configDir}/src/**/*.ts"],
      }`
    )

    const project = loadProjectGraph(join(root, 'tsconfig.json'))

    expect(project.tsconfig.compilerOptions?.strict).toBe(true)
    expect(project.tsconfig.compilerOptions?.paths).toEqual({
      '@/*': ['./src/*'],
    })
    expect(project.tsconfig.include).toEqual([
      normalize(join(root, 'src/**/*.ts')),
    ])
    expect(new Set(project.sourcePaths)).toEqual(
      new Set([
        normalize(join(root, 'tsconfig.json')),
        normalize(join(root, 'bases/first.json')),
        normalize(
          realpathSync(join(root, 'node_modules/@fixture/shared/tsconfig.json'))
        ),
      ])
    )
  })

  test('loads recursive references once and breaks reference cycles', () => {
    const root = mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-refs-'))
    write(root, 'tsconfig.json', reference('./packages/a'))
    write(root, 'packages/a/tsconfig.json', reference('../b'))
    write(root, 'packages/b/tsconfig.json', reference('../a'))

    const project = loadProjectGraph(join(root, 'tsconfig.json'))
    const a = project.referenced?.[0]
    const b = a?.referenced?.[0]

    expect(b?.referenced?.[0]).toBe(a)
  })
})

describe('findAllProjects', () => {
  test('honors names and skip rules with deterministic ordering', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-find-'))
    write(root, 'z/tsconfig.json', '{}')
    write(root, 'a/jsconfig.json', '{}')
    write(root, 'ignored/tsconfig.json', '{}')
    write(root, 'a/not-a-config.json', '{}')

    const projects = await findAllProjects(
      root,
      ['tsconfig.json', 'jsconfig.json'],
      (name) => name === 'ignored'
    )

    expect(projects.map((file) => normalize(relative(root, file)))).toEqual([
      'a/jsconfig.json',
      'z/tsconfig.json',
    ])
  })

  test('limits concurrent directory reads', async () => {
    // With `isolate: false`, `../src/config` may already be imported
    // before the `node:fs/promises` mock, so it uses unmocked `readdir`.
    vi.resetModules()
    const { findAllProjects: isolatedFindAllProjects } =
      await import('../src/config')

    const root = mkdtempSync(join(tmpdir(), 'vite-tsconfig-paths-limit-'))
    for (let index = 0; index < 64; index++) {
      mkdirSync(join(root, String(index)))
    }

    let release: () => void
    readdirTracker.active = 0
    readdirTracker.maxActive = 0
    readdirTracker.root = `${normalize(root)}/`
    readdirTracker.wait = new Promise<void>((resolve) => {
      release = resolve
    })

    const projects = isolatedFindAllProjects(
      root,
      ['tsconfig.json'],
      () => false
    )

    try {
      await vi.waitFor(() =>
        expect(readdirTracker.active).toBeGreaterThanOrEqual(32)
      )
      release!()
      await projects

      expect(readdirTracker.maxActive).toBe(32)
    } finally {
      release!()
      readdirTracker.root = ''
    }
  })
})

describe('createLimiter', () => {
  test('a synchronously throwing task rejects without leaking its slot', async () => {
    const limit = createLimiter(1)

    await expect(
      limit(() => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')

    // If the slot leaked, this subsequent task would never run and the
    // promise would hang until the test times out.
    await expect(limit(async () => 'ok')).resolves.toBe('ok')
  })
})

function reference(path: string) {
  return JSON.stringify({ references: [{ path }] })
}

function write(root: string, file: string, contents: string) {
  const target = join(root, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, contents)
}
