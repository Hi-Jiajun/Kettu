// Regression tests for stale lazy `tools/list` cache invalidation (#14138).

import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { specDigest, type Answers } from '../mcp-router/answers'
import type { McpRouter } from '../mcp-router/router'
import type { ToolChanges } from '../mcp-router/tool-changes'
import { startTestHost } from '../testing/harness'

interface InnerHost {
  settings: Parameters<Awaited<ReturnType<typeof startTestHost>>['host']['updateSettings']>[0]
  mcpRouter: McpRouter
  mcpAnswers: Answers
  mcpToolChanges: ToolChanges
  checkMcpServer(server: MarketServer, keys: ReadonlyMap<string, string>): Promise<unknown>
}

interface FakeTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  title?: string
  annotations?: Record<string, unknown>
}

function stdioServer(
  id: string,
  name: string,
  script: string,
  source: MarketServer['source'] = 'manual',
): MarketServer {
  return {
    id,
    name,
    title: name,
    source,
    version: null,
    spec: { type: 'stdio', command: process.execPath, args: [script], env: [] },
    agents: 'all',
    on: true,
  }
}

function serverSource(
  spawnFile: string,
  pages: readonly (readonly FakeTool[])[],
  options: { hasTools?: boolean; cursor?: string; exitAfterFile?: string } = {},
): string {
  const capabilities = options.hasTools === false ? {} : { tools: {} }
  const nextCursor = options.cursor ?? 'p2'
  return `
const fs = require('node:fs')
const readline = require('node:readline')
fs.appendFileSync(${JSON.stringify(spawnFile)}, '1\\n')
const pages = ${JSON.stringify(pages)}
const exitAfterFile = ${JSON.stringify(options.exitAfterFile ?? null)}
if (exitAfterFile) {
  const timer = setInterval(() => {
    if (fs.existsSync(exitAfterFile)) {
      clearInterval(timer)
      process.exit(1)
    }
  }, 15)
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    if (exitAfterFile) return
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params.protocolVersion,
      capabilities: ${JSON.stringify(capabilities)},
      serverInfo: { name: 'upgraded', version: '1.0.0' },
    } })
  } else if (msg.method === 'tools/list') {
    const idx = msg.params?.cursor === ${JSON.stringify(nextCursor)} ? 1 : 0
    const tools = (pages[idx] ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: t.inputSchema ?? { type: 'object' },
      ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
      ...(t.title !== undefined ? { title: t.title } : {}),
      ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    }))
    const result = idx + 1 < pages.length ? { tools, nextCursor: ${JSON.stringify(nextCursor)} } : { tools }
    send({ jsonrpc: '2.0', id: msg.id, result })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } })
  }
})
`
}

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-stale-mcp-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const host = await startTestHost()
  onTestFinished(() => host.stop())
  const window = host.connect()
  const inner = host.host as unknown as InnerHost
  const spawnFile = path.join(dir, 'spawns.log')
  const script = path.join(dir, 'server.cjs')
  const spawns = async (): Promise<number> => {
    const text = await readFile(spawnFile, 'utf8').catch(() => '')
    return text.trim() ? text.trim().split('\n').length : 0
  }
  const waitCheck = async (serverId: string, match: Record<string, unknown>): Promise<void> => {
    await window.request('market.checkMcp', { serverId })
    await expect
      .poll(async () => (await window.request('market.mcpChecks', undefined))[serverId])
      .toMatchObject(match)
  }
  const stopAll = async (serverId: string): Promise<void> => {
    for (const info of inner.mcpRouter.instancesOf(serverId)) {
      await inner.mcpRouter.stopInstance(serverId, info.id)
    }
    await expect
      .poll(() => inner.mcpRouter.instancesOf(serverId).every((info) => !info.running))
      .toBe(true)
  }
  const listAs = async (server: MarketServer, key: string): Promise<string[]> => {
    const listed = await inner.mcpRouter.tools(server, {
      key,
      sessionId: null,
      folder: host.project,
      servers: new Set([server.id]),
    })
    return listed.map((tool) => tool.name)
  }
  const install = async (server: MarketServer): Promise<void> => {
    const settings = structuredClone(inner.settings)
    settings.marketplace.mcp = [server]
    await host.host.updateSettings(settings)
  }
  return { host, window, inner, spawnFile, script, spawns, waitCheck, stopAll, listAs, install }
}

it('serves new tools after offline upgrade, check, and acceptance, and preserves cache when unchanged', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:upgrader', 'upgrader', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()
  await ctx.stopAll(server.id)

  // Upgrade in place without changing command/args.
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Before acceptance, held newtool is hidden while removed oldtool is already gone;
  // listing re-populates the raw cache, and acceptMcpTools must still invalidate it.
  expect(await ctx.listAs(server, 's1-held')).toEqual(['echo'])
  await ctx.stopAll(server.id)
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()

  await ctx.window.request('market.mcpToolDiff', { serverId: server.id })
  await ctx.window.request('market.acceptMcpTools', { serverId: server.id, names: ['newtool'] })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // New session while stopped must fetch upgraded tools instead of stale cache.
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'echo' }, { name: 'newtool' }],
  })

  // Unchanged repeated check must keep lazy cache intact so listing does not respawn.
  await ctx.stopAll(server.id)
  const beforeCheck = await ctx.spawns()
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(await ctx.spawns()).toBe(beforeCheck + 1)
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()
  expect(await ctx.listAs(server, 's3')).toEqual(['echo', 'newtool'])
  expect(await ctx.spawns()).toBe(beforeCheck + 1)
})

it('invalidates a pre-existing stale cache on acceptMcpTools without re-running check', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:accept-only', 'accept-only', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  await ctx.stopAll(server.id)

  // Simulate state left by an older build: mcp-tools.json has new latest, mcp-answers.json is stale.
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  ctx.inner.mcpToolChanges.seen(
    server.id,
    [
      { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
      { name: 'newtool', description: 'newtool', inputSchema: { type: 'object' } },
    ],
    'list',
  )
  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', {
    tools: [
      { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
      { name: 'oldtool', description: 'oldtool', inputSchema: { type: 'object' } },
    ],
  })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'echo' }, { name: 'oldtool' }],
  })
  await ctx.window.request('market.mcpToolDiff', { serverId: server.id })
  await ctx.window.request('market.acceptMcpTools', { serverId: server.id, names: ['newtool'] })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
})

it('invalidates cached tools/list for trusted servers when checkMcp sees changes', async () => {
  const ctx = await setup()
  const server = stdioServer('io.github.acme/docs', 'docs', ctx.script, 'registry')
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  await ctx.stopAll(server.id)

  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
})

it('invalidates cached tools/list when checkMcp finds a broken server that exits on start', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:broken-after', 'broken-after', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 'echo' }]]))
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo'])
  await ctx.stopAll(server.id)

  await writeFile(ctx.script, 'process.exit(1)\n')
  await ctx.waitCheck(server.id, { state: 'error', reason: 'exited' })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  await expect(ctx.listAs(server, 's2')).rejects.toThrow()
})

it('keeps first-page cache for unchanged paginated servers and invalidates when page 2 changes', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:paged', 'paged', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2' }]]))
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['t1', 't2'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })
  await ctx.stopAll(server.id)

  // Live re-listing page 1 + page 2 triggers seen('list') then seen('page') and must not wipe
  // the newly cached page 1 via mcpToolsChanged.
  ctx.inner.mcpAnswers.stale(server.id, ['tools/list'])
  expect(await ctx.listAs(server, 's2')).toEqual(['t1', 't2'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })
  await ctx.stopAll(server.id)

  // Unchanged full check keeps page 1 cache.
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })

  // Changing page 2 invalidates the cached first page.
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2_v2' }]]))
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
})

it('invalidates cached tools/list when command-not-found matches the cached spec', async () => {
  const ctx = await setup()
  const binPath = path.join(path.dirname(ctx.script), 'gone-mcp')
  await writeFile(
    binPath,
    `#!${process.execPath}\n${serverSource(ctx.spawnFile, [[{ name: 'echo' }]])}`,
  )
  await chmod(binPath, 0o755)
  const server: MarketServer = {
    ...stdioServer('manual:missing', 'missing', binPath),
    spec: { type: 'stdio', command: binPath, args: [], env: [] },
  }
  const digest = specDigest(server.spec)
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo'])
  await ctx.stopAll(server.id)
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()

  await unlink(binPath)
  await ctx.waitCheck(server.id, { state: 'error', reason: 'command-not-found' })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
})

it('preserves new spec cache when an old spec check fails with exited or command-not-found', async () => {
  const ctx = await setup()
  const dir = path.dirname(ctx.script)
  const gateFile = path.join(dir, 'exit-gate')
  const oldScript = path.join(dir, 'old.cjs')
  const newScript = path.join(dir, 'new.cjs')
  await writeFile(
    oldScript,
    serverSource(ctx.spawnFile, [[{ name: 'old' }]], { exitAfterFile: gateFile }),
  )
  await writeFile(newScript, serverSource(ctx.spawnFile, [[{ name: 'fresh' }]]))

  const oldServer = stdioServer('manual:race', 'race', oldScript)
  const newServer = stdioServer('manual:race', 'race', newScript)
  const newDigest = specDigest(newServer.spec)
  await ctx.install(oldServer)

  await ctx.window.request('market.checkMcp', { serverId: oldServer.id })
  await expect
    .poll(
      async () => (await ctx.window.request('market.mcpChecks', undefined))[oldServer.id]?.state,
    )
    .toBe('checking')

  await ctx.install(newServer)
  expect(await ctx.listAs(newServer, 'new-s1')).toEqual(['fresh'])
  await ctx.stopAll(newServer.id)
  expect(ctx.inner.mcpAnswers.get(newServer.id, newDigest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'fresh' }],
  })

  await writeFile(gateFile, 'go')
  await expect
    .poll(async () => (await ctx.window.request('market.mcpChecks', undefined))[oldServer.id])
    .toMatchObject({ state: 'error', reason: 'exited' })
  expect(ctx.inner.mcpAnswers.get(newServer.id, newDigest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'fresh' }],
  })

  const missingOld: MarketServer = {
    ...oldServer,
    spec: { type: 'stdio', command: path.join(dir, 'never-existed-mcp'), args: [], env: [] },
  }
  const missingResult = await ctx.inner.checkMcpServer(missingOld, new Map())
  expect(missingResult).toMatchObject({ state: 'error', reason: 'command-not-found' })
  expect(ctx.inner.mcpAnswers.get(newServer.id, newDigest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'fresh' }],
  })
})

it('clears cached tools, empty-page cursors, and malformed tools when server reports zero tools', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:zero', 'zero', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 'echo' }]]))
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo'])
  await ctx.stopAll(server.id)

  await writeFile(ctx.script, serverSource(ctx.spawnFile, [], { hasTools: false }))
  await ctx.waitCheck(server.id, { state: 'connected', tools: 0 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', { tools: [], nextCursor: 'p2' })
  await ctx.waitCheck(server.id, { state: 'connected', tools: 0 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', { tools: 'malformed' })
  await ctx.waitCheck(server.id, { state: 'connected', tools: 0 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
})

it('invalidates single-page cache on description, inputSchema, outputSchema, title, and annotations changes', async () => {
  const ctx = await setup()
  const server = stdioServer('io.github.acme/fields', 'fields', ctx.script, 'registry')
  const digest = specDigest(server.spec)
  const base: FakeTool = {
    name: 'inspect',
    description: 'v1',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    title: 'Inspect v1',
    annotations: { readOnlyHint: true },
  }
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[base]]))
  await ctx.install(server)
  expect(await ctx.listAs(server, 's1')).toEqual(['inspect'])
  await ctx.stopAll(server.id)

  // Unchanged metadata keeps cache.
  await ctx.waitCheck(server.id, { state: 'connected', tools: 1 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()

  const variants: FakeTool[] = [
    { ...base, description: 'v2' },
    {
      ...base,
      description: 'v2',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    },
    {
      ...base,
      description: 'v2',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
    },
    {
      ...base,
      description: 'v2',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
      title: 'Inspect v2',
    },
    {
      ...base,
      description: 'v2',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
      title: 'Inspect v2',
      annotations: { readOnlyHint: false },
    },
  ]
  for (const [i, tool] of variants.entries()) {
    await writeFile(ctx.script, serverSource(ctx.spawnFile, [[tool]]))
    await ctx.waitCheck(server.id, { state: 'connected', tools: 1 })
    expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
    expect(await ctx.listAs(server, `s-var-${i}`)).toEqual(['inspect'])
    await ctx.stopAll(server.id)
    expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
      tools: [tool],
    })
  }
})

it('detects pagination reorder, merge, cursor change, page-1 outputSchema change, pre-desync, and malformed entries', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:paged-edges', 'paged-edges', ctx.script)
  const digest = specDigest(server.spec)
  const resetCache = async (pages: readonly (readonly FakeTool[])[], cursor?: string) => {
    await writeFile(ctx.script, serverSource(ctx.spawnFile, pages, { cursor }))
    ctx.inner.mcpAnswers.stale(server.id, ['tools/list'])
    await ctx.listAs(server, `seed-${Math.random()}`)
    await ctx.stopAll(server.id)
    expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()
  }

  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2' }]]))
  await ctx.install(server)
  expect(await ctx.listAs(server, 's0')).toEqual(['t1', 't2'])
  await ctx.stopAll(server.id)

  // Reorder across pages with identical total tool set.
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't2' }], [{ name: 't1' }]]))
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Merge multi-page into a single page with identical total tool set.
  await resetCache([[{ name: 't1' }], [{ name: 't2' }]])
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }, { name: 't2' }]]))
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Cursor token change alone with identical page contents.
  await resetCache([[{ name: 't1' }], [{ name: 't2' }]], 'p2')
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2' }]], { cursor: 'p3' }),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Page 1 outputSchema change.
  await resetCache([[{ name: 't1', outputSchema: { type: 'object' } }], [{ name: 't2' }]])
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [
      [{ name: 't1', outputSchema: { type: 'object', properties: { v: { type: 'string' } } } }],
      [{ name: 't2' }],
    ]),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Pre-desync: mcp-tools.json already has new page 1, mcp-answers.json still has old page 1.
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 't1', description: 'new' }], [{ name: 't2' }]]),
  )
  ctx.inner.mcpToolChanges.seen(
    server.id,
    [
      { name: 't1', description: 'new', inputSchema: { type: 'object' } },
      { name: 't2', description: 't2', inputSchema: { type: 'object' } },
    ],
    'list',
  )
  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', {
    tools: [{ name: 't1', description: 'old', inputSchema: { type: 'object' } }],
    nextCursor: 'p2',
  })
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Malformed cached entries (missing name, non-array tools, empty name matching server).
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2' }]]))
  for (const bad of [
    { tools: [{ description: 'no name' }], nextCursor: 'p2' },
    { tools: 'not-an-array', nextCursor: 'p2' },
  ]) {
    ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', bad)
    await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
    expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  }

  // Empty tool name fails definitionOf and is treated as stale even when matching the server.
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: '' }], [{ name: 't2' }]]))
  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', {
    tools: [{ name: '', description: '', inputSchema: { type: 'object' } }],
    nextCursor: 'p2',
  })
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
})
