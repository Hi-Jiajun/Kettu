// Batch 2 harness-specific auth/config sync tests:
// - Claude Code: gateway/key add & removal sync, credentialExpired lift on change, busy-session
//   account isolation (`runsOnOldAccount` + `readLimits({ fresh: true })`), awaiting `accountChanged`
//   before `readLimits`, and watch-target construction.
// - Antigravity: default & isolated `ownHome` external re-login healing from `required`, same-email
//   token renewal lifting `credentialExpired` while preserving unchanged expired files, and external
//   token deletion stopping stale idle runtimes.
// - Grok: cold-start `_x.ai/auth/info` deduplication, idle recycle on forced refresh for A->B /
//   logout / cache invalidation, and busy-session `cached_token` reload.
// - CodeBuddy: unchanged expired credentials stay expired, external credential rewrite heals and
//   recycles idle `codebuddy --acp`, and external logout stops idle processes cleanly.
// - Cursor: external switch and logout detected via `about --format json` recycle idle processes.
// - OpenCode: external connected-account changes lift `credentialExpired`, mark options dirty,
//   and recycle or defer-restart the runtime.

import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type AddedAgent, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEBUDDY } from '../agents/codebuddy'
import { CURSOR } from '../agents/cursor'
import { GROK } from '../agents/grok'
import { OPENCODE } from '../agents/opencode'
import {
  AGY_TOKEN_FILENAME,
  AGY_UNIFIED_TOKEN_FILENAME,
  antigravityAuthWatchTargets,
  antigravityTokenFile,
  antigravityUnifiedTokenFile,
  writeAgyTokenFile,
} from '../antigravity-token'
import type { AgentDefinition } from '../catalog'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import { type AgentConnection, type AgentInit, type ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver, ProcessDriver } from '../driver'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { cursorAuthWatchTargets } from '../vendor-usage/cursor'
import { claudeAuthWatchTargets } from './claude-auth-sync'
import { codebuddyAuthWatchTargets, openCodeConnectedAccountsKey } from './harness-auth-sync'
import type { Slot } from './slot'

const BASE_CAPS: AgentInit['capabilities'] = {
  loadSession: true,
  listSessions: true,
  resumeSession: true,
  closeSession: true,
  deleteSession: false,
  forkSession: false,
  forkAtMessage: false,
  ownTitles: null,
  logout: false,
  steering: false,
  mcpHttp: false,
  mcpSse: false,
  mcpStdio: false,
  prompt: { image: false, audio: false, embeddedContext: false },
}

function makeSettings(
  agents: HostSettings['agents'],
  addedAgents: AddedAgent[] = [],
): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
    addedAgents,
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

async function createHostedClaudeHarness(options?: {
  initialEmail?: string
  initialLoggedIn?: boolean
  onReadLimits?: (readOpts?: { fresh?: boolean }) => Promise<PlanLimit[]>
}) {
  const root = await tempFolder('kettu-claude-sync-')
  const home = path.join(root, 'home')
  const cli = path.join(root, 'claude')
  const sdk = path.join(root, 'claude-sdk.mjs')
  const settingsFile = path.join(home, '.claude', 'settings.json')
  await mkdir(path.dirname(settingsFile), { recursive: true })
  await writeFile(cli, '#!/bin/sh\nexit 0\n')
  await chmod(cli, 0o755)
  await writeFile(sdk, 'export {}\n')

  const state = {
    loggedIn: options?.initialLoggedIn ?? true,
    email: options?.initialEmail ?? 'alice@example.com',
    subscriptionType: 'pro',
    liveSessions: 0,
    busySessions: 0,
  }
  const events: string[] = []
  const readLimitsCalls: Array<{ fresh?: boolean } | undefined> = []
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }

  const driver: AgentDriver = {
    kind: 'hosted',
    reads: { limits: true },
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        initialize: async () => ({
          name: 'Claude Code',
          version: '2.1.356',
          capabilities: BASE_CAPS,
          authMethods: [],
          raw: null,
        }),
        readLimits: async (readOpts?: { fresh?: boolean }) => {
          events.push(`readLimits:${readOpts?.fresh ? 'fresh' : 'default'}`)
          readLimitsCalls.push(readOpts)
          return options?.onReadLimits ? options.onReadLimits(readOpts) : []
        },
        close: () => {},
      }) as unknown as AgentConnection,
  }

  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: home,
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '/usr/bin', HOME: home, USERPROFILE: home },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: process.version, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('hosted harness should not spawn via launcher')
      },
    },
    drivers: { 'claude-sdk': driver },
    settings: () => makeSettings({ 'claude-code': { enabled: true } }),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async () => ({
      state: 'available',
      spec: {
        command: sdk,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: cli },
        shell: false,
        display: { command: sdk, args: [], env: {} },
        cli,
      },
      adapter: null,
      cli: { path: cli, version: '2.1.356', variable: null, problem: null },
    }),
    runProgram: async () => ({
      code: state.loggedIn ? 0 : 1,
      signal: null,
      output: new TextRing(4096),
      stdout: JSON.stringify(
        state.loggedIn
          ? {
              loggedIn: true,
              authMethod: 'claude.ai',
              apiProvider: 'firstParty',
              email: state.email,
              subscriptionType: state.subscriptionType,
            }
          : { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' },
      ),
      timedOut: false,
      aborted: false,
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => state.liveSessions,
    busySessions: () => state.busySessions,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {
      events.push('accountChanged:start')
      await new Promise((resolve) => setTimeout(resolve, 15))
      events.push('accountChanged:end')
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  return { agents, state, events, readLimitsCalls, settingsFile, home }
}

async function createProcessHarness(options: {
  def: AgentDefinition
  version: string
  protocolKey?: 'acp' | 'acp-folders' | 'acp-providers'
  addedAgents?: AddedAgent[]
  liveSessions?: () => number
  runProgram?: NonNullable<ConstructorParameters<typeof AgentManager>[0]['runProgram']>
  fetch?: typeof globalThis.fetch
  createConnection: (hooks: ConnectionHooks, launchIndex: number) => AgentConnection
}) {
  const root = await tempFolder(`kettu-batch2-${options.def.id}-`)
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings({ [options.def.id]: { enabled: true } }, options.addedAgents ?? [])
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })

  let launches = 0
  let stops = 0
  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, ctx) => options.createConnection(ctx.hooks, launches),
  }

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: root,
    env,
    diagnostics: new Diagnostics(),
    ...(options.runProgram ? { runProgram: options.runProgram } : {}),
    ...(options.fetch
      ? {
          network: {
            fetchFor: () => options.fetch!,
            routeFor: () => null,
          } as never,
        }
      : {}),
    detect: async () => ({
      state: 'available',
      spec: {
        command: `/usr/local/bin/${options.def.id}`,
        args: [],
        env: {},
        shell: false,
        display: { command: `/usr/local/bin/${options.def.id}`, args: [], env: {} },
      },
      adapter: null,
      cli: {
        path: `/usr/local/bin/${options.def.id}`,
        version: options.version,
        variable: null,
        problem: null,
      },
    }),
    launcher: {
      launch: () => {
        launches++
        let resolveExit!: () => void
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            resolveExit = () => resolve({ code: 0, signal: null })
          },
        )
        const run = {
          pid: 20000 + launches,
          startedAt: Date.now(),
          exited,
          hasExited: false,
          stop: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
            return { code: 0, signal: null }
          },
          kill: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
          },
          transport: { close: () => {} } as never,
        }
        return run
      },
    },
    drivers: {
      acp: driver,
      'acp-folders': driver,
      'acp-providers': driver,
      'opencode-server': driver,
      ...(options.protocolKey ? { [options.protocolKey]: driver } : {}),
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  const accountChangedEvents: string[] = []
  agents.hooks = {
    liveSessions: () => options.liveSessions?.() ?? 0,
    busySessions: () => options.liveSessions?.() ?? 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async (id) => {
      accountChangedEvents.push(id)
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  await agents.list()
  return {
    agents,
    root,
    platform,
    launches: () => launches,
    stops: () => stops,
    accountChangedEvents,
  }
}

describe('Batch 2 harness auth and config sync', () => {
  const managers: AgentManager[] = []
  const track = (m: AgentManager) => {
    managers.push(m)
    return m
  }

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stopAll()
    }
    vi.restoreAllMocks()
  })

  it('syncs Claude Code gateway add/remove via list(), terminalConfigChanged, and non-forced refreshLimits, lifting credentialExpired on change', async () => {
    const h = await createHostedClaudeHarness()
    track(h.agents)
    await h.agents.list()
    await h.agents.refreshAccount('claude-code', { force: true })
    expect(h.agents.status('claude-code').account).toMatchObject({
      kind: 'account',
      email: 'alice@example.com',
    })

    // Mark expired, then externally configure a custom gateway in settings.json:
    // list() alone must switch to gateway and lift credentialExpired.
    h.agents.authRequired('claude-code', { credentialExpired: true })
    expect(h.agents.status('claude-code').credentialExpired).toBe(true)

    await writeFile(
      h.settingsFile,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example.test',
          ANTHROPIC_AUTH_TOKEN: 'tok-gw-1',
        },
      }),
      'utf8',
    )
    await h.agents.list()
    expect(h.agents.status('claude-code').account?.kind).toBe('gateway')
    expect(h.agents.status('claude-code').signIn).toBe('signed-in')
    expect(h.agents.status('claude-code').credentialExpired).toBeUndefined()

    // Removing the gateway from settings.json clears the stale gateway on list() / non-forced
    // refreshLimits() and recovers the underlying official subscription via auth status.
    await writeFile(h.settingsFile, JSON.stringify({ env: {} }), 'utf8')
    await h.agents.refreshLimits('claude-code', { force: false })
    expect(h.agents.status('claude-code').account).toMatchObject({
      kind: 'account',
      email: 'alice@example.com',
    })
    expect(h.agents.status('claude-code').signIn).toBe('signed-in')
  })

  it('awaits accountChanged before Claude readLimits and isolates busy old-account sessions with { fresh: true }', async () => {
    const now = Date.now()
    const freshLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 12,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now,
    }
    const h = await createHostedClaudeHarness({
      initialEmail: 'alice@example.com',
      onReadLimits: async () => [freshLimit],
    })
    track(h.agents)
    await h.agents.list()
    await h.agents.refreshAccount('claude-code', { force: true })

    // 1. Idle session switch: accountChanged must finish BEFORE readLimits starts.
    h.events.length = 0
    h.state.email = 'bob@example.com'
    await h.agents.refreshAccount('claude-code', { force: true })
    const endIdx = h.events.indexOf('accountChanged:end')
    const readIdx = h.events.findIndex((e) => e.startsWith('readLimits:'))
    expect(endIdx).toBeGreaterThan(-1)
    expect(readIdx).toBeGreaterThan(endIdx)
    expect(h.readLimitsCalls.at(-1)).toBeUndefined()

    // 2. Busy session during account switch: runsOnOldAccount blocks stale rate_limit_event and
    // forces connection.readLimits({ fresh: true }) so the busy old session is never queried.
    h.state.liveSessions = 1
    h.state.busySessions = 1
    h.state.email = 'carol@example.com'
    await h.agents.refreshAccount('claude-code', { force: true })
    expect(h.readLimitsCalls.at(-1)).toEqual({ fresh: true })

    // Stale rate_limit_event from the busy Bob turn must be ignored while busy > 0.
    h.agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 99,
      resetsAt: now + 3_600_000,
      state: 'reached',
      observedAt: now + 500,
    })
    expect(h.agents.status('claude-code').limits[0]?.usedPercent).toBe(12)

    // Once the busy turn finishes, sessionsChanged advances runEpoch and new limits apply again.
    h.state.liveSessions = 0
    h.state.busySessions = 0
    h.agents.sessionsChanged('claude-code')
    h.agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 34,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now + 1000,
    })
    expect(h.agents.status('claude-code').limits[0]?.usedPercent).toBe(34)
  })

  it('heals isolated Antigravity same-email renewal after expiry, preserves unchanged expired token, and stops idle process on token deletion', async () => {
    const workDir = path.join(await tempFolder('kettu-agy-own-'), 'work')
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      addedAgents: [
        {
          id: 'antigravity~work',
          name: 'Work',
          configDir: workDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    await writeAgyTokenFile(
      workDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.token-v1',
          refresh_token: '1//refresh-v1',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )

    await h.agents.list()
    await h.agents.ensureReady('antigravity~work')
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').account?.email).toBe('work@example.com')

    // Mark expired while the SAME token file remains on disk -> list() must keep required + expired.
    h.agents.authRequired('antigravity~work', { credentialExpired: true })
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('required')
    expect(h.agents.status('antigravity~work').credentialExpired).toBe(true)
    expect(h.stops()).toBe(0)

    // External re-login rewrites the token file for the SAME email -> list() heals signed-in,
    // clears credentialExpired, and stops the stale idle agy process.
    await writeAgyTokenFile(
      workDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.token-v2-fresh',
          refresh_token: '1//refresh-v2',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').credentialExpired).toBeUndefined()
    expect(h.stops()).toBe(1)

    // Re-launch, then externally delete the token file -> list() flips to required and stops idle agy.
    await h.agents.ensureReady('antigravity~work')
    await rm(antigravityTokenFile(workDir, h.platform), { force: true })
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('required')
    expect(h.agents.status('antigravity~work').account).toBeNull()
    expect(h.stops()).toBe(2)
  })

  it('ignores routine OAuth access-token refresh for isolated Antigravity, preserves plan label on same-email recovery, and resets label on email switch (#14583)', async () => {
    const workDir = path.join(await tempFolder('kettu-agy-refresh-'), 'work')
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      addedAgents: [
        {
          id: 'antigravity~work',
          name: 'Work',
          configDir: workDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    const writeUnified = (payload: Record<string, unknown>) =>
      writeAgyTokenFile(workDir, JSON.stringify(payload), h.platform, AGY_UNIFIED_TOKEN_FILENAME)

    await writeUnified({
      token: {
        access_token: 'ya29.token-v1',
        refresh_token: '1//refresh-stable',
        expiry: '2027-01-01T00:00:00Z',
        expires_in: 3600,
      },
      writer_id: 'w1',
      auth_method: 'oauth-personal',
      id_token_email: 'work@example.com',
      tier_display_name: 'Google AI Pro',
    })

    await h.agents.list()
    // Drain the unawaited startup readSignInMethod fired by ensureReady (agents.ts:2040)
    // before mutating the token file on disk so list() observes each transition directly.
    const usageLimits = (
      h.agents as unknown as {
        usageLimits: { readSignInMethod: (s: Slot) => Promise<string | null> }
      }
    ).usageLimits
    let startupRead: Promise<string | null> = Promise.resolve(null)
    const origReadSignIn = usageLimits.readSignInMethod.bind(usageLimits)
    vi.spyOn(usageLimits, 'readSignInMethod').mockImplementation((s) => {
      startupRead = origReadSignIn(s)
      return startupRead
    })
    await h.agents.ensureReady('antigravity~work')
    await startupRead
    h.accountChangedEvents.length = 0
    const slot = (h.agents as unknown as { slots: Map<string, Slot> }).slots.get(
      'antigravity~work',
    )!
    const epochBefore = slot.accountEpoch
    const initialTier = h.agents.status('antigravity~work').account?.tier
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').account?.label).toBe('Google AI Pro')

    // 1. Routine OAuth access-token refresh (same refresh_token & email, no tier_display_name).
    await writeUnified({
      token: {
        access_token: 'ya29.token-v2-refreshed',
        refresh_token: '1//refresh-stable',
        expiry: '2027-01-01T01:00:00Z',
        expires_in: 3599,
      },
      writer_id: 'w2',
      auth_method: 'oauth-personal',
      id_token_email: 'work@example.com',
    })
    await h.agents.list()
    expect(h.accountChangedEvents).toEqual([])
    expect(h.stops()).toBe(0)
    expect(slot.accountEpoch).toBe(epochBefore)
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').account?.label).toBe('Google AI Pro')

    // 2. Case-only email change alongside another access-token refresh stays on the same account.
    await writeUnified({
      token: {
        access_token: 'ya29.token-v3-refreshed',
        refresh_token: '1//refresh-stable',
        expiry: '2027-01-01T02:00:00Z',
      },
      writer_id: 'w3',
      auth_method: 'oauth-personal',
      id_token_email: 'Work@Example.com',
    })
    await h.agents.list()
    expect(h.accountChangedEvents).toEqual([])
    expect(h.stops()).toBe(0)
    expect(slot.accountEpoch).toBe(epochBefore)
    expect(h.agents.status('antigravity~work').account?.label).toBe('Google AI Pro')

    // 3. Mark expired: unchanged file stays required+expired; rewritten same-email file heals and keeps label.
    h.agents.authRequired('antigravity~work', { credentialExpired: true })
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('required')
    expect(h.agents.status('antigravity~work').credentialExpired).toBe(true)
    expect(h.accountChangedEvents).toEqual([])
    expect(h.stops()).toBe(0)

    await writeUnified({
      token: {
        access_token: 'ya29.token-v4-healed',
        refresh_token: '1//refresh-stable',
        expiry: '2027-01-01T03:00:00Z',
      },
      writer_id: 'w4',
      auth_method: 'oauth-personal',
      id_token_email: 'work@example.com',
    })
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').credentialExpired).toBeUndefined()
    expect(h.accountChangedEvents).toContain('antigravity~work')
    const afterRecoveryEvents = h.accountChangedEvents.length
    expect(h.stops()).toBe(1)
    expect(slot.accountEpoch).toBe(epochBefore + 1)
    expect(h.agents.status('antigravity~work').account?.label).toBe('Google AI Pro')
    expect(h.agents.status('antigravity~work').account?.tier).toBe(initialTier)

    // 4. Same-email new refresh_token re-login triggers accountChanged and preserves label.
    await h.agents.ensureReady('antigravity~work')
    await startupRead
    await writeUnified({
      token: {
        access_token: 'ya29.token-v5-relogin',
        refresh_token: '1//refresh-rotated',
        expiry: '2027-01-01T04:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'work@example.com',
    })
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterRecoveryEvents)
    const afterReloginEvents = h.accountChangedEvents.length
    expect(h.stops()).toBe(2)
    expect(slot.accountEpoch).toBe(epochBefore + 2)
    expect(h.agents.status('antigravity~work').account?.label).toBe('Google AI Pro')

    // 5. Switching to a different email without tier_display_name resets label/tier (no badge leak).
    await h.agents.ensureReady('antigravity~work')
    await startupRead
    await writeUnified({
      token: {
        access_token: 'ya29.token-other',
        refresh_token: '1//refresh-other',
        expiry: '2027-01-01T05:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'other@example.com',
    })
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterReloginEvents)
    expect(h.stops()).toBe(3)
    expect(slot.accountEpoch).toBe(epochBefore + 3)
    expect(h.agents.status('antigravity~work').account?.email).toBe('other@example.com')
    expect(h.agents.status('antigravity~work').account?.label).toBe('')
    expect(h.agents.status('antigravity~work').account?.tier).toBeUndefined()

    // 6. Deleting the token clears stored token digests.
    await rm(antigravityUnifiedTokenFile(workDir, h.platform), { force: true })
    await h.agents.list()
    expect(slot.agyOwnHomeTokenDigests).toBeNull()
  })

  it('distinguishes routine refresh from credential replacement for email-less isolated Antigravity tokens', async () => {
    const opaqueDir = path.join(await tempFolder('kettu-agy-opaque-'), 'opaque')
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      addedAgents: [
        {
          id: 'antigravity~opaque',
          name: 'Opaque',
          configDir: opaqueDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.op-v1',
          refresh_token: '1//opaque-refresh-v1',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await h.agents.list()
    const opaqueLimits = (
      h.agents as unknown as {
        usageLimits: { readSignInMethod: (s: Slot) => Promise<string | null> }
      }
    ).usageLimits
    let opaqueStartupRead: Promise<string | null> = Promise.resolve(null)
    const origOpaqueReadSignIn = opaqueLimits.readSignInMethod.bind(opaqueLimits)
    vi.spyOn(opaqueLimits, 'readSignInMethod').mockImplementation((s) => {
      opaqueStartupRead = origOpaqueReadSignIn(s)
      return opaqueStartupRead
    })
    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    h.accountChangedEvents.length = 0
    const slot = (h.agents as unknown as { slots: Map<string, Slot> }).slots.get(
      'antigravity~opaque',
    )!
    const epochBefore = slot.accountEpoch

    // Same refresh_token, new access_token -> no switch.
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.op-v2',
          refresh_token: '1//opaque-refresh-v1',
          expiry: '2099-01-02T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents).toEqual([])
    expect(h.stops()).toBe(0)
    expect(slot.accountEpoch).toBe(epochBefore)

    // Rotated refresh_token -> triggers accountChanged.
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.op-v3',
          refresh_token: '1//opaque-refresh-v2',
          expiry: '2099-01-03T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents).toContain('antigravity~opaque')
    const afterRotateEvents = h.accountChangedEvents.length
    expect(h.stops()).toBe(1)
    expect(slot.accountEpoch).toBe(epochBefore + 1)

    // Access-token-only file replacement -> triggers accountChanged conservatively.
    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.only-v1',
          expiry: '2099-01-04T00:00:00Z',
        },
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterRotateEvents)
    const afterOnlyV1Events = h.accountChangedEvents.length
    expect(h.stops()).toBe(2)

    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.only-v2',
          expiry: '2099-01-05T00:00:00Z',
        },
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterOnlyV1Events)
    const afterOnlyV2Events = h.accountChangedEvents.length
    expect(h.stops()).toBe(3)
    expect(slot.accountEpoch).toBe(epochBefore + 3)

    // Reverse jump: access-token-only (identityHash=null) -> refresh_token (email-less) triggers switch.
    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.op-back-to-refresh',
          refresh_token: '1//opaque-refresh-v3',
          expiry: '2099-01-06T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterOnlyV2Events)
    const afterJumpToOpaqueEvents = h.accountChangedEvents.length
    expect(h.stops()).toBe(4)
    expect(slot.accountEpoch).toBe(epochBefore + 4)

    // Reverse jump: access-token-only (identityHash=null) -> refresh_token (email-bearing) triggers switch.
    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.only-before-email',
          expiry: '2099-01-07T00:00:00Z',
        },
      }),
    )
    await h.agents.list()
    const afterOnlyV3Events = h.accountChangedEvents.length
    expect(afterOnlyV3Events).toBeGreaterThan(afterJumpToOpaqueEvents)
    expect(h.stops()).toBe(5)
    expect(slot.accountEpoch).toBe(epochBefore + 5)

    await h.agents.ensureReady('antigravity~opaque')
    await opaqueStartupRead
    await writeAgyTokenFile(
      opaqueDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.with-email',
          refresh_token: '1//email-refresh-v1',
          expiry: '2099-01-08T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'newuser@example.com',
      }),
    )
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterOnlyV3Events)
    expect(h.stops()).toBe(6)
    expect(slot.accountEpoch).toBe(epochBefore + 6)
    expect(h.agents.status('antigravity~opaque').account?.email).toBe('newuser@example.com')
  })

  it('clears label, tier, and email when switching to an email-less isolated Antigravity token', async () => {
    const dir = path.join(await tempFolder('kettu-agy-no-leak-'), 'acct')
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      addedAgents: [
        {
          id: 'antigravity~acct',
          name: 'Acct',
          configDir: dir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    const writeUnified = (payload: Record<string, unknown>) =>
      writeAgyTokenFile(dir, JSON.stringify(payload), h.platform, AGY_UNIFIED_TOKEN_FILENAME)

    await writeUnified({
      token: {
        access_token: 'ya29.pro-v1',
        refresh_token: '1//pro-refresh-v1',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'work@example.com',
      user_tier: 'g1-ultra-tier',
      tier_display_name: 'Google AI Ultra',
    })
    await h.agents.list()
    const usageLimits = (
      h.agents as unknown as {
        usageLimits: { readSignInMethod: (s: Slot) => Promise<string | null> }
      }
    ).usageLimits
    let startupRead: Promise<string | null> = Promise.resolve(null)
    const origReadSignIn = usageLimits.readSignInMethod.bind(usageLimits)
    vi.spyOn(usageLimits, 'readSignInMethod').mockImplementation((s) => {
      startupRead = origReadSignIn(s)
      return startupRead
    })
    await h.agents.ensureReady('antigravity~acct')
    await startupRead
    h.accountChangedEvents.length = 0
    const slot = (h.agents as unknown as { slots: Map<string, Slot> }).slots.get(
      'antigravity~acct',
    )!
    const epochBefore = slot.accountEpoch
    expect(h.agents.status('antigravity~acct').account?.label).toBe('Google AI Ultra')
    expect(h.agents.status('antigravity~acct').account?.tier).toBe('20x')
    expect(h.agents.status('antigravity~acct').account?.email).toBe('work@example.com')

    // Email-bearing -> email-less new refresh_token without tier_display_name clears old metadata.
    await writeUnified({
      token: {
        access_token: 'ya29.anon-v1',
        refresh_token: '1//anon-refresh-v1',
        expiry: '2099-01-02T00:00:00Z',
      },
      auth_method: 'oauth-personal',
    })
    await h.agents.list()
    expect(h.accountChangedEvents).toContain('antigravity~acct')
    const afterFirstSwitch = h.accountChangedEvents.length
    expect(h.stops()).toBe(1)
    expect(slot.accountEpoch).toBe(epochBefore + 1)
    expect(h.agents.status('antigravity~acct').account).toEqual({
      kind: 'account',
      label: '',
      email: null,
    })

    // Seed an email-less account with a plan label, then switch to another email-less refresh_token.
    await h.agents.ensureReady('antigravity~acct')
    await startupRead
    await writeUnified({
      token: {
        access_token: 'ya29.anon-labeled',
        refresh_token: '1//anon-refresh-v2',
        expiry: '2099-01-03T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      user_tier: 'g1-ultra-tier',
      tier_display_name: 'Google AI Ultra',
    })
    await h.agents.list()
    const afterLabeledSwitch = h.accountChangedEvents.length
    expect(afterLabeledSwitch).toBeGreaterThan(afterFirstSwitch)
    expect(h.stops()).toBe(2)
    expect(h.agents.status('antigravity~acct').account?.label).toBe('Google AI Ultra')
    expect(h.agents.status('antigravity~acct').account?.tier).toBe('20x')

    await h.agents.ensureReady('antigravity~acct')
    await startupRead
    await writeUnified({
      token: {
        access_token: 'ya29.anon-v3',
        refresh_token: '1//anon-refresh-v3',
        expiry: '2099-01-04T00:00:00Z',
      },
      auth_method: 'oauth-personal',
    })
    await h.agents.list()
    expect(h.accountChangedEvents.length).toBeGreaterThan(afterLabeledSwitch)
    expect(h.stops()).toBe(3)
    expect(slot.accountEpoch).toBe(epochBefore + 3)
    expect(h.agents.status('antigravity~acct').account).toEqual({
      kind: 'account',
      label: '',
      email: null,
    })
  })

  it('heals default Antigravity from required when a fresh local file token appears externally', async () => {
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    h.agents.authRequired('antigravity')
    expect(h.agents.status('antigravity').signIn).toBe('required')

    await writeAgyTokenFile(
      h.root,
      JSON.stringify({
        token: {
          access_token: 'ya29.default-fresh',
          refresh_token: '1//default-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'personal@example.com',
      }),
    )
    await h.agents.list()
    expect(h.agents.status('antigravity').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity').account?.email).toBe('personal@example.com')
  })

  it('deduplicates cold-start Grok _x.ai/auth/info, recycles idle Grok on forced refresh, and reloads cached_token when busy', async () => {
    let liveCount = 0
    let activeEmail: string | null = 'alice@x.ai'
    let authInfoCalls = 0
    let cachedTokenReloads = 0

    const h = await createProcessHarness({
      def: GROK,
      version: '1.0.97',
      liveSessions: () => liveCount,
      createConnection: (_hooks, launchIndex) => {
        // Each Grok process caches the account at startup unless cached_token reloads it.
        let processEmail = activeEmail
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Grok',
            version: '1.0.97',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: { launchIndex },
          }),
          authenticate: async (methodId: string) => {
            if (methodId === 'cached_token') {
              cachedTokenReloads++
              processEmail = activeEmail
            }
          },
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_x.ai/auth/info') {
              authInfoCalls++
              return (
                processEmail ? { methodId: 'grok.com', email: processEmail } : { methodId: null }
              ) as T
            }
            if (method === '_x.ai/billing') {
              return {
                config: {
                  currentPeriod: {
                    type: 'USAGE_PERIOD_TYPE_WEEKLY',
                    start: '2026-12-01T00:00:00Z',
                    end: '2027-01-01T00:00:00Z',
                  },
                  prepaidBalance: { val: 0 },
                  isUnifiedBillingUser: true,
                },
                subscription_tier: processEmail === 'bob@x.ai' ? 'SuperGrok' : 'X Premium',
              } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        } as unknown as AgentConnection
      },
    })
    track(h.agents)

    // Cold-start forced refresh: _x.ai/auth/info must run ONCE (not twice!).
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.launches()).toBe(1)
    expect(authInfoCalls).toBe(1)
    expect(h.agents.status('grok').account?.email).toBe('alice@x.ai')

    // External switch Alice -> Bob while Grok is idle: forced refresh recycles the idle process
    // and picks up Bob without a duplicate auth/info call.
    activeEmail = 'bob@x.ai'
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.launches()).toBe(2)
    expect(authInfoCalls).toBe(2)
    expect(h.agents.status('grok').account?.email).toBe('bob@x.ai')
    expect(h.agents.status('grok').account?.label).toBe('SuperGrok')

    // While a live session is active, forced refresh must NOT stop the process and must reload
    // cached_token even though the running process previously reported authenticated.
    liveCount = 1
    activeEmail = 'carol@x.ai'
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.stops()).toBe(1)
    expect(cachedTokenReloads).toBe(1)
    expect(h.agents.status('grok').account?.email).toBe('carol@x.ai')
  })

  it('heals CodeBuddy external credential rewrite from credentialExpired and stops idle process on external logout', async () => {
    let activeUser: { userId: string; userName: string; userNickname: string } | null = {
      userId: 'u-1',
      userName: 'alice@example.com',
      userNickname: 'Alice',
    }
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            SubscriptionPackageName: 'Pro',
            IsPaidUser: true,
            Packages: [
              {
                PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                CycleTotalCapacity: '1000',
                CycleRemainCapacity: '800',
                CycleUsedCapacity: '200',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const h = await createProcessHarness({
      def: CODEBUDDY,
      version: '2.190.0',
      fetch: fetchSpy as unknown as typeof globalThis.fetch,
      createConnection: () => {
        const snapshot = activeUser
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'CodeBuddy',
            version: '2.190.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_codebuddy.ai/getUserInfo') {
              return (snapshot ? { userInfo: snapshot } : {}) as T
            }
            throw new Error(`unexpected ${method}`)
          },
        } as unknown as AgentConnection
      },
    })
    track(h.agents)

    const authFile = codebuddyCredentialFile({}, h.root, h.platform)
    const markerFile = codebuddyLogoutMarkerFile(authFile)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'cb-token-1',
          domain: 'www.codebuddy.ai',
          expiresAt: Date.now() + 3_600_000,
        },
        account: { uid: 'u-1', nickname: 'Alice' },
      }),
      'utf8',
    )

    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.launches()).toBe(1)
    expect(h.agents.status('codebuddy').signIn).toBe('signed-in')
    expect(h.agents.status('codebuddy').account?.email).toBe('alice@example.com')

    // Mark 401 credentialExpired: unchanged file on disk keeps required + credentialExpired.
    h.agents.authRequired('codebuddy', { credentialExpired: true })
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.agents.status('codebuddy').signIn).toBe('required')
    expect(h.agents.status('codebuddy').credentialExpired).toBe(true)
    expect(h.stops()).toBe(0)

    // External re-login rewrites credential file to Bob -> lifts credentialExpired, stops stale
    // idle codebuddy process, launches fresh one, and reads Bob + limits.
    activeUser = { userId: 'u-2', userName: 'bob@example.com', userNickname: 'Bob' }
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'cb-token-2-fresh',
          domain: 'www.codebuddy.ai',
          expiresAt: Date.now() + 3_600_000,
        },
        account: { uid: 'u-2', nickname: 'Bob' },
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.launches()).toBe(2)
    expect(h.agents.status('codebuddy').signIn).toBe('signed-in')
    expect(h.agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(h.agents.status('codebuddy').account?.email).toBe('bob@example.com')

    // External logout writes .logged-out marker while running -> stops idle process & signs out.
    await writeFile(markerFile, 'logged-out', 'utf8')
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.stops()).toBe(2)
    expect(h.agents.status('codebuddy').signIn).toBe('required')
    expect(h.agents.status('codebuddy').account).toBeNull()
  })

  it('recycles idle Cursor ACP runtime on external account switch and external logout', async () => {
    let about: { userEmail: string | null; subscriptionTier?: string } = {
      userEmail: 'alice@cursor.test',
      subscriptionTier: 'Pro',
    }
    const h = await createProcessHarness({
      def: CURSOR,
      version: '2026.12.15',
      runProgram: async () => ({
        code: 0,
        signal: null,
        output: new TextRing(4096),
        stdout: JSON.stringify(about),
        timedOut: false,
        aborted: false,
      }),
      fetch: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Cursor',
            version: '2026.12.15',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    await h.agents.ensureReady('cursor')
    const usageLimits = (
      h.agents as unknown as {
        usageLimits: { readCursorSignIn(slot: unknown): Promise<unknown> }
        slot(id: string): unknown
      }
    ).usageLimits
    const slot = (h.agents as unknown as { slot(id: string): unknown }).slot('cursor')

    await usageLimits.readCursorSignIn(slot)
    expect(h.agents.status('cursor').account?.email).toBe('alice@cursor.test')
    expect(h.stops()).toBe(0)

    // External switch Alice -> Bob stops idle cursor-agent acp process.
    about = { userEmail: 'bob@cursor.test', subscriptionTier: 'Pro' }
    await usageLimits.readCursorSignIn(slot)
    expect(h.stops()).toBe(1)
    expect(h.agents.status('cursor').account?.email).toBe('bob@cursor.test')

    // Re-launch, then external logout stops idle cursor-agent acp and marks required.
    await h.agents.ensureReady('cursor')
    about = { userEmail: null }
    await usageLimits.readCursorSignIn(slot)
    expect(h.stops()).toBe(2)
    expect(h.agents.status('cursor').signIn).toBe('required')
    expect(h.agents.status('cursor').account).toBeNull()
  })

  it('recycles idle OpenCode runtime, lifts credentialExpired, and detects within-provider account switches', async () => {
    let connectedAccount: { id: string; label: string; active: boolean } = {
      id: 'acct-1',
      label: 'alice@example.com',
      active: true,
    }
    const h = await createProcessHarness({
      def: OPENCODE,
      version: '1.1.0',
      protocolKey: 'acp-folders',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'OpenCode',
            version: '1.1.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    // Stub openCodeClient().providers() to simulate external OpenCode DB auth switches.
    vi.spyOn(
      h.agents as unknown as { openCodeClient(): { providers(): Promise<unknown[]> } },
      'openCodeClient',
    ).mockImplementation(() => ({
      providers: async () => [
        {
          id: 'openai',
          name: 'OpenAI',
          accounts: [
            {
              id: connectedAccount.id,
              label: connectedAccount.label,
              needsAuth: false,
              active: connectedAccount.active,
            },
          ],
          usage: null,
        },
      ],
    }))

    await h.agents.ensureReady('opencode')
    await h.agents.refreshAccount('opencode', { force: true })
    expect(h.agents.status('opencode').signIn).toBe('signed-in')
    expect(h.stops()).toBe(0)

    // Expire credentials, then switch active account inside OpenAI provider externally:
    // forced refresh must lift credentialExpired, mark options dirty, and stop idle opencode runtime.
    h.agents.authRequired('opencode', { credentialExpired: true })
    connectedAccount = { id: 'acct-2', label: 'bob@example.com', active: true }
    await h.agents.refreshAccount('opencode', { force: true })
    expect(h.agents.status('opencode').signIn).toBe('signed-in')
    expect(h.agents.status('opencode').credentialExpired).toBeUndefined()
    expect(h.stops()).toBe(1)
    expect(h.accountChangedEvents).toContain('opencode')
  })

  it('builds accurate auth watch targets for Claude, Antigravity, CodeBuddy, Cursor and keys OpenCode accounts deterministically', () => {
    const claudeDefault = claudeAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'linux',
    })
    expect(claudeDefault).toEqual([
      {
        dir: '/home/dev/.claude',
        names: ['settings.json', 'settings.local.json', '.credentials.json'],
      },
      { dir: '/home/dev', names: ['.claude.json'] },
    ])

    const claudeCustom = claudeAuthWatchTargets({
      env: { CLAUDE_CONFIG_DIR: '/custom/claude' },
      home: '/home/dev',
      platform: 'linux',
    })
    expect(claudeCustom).toEqual([
      {
        dir: '/custom/claude',
        names: ['settings.json', 'settings.local.json', '.credentials.json', '.claude.json'],
      },
    ])

    const agyTargets = antigravityAuthWatchTargets('/home/dev', 'linux')
    expect(agyTargets).toEqual([
      {
        dir: '/home/dev/.gemini/antigravity-cli',
        names: [
          'antigravity-oauth-token-unified',
          AGY_TOKEN_FILENAME,
          'jetski-standalone-oauth-token',
        ],
      },
      {
        dir: '/home/dev/.gemini/antigravity-cli/cache',
        names: ['acp-auth-state.json'],
      },
    ])

    const cbTargets = codebuddyAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'darwin',
    })
    expect(cbTargets[0]?.names).toEqual([
      'Tencent-Cloud.coding-copilot.info',
      'Tencent-Cloud.coding-copilot.info.logged-out',
    ])

    const cursorTargets = cursorAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'darwin',
    })
    expect(cursorTargets).toEqual([
      { dir: '/home/dev/.cursor', names: ['auth.json', 'auth.dpapi'] },
    ])

    const keyA = openCodeConnectedAccountsKey([
      {
        id: 'openai',
        name: 'OpenAI',
        accounts: [{ id: 'a1', label: 'A', needsAuth: false, active: true }],
        usage: null,
      } as never,
    ])
    const keyB = openCodeConnectedAccountsKey([
      {
        id: 'openai',
        name: 'OpenAI',
        accounts: [{ id: 'a2', label: 'B', needsAuth: false, active: true }],
        usage: null,
      } as never,
    ])
    expect(keyA).not.toBe(keyB)
  })
})
