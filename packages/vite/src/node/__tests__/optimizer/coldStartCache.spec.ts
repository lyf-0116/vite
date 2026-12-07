import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { getLockfileHash, initDepsOptimizerMetadata } from '../../optimizer'
import { createServer, type ViteDevServer } from '../../server'

interface ColdStartMetrics {
  writes: number
  reloads: number[]
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function writePackage(root: string, name: string, code: string): void {
  writeFile(
    path.join(root, 'node_modules', name, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
    }),
  )
  writeFile(path.join(root, 'node_modules', name, 'index.js'), code)
}

function createCountPlugin(metrics: ColdStartMetrics) {
  return {
    name: 'cold-start-cache-counter',
    writeBundle() {
      metrics.writes += 1
    },
  }
}

function trackFullReloads(
  server: ViteDevServer,
  metrics: ColdStartMetrics,
): void {
  const hot = server.environments.client.hot as unknown as {
    send: (payload: unknown) => void
  }
  const originalSend = hot.send.bind(hot)
  hot.send = (payload: unknown) => {
    if ((payload as { type?: string })?.type === 'full-reload') {
      metrics.reloads.push(payload)
    }
    return originalSend(payload)
  }
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeout = 60_000,
): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await delay(50)
  }
}

async function waitForOptimizedDeps(
  server: ViteDevServer,
  ids: string[],
): Promise<void> {
  const optimizer = server.environments.client.depsOptimizer!
  await waitForCondition(
    () => ids.every((id) => Boolean(optimizer.metadata.optimized[id])),
    `optimized deps ${ids.join(', ')}`,
  )
  await waitForCondition(
    () =>
      ids.every(
        (id) =>
          Boolean(optimizer.metadata.optimized[id]) &&
          !optimizer.metadata.optimized[id]?.processing,
      ),
    `processing promises for ${ids.join(', ')}`,
  )
}

function hashFile(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function createColdStartFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-cold-start-cache-'))
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'cold-start-cache', private: true, type: 'module' }),
  )
  writeFile(
    path.join(root, 'node_modules/.pnpm/lock.yaml'),
    'lockfileVersion: 9.0\n',
  )

  writePackage(root, 'dep-shared', `export const shared = 'shared-v1'\n`)
  writePackage(
    root,
    'dep-a',
    `import { shared } from 'dep-shared'\nexport const a = 'a:' + shared\n`,
  )
  writePackage(
    root,
    'dep-b',
    `import { shared } from 'dep-shared'\nexport const b = 'b:' + shared\n`,
  )
  writePackage(
    root,
    'dep-new',
    `import { shared } from 'dep-shared'\nexport const newValue = 'new:' + shared\n`,
  )

  writeFile(
    path.join(root, 'entries/main.js'),
    `import { a } from 'dep-a'\nimport { b } from 'dep-b'\nexport const main = a + b\n`,
  )
  writeFile(
    path.join(root, 'src/lazy.js'),
    `import { newValue } from 'dep-new'\nexport const lazy = newValue\n`,
  )
  return root
}

async function startColdServer(
  root: string,
  cacheDir: string,
  metrics: ColdStartMetrics,
  counterPlugin: ReturnType<typeof createCountPlugin>,
): Promise<ViteDevServer> {
  const server = await createServer({
    configFile: false,
    root,
    cacheDir,
    logLevel: 'error',
    server: {
      middlewareMode: true,
      ws: false,
      watch: null,
    },
    optimizeDeps: {
      entries: ['entries/main.js'],
      rolldownOptions: {
        plugins: [counterPlugin],
      },
    },
  })
  trackFullReloads(server, metrics)
  return server
}

test('config hash ignores unrelated plugin churn but detects relevant options', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-config-hash-'))
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'config-hash' }),
  )

  const getConfigHash = async (
    plugins: unknown[] = [],
    optimizeDeps: Record<string, unknown> = {},
  ) => {
    const server = await createServer({
      configFile: false,
      root,
      cacheDir: path.join(root, '.vite'),
      logLevel: 'error',
      server: { middlewareMode: true, ws: false, watch: null },
      plugins: plugins as any,
      optimizeDeps: { noDiscovery: true, ...optimizeDeps } as any,
    })
    try {
      return initDepsOptimizerMetadata(server.environments.client).configHash
    } finally {
      await server.close()
    }
  }

  const unrelatedPluginA = { name: 'unrelated-transform-a', transform() {} }
  const unrelatedPluginB = { name: 'unrelated-server-b', configureServer() {} }
  const buildOnlyPlugin = {
    name: 'build-only-plugin',
    apply: 'build' as const,
    buildStart() {},
  }

  const baseline = await getConfigHash([])
  expect(await getConfigHash([unrelatedPluginA])).toBe(baseline)
  expect(await getConfigHash([buildOnlyPlugin])).toBe(baseline)

  const orderOne = await getConfigHash([unrelatedPluginA, unrelatedPluginB])
  const orderTwo = await getConfigHash([unrelatedPluginB, unrelatedPluginA])
  expect(orderOne).toBe(orderTwo)

  const resolvePlugin = (value: number) => ({
    name: 'relevant-resolve-plugin',
    options: { value },
    resolveId() {},
  })
  expect(await getConfigHash([resolvePlugin(1)])).not.toBe(
    await getConfigHash([resolvePlugin(2)]),
  )

  const optimizerPlugin = (enabled: boolean) => ({
    name: 'optimizer-option-plugin',
    options: { enabled },
  })
  const optimizerHashOne = await getConfigHash([], {
    rolldownOptions: { plugins: [optimizerPlugin(true)] },
  })
  const optimizerHashTwo = await getConfigHash([], {
    rolldownOptions: { plugins: [optimizerPlugin(false)] },
  })
  expect(optimizerHashOne).not.toBe(optimizerHashTwo)

  fs.rmSync(root, { recursive: true, force: true })
})

test('package dependency manifest changes the dependency fingerprint without a lockfile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-manifest-hash-'))
  const manifestPath = path.join(root, 'package.json')
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ name: 'manifest-hash', dependencies: {} }),
  )

  const before = getLockfileHash(root)
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      name: 'manifest-hash',
      dependencies: { 'added-dep': '1.0.0' },
    }),
  )
  const afterDependencyChange = getLockfileHash(root)
  expect(afterDependencyChange).not.toBe(before)

  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      name: 'manifest-hash',
      scripts: { dev: 'vite' },
      dependencies: { 'added-dep': '1.0.0' },
    }),
  )
  expect(getLockfileHash(root)).toBe(afterDependencyChange)

  fs.rmSync(root, { recursive: true, force: true })
})

test('warm cache starts without rebundling and runtime discovery stays reload-free', async () => {
  const root = createColdStartFixture()
  const cacheDir = path.join(root, 'node_modules', '.vite')
  const metrics: ColdStartMetrics = { writes: 0, reloads: [] }
  const counterPlugin = createCountPlugin(metrics)
  let serverA: ViteDevServer | undefined
  let serverB: ViteDevServer | undefined

  try {
    serverA = await startColdServer(root, cacheDir, metrics, counterPlugin)
    const clientA = serverA.environments.client
    await waitForOptimizedDeps(serverA, ['dep-a', 'dep-b'])
    await waitForCondition(
      () => metrics.writes === 1,
      'initial optimizer write',
    )
    await delay(300)
    expect(metrics.reloads).toHaveLength(0)

    const initialMetadata = clientA.depsOptimizer!.metadata
    const depAFile = initialMetadata.optimized['dep-a']!.file
    const depBFile = initialMetadata.optimized['dep-b']!.file
    const sharedChunk = Object.values(initialMetadata.chunks).find((info) =>
      info.id.startsWith('dep-shared'),
    )!
    expect(sharedChunk).toBeDefined()
    const depAHashBefore = hashFile(depAFile)
    const depBHashBefore = hashFile(depBFile)
    const sharedChunkNameBefore = path.basename(sharedChunk.file)
    const sharedChunkHashBefore = hashFile(sharedChunk.file)

    await serverA.close()
    serverA = undefined

    serverB = await startColdServer(root, cacheDir, metrics, counterPlugin)
    const clientB = serverB.environments.client

    await delay(500)
    const mainResult = await clientB.transformRequest('/entries/main.js')
    expect(mainResult).toBeTruthy()
    await delay(300)

    expect(metrics.writes).toBe(1)
    expect(metrics.reloads).toHaveLength(0)
    expect(clientB.depsOptimizer!.metadata.optimized['dep-a']).toBeDefined()

    const lazyResult = await clientB.transformRequest('/src/lazy.js')
    const lazyUrl = lazyResult?.code?.match(
      /from\s+"(\/node_modules\/\.vite\/deps\/dep-new[^"]+)"/,
    )?.[1]
    expect(lazyUrl, lazyResult?.code).toBeTruthy()

    await waitForOptimizedDeps(serverB, ['dep-new'])
    await waitForCondition(
      () => metrics.writes === 2,
      'runtime optimizer write',
    )
    await delay(300)

    expect(metrics.reloads).toHaveLength(0)

    const newDepResult = await clientB.transformRequest(lazyUrl!)
    expect(newDepResult?.code).toContain('new:')

    const runtimeMetadata = clientB.depsOptimizer!.metadata
    expect(hashFile(runtimeMetadata.optimized['dep-a']!.file)).toBe(
      depAHashBefore,
    )
    expect(hashFile(runtimeMetadata.optimized['dep-b']!.file)).toBe(
      depBHashBefore,
    )
    const runtimeSharedChunk = Object.values(runtimeMetadata.chunks).find(
      (info) => info.id.startsWith('dep-shared'),
    )!
    expect(path.basename(runtimeSharedChunk.file)).toBe(sharedChunkNameBefore)
    expect(hashFile(runtimeSharedChunk.file)).toBe(sharedChunkHashBefore)
  } finally {
    await serverB?.close().catch(() => {})
    await serverA?.close().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a reshaped shared chunk is reloaded once and the refreshed graph resolves', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-cold-reload-'))
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'cold-reload', private: true, type: 'module' }),
  )
  writeFile(
    path.join(root, 'node_modules/.pnpm/lock.yaml'),
    'lockfileVersion: 9.0\n',
  )

  writePackage(root, 'dep-util', `export const util = 'util-v1'\n`)
  writePackage(
    root,
    'dep-a',
    `import { util } from 'dep-util'\nexport const a = 'a:' + util\n`,
  )
  writePackage(root, 'dep-b', `export const b = 'b-only'\n`)
  writePackage(
    root,
    'dep-c',
    `import { util } from 'dep-util'\nexport const c = 'c:' + util\n`,
  )
  writeFile(
    path.join(root, 'entries/main.js'),
    `import { a } from 'dep-a'\nimport { b } from 'dep-b'\nexport const main = [a, b]\n`,
  )
  writeFile(
    path.join(root, 'src/lazy-c.js'),
    `import { c } from 'dep-c'\nexport const lazyC = c\n`,
  )

  const metrics: ColdStartMetrics = { writes: 0, reloads: [] }
  const server = await startColdServer(
    root,
    path.join(root, 'node_modules', '.vite'),
    metrics,
    createCountPlugin(metrics),
  )

  try {
    await waitForOptimizedDeps(server, ['dep-a', 'dep-b'])
    await waitForCondition(
      () => metrics.writes === 1,
      'initial optimizer write',
    )

    const lazyResult =
      await server.environments.client.transformRequest('/src/lazy-c.js')
    const oldDepCUrl = lazyResult?.code.match(
      /from\s+"(\/node_modules\/\.vite\/deps\/dep-c[^"]+)"/,
    )?.[1]
    expect(oldDepCUrl, lazyResult?.code).toBeTruthy()

    await waitForOptimizedDeps(server, ['dep-c'])
    await waitForCondition(
      () => metrics.writes === 2,
      'runtime optimizer write',
    )
    await waitForCondition(
      () => metrics.reloads.length === 1,
      'one coalesced full reload',
    )
    await delay(300)

    expect(metrics.reloads).toHaveLength(1)

    const refreshedMain =
      await server.environments.client.transformRequest('/entries/main.js')
    const depAUrl = refreshedMain?.code.match(
      /from\s+"([^"]*deps\/dep-a[^"]+)"/,
    )?.[1]
    const depAResult = await server.environments.client.transformRequest(
      depAUrl!,
    )
    expect(depAResult?.code).toMatch(/dep-util-[A-Za-z0-9_-]+\.js\?v=/)

    const refreshedLazy =
      await server.environments.client.transformRequest('/src/lazy-c.js')
    const newDepCUrl = refreshedLazy?.code.match(
      /from\s+"(\/node_modules\/\.vite\/deps\/dep-c[^"]+)"/,
    )?.[1]
    const depCResult = await server.environments.client.transformRequest(
      newDepCUrl!,
    )
    const utilChunkUrl = depCResult?.code.match(
      /from\s+"([^"]*dep-util-[^"]+)"/,
    )?.[1]
    const utilChunkResult = await server.environments.client.transformRequest(
      utilChunkUrl!,
    )
    expect(utilChunkResult?.code).toContain('util-v1')
  } finally {
    await server.close().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})
