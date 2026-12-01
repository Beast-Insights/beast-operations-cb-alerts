/**
 * Access to the Disputeless Postgres server (separate from lib/db.ts).
 *
 * The DATABASE NAME and the SCHEMA NAMES are not hard-coded. The backend team moves
 * them (public.* in "disputeless"  ->  ingest / merchant / tenant in "disputeless_v2"),
 * so they are DISCOVERED at run time:
 *
 *   1. list every database this login may connect to;
 *   2. in each, find the tables below BY TABLE NAME in any schema, accepting only those
 *      that have every column we need and that we are allowed to read;
 *   3. a database qualifies only if all tables are there; among the qualifying ones the
 *      one with the NEWEST scrape log wins (old copies stay behind after a move, so
 *      "it exists" is not enough).
 *
 * The answer is re-checked every few minutes, and immediately if a query says a
 * table / schema / database is gone. No code or env change is needed for a rename of a
 * database or schema. (A renamed TABLE or COLUMN does need a code change; the error
 * message then says exactly what could not be found.)
 *
 * Env: DISPUTELESS_PGHOST / PGPORT / PGUSER / PGPASSWORD  (required: host, user, password)
 *      DISPUTELESS_PGDATABASE  optional, only used as a first guess to connect to
 *      DISPUTELESS_DB_PIN      optional, FORCE one database (e.g. to ignore a test copy)
 *
 * The scrapper_krupa role has a very small connection limit (3), so the query pool is
 * capped at ONE connection and discovery opens one short-lived connection at a time.
 */
import { Client, Pool, type ClientConfig, type QueryResult, type QueryResultRow } from 'pg'

// ---------------------------------------------------------------- what we need
/** key -> table name and the columns the dashboard reads. Add columns here if a query needs more. */
const REQUIRED = {
  logs: {
    table: 'disputeless_scrapper_logs',
    columns: [
      'id', 'run_id', 'executed_at', 'attempt', 'org_id', 'org_name', 'beast_client_id', 'login_id',
      'processor', 'mid_id', 'processor_mid', 'mid_name', 'status', 'login_outcome', 'login_detail',
      'skip_reason', 'error_message', 'rows_exported', 'duration_seconds',
    ],
  },
  org: { table: 'org', columns: ['id', 'name'] },
  mid: { table: 'mid', columns: ['id', 'mid_number', 'processor_mid', 'descriptor', 'acquirer', 'status'] },
  login: {
    table: 'processor_login',
    columns: ['id', 'portal_url', 'username', 'login_check_outcome', 'login_check_detail', 'login_checked_at'],
  },
  chargeback: { table: 'raw_chargeback', columns: ['mid_id', 'chargeback_date', 'loaded_at'] },
} as const

export type TableKey = keyof typeof REQUIRED
/** Ready-to-use quoted names, e.g. `"ingest"."disputeless_scrapper_logs"`. */
export type Tables = Record<TableKey, string>

export interface DisputelessSource {
  database: string
  tables: Tables
  /** human readable, shown on the pages: "disputeless_v2 (ingest, merchant, tenant)" */
  label: string
}

const RECHECK_MS = 5 * 60_000

// ---------------------------------------------------------------- connection
function baseConfig(database: string): ClientConfig {
  const host = process.env.DISPUTELESS_PGHOST
  const user = process.env.DISPUTELESS_PGUSER
  const password = process.env.DISPUTELESS_PGPASSWORD
  if (!host || !user || !password) {
    throw new Error(
      'Disputeless DB not configured. Set DISPUTELESS_PGHOST / PGUSER / PGPASSWORD ' +
        '(.env.local locally, Project Settings → Environment Variables on Vercel).',
    )
  }
  return {
    host,
    port: Number(process.env.DISPUTELESS_PGPORT ?? 5432),
    user,
    password,
    database,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
    query_timeout: 30000,
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const codeOf = (err: unknown) => (err as { code?: string }).code
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
const isTooMany = (err: unknown) => codeOf(err) === '53300' || messageOf(err).includes('too many connections')

/** Run `fn` on a short-lived connection to one database; waits if the role is out of connections. */
async function withClient<T>(database: string, fn: (c: Client) => Promise<T>, retries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    const client = new Client(baseConfig(database))
    try {
      await client.connect()
      return await fn(client)
    } catch (err) {
      if (isTooMany(err) && i < retries - 1) {
        await sleep((i + 1) * 1500)
        continue
      }
      throw err
    } finally {
      await client.end().catch(() => {})
    }
  }
}

// ---------------------------------------------------------------- discovery
const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`

interface Candidate {
  database: string
  schemas: Record<TableKey, string>
  newestLog: number // epoch ms, 0 = empty table
}

/** Tables with the right name AND every needed column readable by this role, in any schema. */
async function findTable(c: Client, key: TableKey): Promise<string[]> {
  const { table, columns } = REQUIRED[key]
  const res = await c.query<{ schema: string }>(
    `SELECT n.nspname AS schema
       FROM pg_class r
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE r.relname = $1
        AND r.relkind IN ('r', 'p', 'v', 'm')
        AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND has_schema_privilege(n.oid, 'USAGE')
        AND (SELECT count(*) FROM pg_attribute a
              WHERE a.attrelid = r.oid AND NOT a.attisdropped AND a.attname = ANY($2::text[])
                AND has_column_privilege(r.oid, a.attnum, 'SELECT')) = $3
      ORDER BY (r.relkind IN ('r', 'p')) DESC,        -- real tables before views
               (n.nspname = 'public') ASC,           -- a moved copy beats the old "public" one
               n.nspname`,
    [table, [...columns], columns.length],
  )
  return res.rows.map((r) => r.schema)
}

/** null = this database does not contain what we need. */
async function inspect(database: string): Promise<Candidate | null> {
  return withClient(database, async (c) => {
    // logs first: most databases don't have it, so we can stop early
    const logSchemas = await findTable(c, 'logs')
    if (!logSchemas.length) return null

    let logSchema = logSchemas[0]
    let newestLog = -1
    for (const s of logSchemas) {
      const r = await c.query<{ t: Date | null }>(
        `SELECT max(executed_at) AS t FROM ${quoteIdent(s)}.${quoteIdent(REQUIRED.logs.table)}`,
      )
      const t = r.rows[0]?.t ? new Date(r.rows[0].t).getTime() : 0
      if (t > newestLog) {
        newestLog = t
        logSchema = s
      }
    }

    const schemas = { logs: logSchema } as Record<TableKey, string>
    for (const key of Object.keys(REQUIRED) as TableKey[]) {
      if (key === 'logs') continue
      const found = await findTable(c, key)
      if (!found.length) return null
      schemas[key] = found[0]
    }
    return { database, schemas, newestLog }
  })
}

async function listDatabases(): Promise<string[]> {
  const sql = `SELECT datname FROM pg_database
                WHERE datallowconn AND NOT datistemplate AND datname NOT LIKE 'azure\\_%'
                  AND has_database_privilege(datname, 'CONNECT')`
  const guesses = Array.from(
    new Set(['postgres', process.env.DISPUTELESS_PGDATABASE, 'disputeless'].filter(Boolean) as string[]),
  )
  let lastError: unknown
  for (const guess of guesses) {
    try {
      return await withClient(guess, async (c) => (await c.query<{ datname: string }>(sql)).rows.map((r) => r.datname))
    } catch (err) {
      lastError = err
    }
  }
  throw lastError
}

async function discover(): Promise<DisputelessSource> {
  const pin = process.env.DISPUTELESS_DB_PIN?.trim()
  const databases = pin ? [pin] : await listDatabases()

  const candidates: Candidate[] = []
  for (const database of databases) {
    try {
      const found = await inspect(database)
      if (found) candidates.push(found)
    } catch (err) {
      // "not allowed" / "no longer exists" are fine: that database is simply not ours.
      if (['42501', '28000', '3D000'].includes(codeOf(err) ?? '')) continue
      // Anything else (timeout, out of connections): do NOT guess. Skipping the real
      // database here could silently show stale data from an old copy.
      throw new Error(`Could not check Disputeless database "${database}": ${messageOf(err)}`)
    }
  }
  if (!candidates.length) {
    const wanted = Object.values(REQUIRED).map((r) => r.table).join(', ')
    throw new Error(
      `No readable Disputeless database found. Looked in [${databases.join(', ')}] for tables ${wanted} ` +
        '(any schema) with the expected columns. A table or column was probably renamed, or read access is missing.',
    )
  }

  candidates.sort((a, b) => b.newestLog - a.newestLog)
  const best = candidates[0]
  const tables = Object.fromEntries(
    (Object.keys(REQUIRED) as TableKey[]).map((k) => [k, `${quoteIdent(best.schemas[k])}.${quoteIdent(REQUIRED[k].table)}`]),
  ) as Tables
  const schemaList = Array.from(new Set(Object.values(best.schemas))).sort().join(', ')
  return { database: best.database, tables, label: `${best.database} (${schemaList})` }
}

// ---------------------------------------------------------------- cached source + pool
interface State {
  source?: DisputelessSource
  checkedAt: number
  pending?: Promise<DisputelessSource>
  pool?: { database: string; pool: Pool }
}
const g = globalThis as unknown as { disputeless?: State }
const state: State = (g.disputeless ??= { checkedAt: 0 })

export async function getDisputelessSource(force = false): Promise<DisputelessSource> {
  if (!force && state.source && Date.now() - state.checkedAt < RECHECK_MS) return state.source
  state.pending ??= discover()
    .then((source) => {
      if (state.source?.label !== source.label) console.log(`[disputeless] reading from ${source.label}`)
      state.source = source
      state.checkedAt = Date.now()
      return source
    })
    .catch((err) => {
      // a periodic re-check that fails keeps the last good answer and tries again soon
      if (!force && state.source) {
        console.warn('[disputeless] re-check failed, keeping current source:', messageOf(err))
        state.checkedAt = Date.now() - RECHECK_MS + 30_000
        return state.source
      }
      throw err
    })
    .finally(() => {
      state.pending = undefined
    })
  return state.pending
}

function poolFor(database: string): Pool {
  if (state.pool?.database === database) return state.pool.pool
  void state.pool?.pool.end().catch(() => {})
  const pool = new Pool({ ...baseConfig(database), max: 1, idleTimeoutMillis: 3000, allowExitOnIdle: true })
  pool.on('error', (err) => console.error('Disputeless pool error:', err.message))
  state.pool = { database, pool }
  return pool
}

/** "the thing you asked for is not there (any more)": database / schema / table / column / permission. */
const MOVED = new Set(['3D000', '3F000', '42P01', '42703', '42501'])

/**
 * Run a query. Pass a function that builds the SQL from the discovered table names:
 *     disputelessQuery((t) => `SELECT ... FROM ${t.logs}`)
 * Retries on "too many connections", and re-discovers once if the tables have moved.
 */
export async function disputelessQuery<R extends QueryResultRow = QueryResultRow>(
  sql: (t: Tables) => string,
  retries = 4,
): Promise<QueryResult<R>> {
  let rediscovered = false
  let source = await getDisputelessSource()
  for (let i = 0; ; i++) {
    try {
      return await poolFor(source.database).query<R>(sql(source.tables))
    } catch (err) {
      if (!rediscovered && (MOVED.has(codeOf(err) ?? '') || messageOf(err).includes('after calling end'))) {
        rediscovered = true
        source = await getDisputelessSource(true)
        continue
      }
      if (isTooMany(err) && i < retries - 1) {
        await sleep((i + 1) * 1500)
        continue
      }
      throw err
    }
  }
}
