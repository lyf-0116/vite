import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, test } from 'vitest'
import { createServer, type ViteDevServer } from '../../server'

const roots: string[] = []
const servers: ViteDevServer[] = []

function writeFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function packageJson(name: string, main = 'index.js') {
  return JSON.stringify({ name, version: '1.0.0', type: 'module', main })
}

function createRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-linked-deps-'))
  roots.push(root)
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'linked-deps',
      private: true,
      type: 'module',
      dependencies: { 'test-linked': 'link:./linked' },
    }),
  )
  writeFile(
    path.join(root, 'node_modules/.pnpm/lock.yaml'),
    'lockfileVersion: 9.0\n',
  )
  writeFile(path.join(root, 'linked/package.json'), packageJson('test-linked'))
  writeFile(
    path.join(root, 'linked/index.js'),
    `export const value = 'linked-v1'\n`,
  )
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
  fs.symlinkSync(
    path.join(root, 'linked'),
    path.join(root, 'node_modules/test-linked'),
  )
  writeFile(
    path.join(root, 'node_modules/dep-shared/package.json'),
    packageJson('dep-shared'),
  )
  writeFile(
    path.join(root, 'node_modules/dep-shared/index.js'),
    `export const shared = 'shared'\n`,
  )
  for (const name of ['dep-one', 'dep-two', 'dep-three', 'dep-four']) {
    writeFile(
      path.join(root, 'node_modules', name, 'package.json'),
      packageJson(name),
    )
    const code =
      name === 'dep-three' || name === 'dep-four'
        ? `export const value = '${name}'\n`
        : `import { shared } from 'dep-shared'\nexport const value = '${name}:' + shared\n`
    writeFile(path.join(root, 'node_modules', name, 'index.js'), code)
  }
  writeFile(
    path.join(root, 'main.js'),
    `import { value } from 'test-linked'\nimport { value as one } from 'dep-one'\nimport { value as two } from 'dep-two'\nexport const main = value + one + two\n`,
  )
  writeFile(
    path.join(root, 'lazy-one.js'),
    `import { value } from 'dep-three'\nexport const lazy = value\n`,
  )
  writeFile(
    path.join(root, 'lazy-two.js'),
    `import { value } from 'dep-four'\nexport const lazy = value\n`,
  )
  return root
}

async function startServer(root: string, cacheDir: string, force = false) {
  const server = await createServer({
    configFile: false,
    root,
    cacheDir,
    logLevel: 'error',
    server: { port: 0, ws: false, watch: null },
    optimizeDeps: {
      entries: ['main.js'],
      include: ['test-linked'],
      force,
    } as any,
  })
  servers.push(server)
  await server.listen()
  return server
}

async function waitForOptimized(server: ViteDevServer, id: string) {
  const start = Date.now()
  const optimizer = server.environments.client.depsOptimizer!
  while (!optimizer.metadata.optimized[id]) {
    if (Date.now() - start > 60_000) {
      throw new Error(`Timed out waiting for ${id}`)
    }
    await delay(50)
  }
}

async function transformLinkedDep(server: ViteDevServer) {
  const main = await server.environments.client.transformRequest('/main.js')
  const depUrl = main?.code.match(/from\s+"([^"]*deps\/test-linked[^"]*)"/)?.[1]
  expect(depUrl, main?.code).toBeTruthy()
  return server.environments.client.transformRequest(depUrl!)
}

function trackReloads(server: ViteDevServer, reloads: unknown[]) {
  const hot = server.environments.client.hot as unknown as {
    send: (payload: unknown) => void
  }
  const send = hot.send.bind(hot)
  hot.send = (payload: unknown) => {
    if ((payload as { type?: string })?.type === 'full-reload') {
      reloads.push(payload)
    }
    return send(payload)
  }
}

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((server) => server.close()))
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('linked source changes invalidate warm and forced caches', async () => {
  const root = createRoot()
  const cacheDir = path.join(root, '.vite')

  let server = await startServer(root, cacheDir)
  await waitForOptimized(server, 'test-linked')
  let result = await transformLinkedDep(server)
  expect(result?.code).toContain('linked-v1')
  await server.close()

  writeFile(
    path.join(root, 'linked/index.js'),
    `export const value = 'linked-v2'\n`,
  )

  server = await startServer(root, cacheDir)
  await waitForOptimized(server, 'test-linked')
  await delay(50)
  result = await transformLinkedDep(server)
  expect(result?.code).toContain('linked-v2')
  await server.close()

  writeFile(
    path.join(root, 'linked/index.js'),
    `export const value = 'linked-v3'\n`,
  )

  server = await startServer(root, cacheDir, true)
  await waitForOptimized(server, 'test-linked')
  result = await transformLinkedDep(server)
  expect(result?.code).toContain('linked-v3')

  const metadataPath = path.join(cacheDir, 'deps/_metadata.json')
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'))
  expect(Object.keys(metadata).sort()).toStrictEqual(
    [
      'browserHash',
      'chunks',
      'configHash',
      'hash',
      'lockfileHash',
      'optimized',
    ].sort(),
  )
  for (const chunk of Object.values(metadata.chunks)) {
    expect(Object.keys(chunk as object).sort()).toStrictEqual([
      'file',
      'isDynamicEntry',
    ])
  }
})

test('runtime discovery reloads when a linked bundle changes', async () => {
  const root = createRoot()
  const cacheDir = path.join(root, '.vite')
  const reloads: unknown[] = []

  const server = await startServer(root, cacheDir)
  await waitForOptimized(server, 'test-linked')
  trackReloads(server, reloads)

  const first = await server.environments.client.transformRequest('/main.js')
  expect(first?.code).toContain('test-linked.js?v=')

  writeFile(
    path.join(root, 'linked/index.js'),
    `export const value = 'linked-v2'\n`,
  )

  await server.environments.client.transformRequest('/lazy-one.js')
  await delay(50)
  await server.environments.client.transformRequest('/lazy-two.js')
  await waitForOptimized(server, 'dep-three')
  await waitForOptimized(server, 'dep-four')

  const waitStart = Date.now()
  while (reloads.length === 0) {
    if (Date.now() - waitStart > 30_000) {
      throw new Error('Timed out waiting for full reload')
    }
    await delay(50)
  }
  expect(reloads).toHaveLength(1)

  const dep = await transformLinkedDep(server)
  expect(dep?.code).toContain('linked-v2')
})

test('warm-cache runtime discovery stays reload-free when sources are stable', async () => {
  const root = createRoot()
  const cacheDir = path.join(root, '.vite')

  let server = await startServer(root, cacheDir)
  await waitForOptimized(server, 'test-linked')
  await server.close()

  server = await startServer(root, cacheDir)
  const reloads: unknown[] = []
  trackReloads(server, reloads)
  await transformLinkedDep(server)

  await Promise.all([
    server.environments.client.transformRequest('/lazy-one.js'),
    server.environments.client.transformRequest('/lazy-two.js'),
  ])
  await waitForOptimized(server, 'dep-three')
  await waitForOptimized(server, 'dep-four')
  await delay(300)

  expect(reloads).toHaveLength(0)
})
