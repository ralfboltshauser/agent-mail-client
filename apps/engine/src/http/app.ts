import { existsSync, statfsSync } from 'node:fs'
import { type RequestLogEnv, requestLogging } from '@amc/observability/hono'
import type { Health, Me, PublicHealth, Scope } from '@amc/protocol'
import {
  hasScope,
  MAX_DRAFT_ATTACHMENT_BYTES,
  MCP_CLI_AGENT_PATH,
  MCP_CLI_OWNER_PATH,
  PairRequest,
} from '@amc/protocol'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { type Handler, Hono, type MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import {
  authenticate,
  invalidTokenMessage,
  type Principal,
  redeemPairingCode,
} from '../auth/tokens.ts'
import { type Config, databasePath, listensOnLoopback } from '../config.ts'
import { latestBackup } from '../db/backups.ts'
import { type Db, fileSize, schemaVersion } from '../db/database.ts'
import { EngineDiagnostics } from '../db/diagnostics.ts'
import { createLogger, type Logger } from '../log.ts'
import { BucketError } from '../mail/bucket-catalog.ts'
import { DraftError } from '../mail/drafts.ts'
import type { Mutations } from '../mail/mutations.ts'
import type { Outbox } from '../mail/outbox.ts'
import { assertOwner, SenderError } from '../mail/senders/actions.ts'
import { filterActions } from '../mail/triage/filtering.ts'
import { buildMcpServer } from '../mcp/server.ts'
import { VERSION } from '../version.ts'
import { agentActionRoutes } from './agent-actions.ts'
import { bucketRoutes } from './buckets.ts'
import { composeRoutes } from './compose.ts'
import { composerLinkRoutes } from './composer-link.ts'
import { diagnosticsRoutes } from './diagnostics.ts'
import { filteredRoutes } from './filtered.ts'
import { readJson } from './json.ts'
import { type MailDeps, mailRoutes } from './mail.ts'
import { mailLinkRoutes } from './mail-link.ts'
import { mutationRoutes } from './mutations.ts'
import { type OwnerActionHandler, ownerActionRoutes, senderRoutes } from './senders.ts'
import { syncRoutes } from './sync.ts'
import { tokenRoutes } from './tokens.ts'
import { triageHistoryRoutes } from './triage-history.ts'
import { triageLeaseRoutes } from './triage-lease.ts'

export interface AppEnv {
  Variables: RequestLogEnv['Variables'] & { principal: Principal }
}

export interface AppDeps {
  db: Db
  config: Config
  log?: Logger
  logRoutes?: Set<string>
  diagnostics?: EngineDiagnostics
  startedAt?: number
  shutdownSignal?: AbortSignal
  mail?: MailDeps
  mutations?: Mutations
  outbox?: Outbox
  composerScript?: () => Promise<string>
  smartInbox?: {
    avatars?: Hono<AppEnv>
    triage?: Hono<AppEnv>
    ownerActions?: Readonly<Record<string, OwnerActionHandler>>
  }
}

export function createApp({
  db,
  config,
  log,
  logRoutes = new Set(),
  diagnostics = new EngineDiagnostics(),
  startedAt = Date.now(),
  shutdownSignal,
  mail,
  mutations,
  outbox,
  composerScript,
  smartInbox,
}: AppDeps) {
  const app = new Hono<AppEnv>()

  const routes = logRoutes
  routes.add('unmatched')
  const requestLog = log ?? createLogger(config.logLevel, routes)
  // The production logger uses this exact allowlist, populated after mounting.
  app.use(
    '*',
    requestLogging<AppEnv>(
      requestLog,
      new Set(['/health', '/v1/health', '/v1/sync/state', '/v1/sync/changes']),
    ),
  )

  app.onError((error, c) => {
    if (error instanceof BucketError)
      return c.json(
        { error: error.code, message: error.message, revision: error.revision },
        error.status,
      )
    if (error instanceof SenderError)
      return c.json({ error: 'sender', message: error.message }, error.status)
    if (error instanceof DraftError)
      return c.json({ error: 'draft', message: error.message }, error.status)
    if (error instanceof HTTPException) {
      return c.json({ error: error.message || 'error', message: error.message }, error.status)
    }
    return c.json({ error: 'internal', message: 'Something went wrong in the Engine' }, 500)
  })

  // Requests through `tailscale serve` carry the tailnet login; refuse anyone not allowed.
  app.use('*', async (c, next) => {
    const login = listensOnLoopback(config) ? c.req.header('Tailscale-User-Login') : undefined
    if (login !== undefined && config.allowedTailscaleLogins.length > 0) {
      if (!config.allowedTailscaleLogins.includes(login)) {
        return c.json({ error: 'forbidden', message: 'This tailnet login may not use AMC' }, 403)
      }
    }
    await next()
  })

  app.route('/', mailLinkRoutes())
  app.get('/health', (c) => c.json({ ok: true, version: VERSION } satisfies PublicHealth))

  app.post('/v1/auth/pair', async (c) => {
    const parsed = PairRequest.safeParse(await readJson(c.req))
    if (!parsed.success)
      return c.json({ error: 'bad_request', message: 'Expected code and deviceName' }, 400)
    const issued = redeemPairingCode(db, parsed.data.code, parsed.data.deviceName)
    if (!issued) {
      requestLog.log('warn', 'auth.pairing', { accepted: false }, { requestId: c.get('requestId') })
      return c.json(
        { error: 'invalid_code', message: 'Unknown, used or expired pairing code' },
        401,
      )
    }
    requestLog.log('info', 'auth.pairing', { accepted: true }, { requestId: c.get('requestId') })
    return c.json({ token: issued.secret, kind: issued.kind, scopes: issued.scopes })
  })

  const v1 = new Hono<AppEnv>()
  v1.use('/diagnostics', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })
  v1.use('*', requireAuth(db))
  v1.use('*', async (c, next) => {
    const principal = c.get('principal')
    if (principal.kind === 'composer' || principal.threadId)
      return c.json({ error: 'forbidden', message: 'This token cannot use the mail API' }, 403)
    await next()
  })

  v1.get('/me', (c) => {
    const p = c.get('principal')
    return c.json({
      tokenId: p.tokenId,
      kind: p.kind,
      name: p.name,
      scopes: p.scopes,
      features: config.features,
    } satisfies Me)
  })

  v1.get('/health', requireScope('read'), (c) => {
    if (c.get('principal').accountId)
      return c.json(
        { error: 'forbidden', message: 'This token cannot view Engine-wide health' },
        403,
      )
    const dbPath = databasePath(config)
    const now = Date.now()
    const accounts = db
      .prepare(
        'SELECT id, kind, address, status, last_sync_at, last_error FROM account ORDER BY address',
      )
      .all() as {
      id: string
      kind: 'gmail' | 'imap'
      address: string
      status: NonNullable<Health['accounts']>[number]['status']
      last_sync_at: number | null
      last_error: string | null
    }[]
    const pending = db
      .prepare("SELECT count(*) AS depth FROM mutation WHERE status = 'pending'")
      .get()
    const unsent = db
      .prepare("SELECT count(*) AS depth FROM outbox WHERE status IN ('queued', 'dispatching')")
      .get()
    const disks = new Set([config.dataDir, config.blobDir])
    if (existsSync(config.backupDir)) disks.add(config.backupDir)
    const health: Health = {
      ok: true,
      version: VERSION,
      uptimeSeconds: Math.round((now - startedAt) / 1000),
      schemaVersion: schemaVersion(db),
      database: { path: dbPath, bytes: fileSize(dbPath) + fileSize(`${dbPath}-wal`) },
      lastBackup: latestBackup(config.backupDir),
      gmailPubSub: mail?.sync.gmailPubSubHealth(),
      accounts: accounts.map(({ id, kind, address, status, last_sync_at, last_error }) => ({
        address,
        status,
        syncLagSeconds: last_sync_at === null ? null : Math.max(0, (now - last_sync_at) / 1000),
        lastError: last_error,
        gmailPush: kind === 'gmail' ? mail?.sync.gmailPushHealth(id) : undefined,
      })),
      outboxDepth: Number(unsent?.depth),
      mutationQueueDepth: Number(pending?.depth),
      disks: [...disks].map((path) => {
        const s = statfsSync(path)
        return { path, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }
      }),
    }
    return c.json(health)
  })

  v1.route('/', diagnosticsRoutes(db, diagnostics))
  v1.route('/', tokenRoutes(db))
  v1.route('/triage/lease', triageLeaseRoutes(db))
  v1.route('/triage/events', triageHistoryRoutes(db))
  if (mutations) {
    v1.route('/', mutationRoutes(mutations))
    v1.route('/', agentActionRoutes(db, mutations))
    if (mail) {
      v1.route('/senders', senderRoutes(mail.store, mutations))
      v1.route('/filtered', filteredRoutes(mail.store, mutations))
      v1.route(
        '/owner-actions',
        ownerActionRoutes(mail.store, mutations, {
          ...smartInbox?.ownerActions,
          ...filterActions(mail.store, () => mutations.kick()),
        }),
      )
    }
  }
  const smartInboxOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
    assertOwner(db, c.get('principal'))
    await next()
  }
  v1.use('/sender-avatars/*', smartInboxOwner)
  v1.use('/triage/queue', smartInboxOwner)
  v1.route(
    '/sender-avatars',
    smartInbox?.avatars ??
      new Hono<AppEnv>()
        .post('/resolve', (c) => c.json({ error: 'not_implemented' }, 501))
        .get('/:digest', (c) => c.json({ error: 'not_implemented' }, 501)),
  )
  v1.route(
    '/triage',
    smartInbox?.triage ??
      new Hono<AppEnv>().get('/queue', (c) => c.json({ error: 'not_implemented' }, 501)),
  )
  if (mail) {
    app.route('/compose', composerLinkRoutes(db, mail.drafts, config, composerScript))
    if (outbox)
      v1.route(
        '/compose',
        composeRoutes(mail, outbox, listensOnLoopback(config) ? config.composerOrigin : undefined),
      )
    v1.route('/', mailRoutes(mail))
    v1.route('/', bucketRoutes(mail.store))
    v1.route('/', syncRoutes(mail, mutations, shutdownSignal, requestLog))

    // MCP over Streamable HTTP, stateless: one server per request, built from the token's scopes.
    const mcp: Handler<AppEnv> = async (c) => {
      const principal = c.get('principal')
      if (principal.kind === 'composer') return c.json({ error: 'forbidden' }, 403)
      if (c.req.path === MCP_CLI_AGENT_PATH && principal.kind !== 'agent')
        return c.json({ error: 'forbidden' }, 403)
      if (
        c.req.path === MCP_CLI_OWNER_PATH &&
        principal.kind !== 'cli' &&
        principal.kind !== 'desktop'
      )
        return c.json({ error: 'forbidden' }, 403)
      const server = buildMcpServer(principal, {
        db,
        store: mail.store,
        queries: mail.queries,
        drafts: mail.drafts,
        mutations,
        ownerBucketManagement: c.req.path === MCP_CLI_OWNER_PATH,
      })
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        // Draft uploads base64-encode the file inside a JSON-RPC envelope.
        ...(hasScope(principal.scopes, 'draft') && !principal.threadId
          ? { maxRequestBodySize: (MAX_DRAFT_ATTACHMENT_BYTES * 4) / 3 + 4096 }
          : {}),
      })
      await server.connect(transport)
      return transport.handleRequest(c.req.raw)
    }
    app.all('/mcp', requireAuth(db), mcp)
    app.all(MCP_CLI_AGENT_PATH, requireAuth(db), mcp)
    app.all(MCP_CLI_OWNER_PATH, requireAuth(db), mcp)
  }
  app.route('/v1', v1)
  for (const route of app.routes) routes.add(route.path)
  app.notFound((c) => c.json({ error: 'not_found', message: 'No such route' }, 404))
  return app
}

export function requireAuth(db: Db): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header('Authorization') ?? ''
    const secret = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const principal = secret ? authenticate(db, secret) : null
    if (!principal) {
      return c.json({ error: 'unauthorized', message: invalidTokenMessage(db, secret) }, 401)
    }
    c.set('principal', principal)
    await next()
  }
}

export function requireScope(scope: Scope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!hasScope(c.get('principal').scopes, scope)) {
      return c.json({ error: 'forbidden', message: `This token lacks the ${scope} scope` }, 403)
    }
    await next()
  }
}

export const requireOwnerAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { kind, scopes, accountId } = c.get('principal')
  if (accountId || (kind !== 'desktop' && kind !== 'cli') || !hasScope(scopes, 'admin'))
    return c.json(
      { error: 'forbidden', message: 'This action requires a paired owner Client' },
      403,
    )
  await next()
}
