import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg, { type PoolClient, type QueryResultRow } from "pg";

const { Client, Pool } = pg;

export type Database = pg.Pool;
export type Transaction = PoolClient;

export interface DatabaseOptions {
  /** Most connections this process opens. */
  poolMax?: number;
  /** Longest wait for a free connection or a new one. */
  connectTimeoutMs?: number;
  /** Longest a single statement may run, on the server. 0 = no limit, for this and the next two. */
  statementTimeoutMs?: number;
  /** Longest a statement may wait for a lock. */
  lockTimeoutMs?: number;
  /** Longest a transaction may sit idle before PostgreSQL ends the session and frees its locks. */
  idleTransactionTimeoutMs?: number;
}

export function createDatabase(connectionString: string, options: DatabaseOptions = {}): Database {
  const statementTimeoutMs = options.statementTimeoutMs ?? 30_000;
  const pool = new Pool({
    connectionString,
    max: options.poolMax ?? 10,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
    statement_timeout: statementTimeoutMs,
    lock_timeout: options.lockTimeoutMs ?? 10_000,
    idle_in_transaction_session_timeout: options.idleTransactionTimeoutMs ?? 60_000,
    // The server cannot report its own timeout across a network partition, so the client gives up
    // as well, a little later.
    ...(statementTimeoutMs > 0 ? { query_timeout: statementTimeoutMs + 5_000 } : {}),
    keepAlive: true,
  });
  // Without a listener, a connection that PostgreSQL drops ends the process. The pool reports the
  // idle ones. One that a transaction has checked out reports for itself, between two queries.
  pool.on("error", (error) => {
    console.error("PostgreSQL idle client error", error.message);
  });
  pool.on("connect", (client) => {
    client.on("error", (error) => {
      console.error("PostgreSQL connection lost", error.message);
    });
  });
  return pool;
}

export async function withTransaction<T>(
  database: Database,
  work: (transaction: Transaction) => Promise<T>,
  begin = "BEGIN",
): Promise<T> {
  const client = await database.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // A connection that cannot roll back must not be returned to the pool.
      releaseError = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

/**
 * A transaction that can reach one environment's rows and no others: PostgreSQL enforces it, whatever
 * the queries say (migration 0022). Both settings end with the transaction.
 */
export async function withTenantTransaction<T>(
  database: Database,
  environmentId: string,
  work: (transaction: Transaction) => Promise<T>,
): Promise<T> {
  // SET takes no parameters. One round trip instead of three is worth writing the id into the text.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(environmentId)) throw new Error("Invalid environment id");
  return withTransaction(database, work,
    `BEGIN; SET LOCAL ROLE agentflow_tenant; SET LOCAL agentflow.environment_id = '${environmentId}'`);
}

export async function one<T extends QueryResultRow>(
  client: Pick<Database, "query"> | Pick<Transaction, "query">,
  text: string,
  values: unknown[] = [],
): Promise<T> {
  const result = await client.query<T>(text, values);
  if (result.rows.length !== 1) {
    throw new Error(`Expected exactly one row, received ${result.rows.length}`);
  }
  return result.rows[0] as T;
}

export async function migrate(database: Database): Promise<void> {
  // A connection of its own, without the pool's limits: building an index on a large table, or
  // waiting for another process to finish migrating, may take longer than any request should.
  const client = new Client({ connectionString: database.options.connectionString });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [1_017_041]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS agentflow_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
    const migrations = (await readdir(migrationDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    for (const name of migrations) {
      const existing = await client.query(
        "SELECT 1 FROM agentflow_migrations WHERE name = $1",
        [name],
      );
      if (existing.rowCount !== 0) continue;

      const sql = await readFile(`${migrationDirectory}/${name}`, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO agentflow_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    // Ending the session also releases the advisory lock.
    await client.end().catch(() => undefined);
  }
}
