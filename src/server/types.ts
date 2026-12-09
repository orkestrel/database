import type { DriverInterface, TableSchema, VersionedDriverInterface } from '@src/core'
import type {
	SQLiteDatabaseInterface,
	SQLiteStatementInterface,
	SQLiteValue,
} from '@orkestrel/sqlite'

// The server surface's type domain — the compiled-SQL contract shared between
// the pure `compilers.ts` (`QueryInput` → SQL) and `SQLiteDriver`. SQL is a
// Node-backend concept, so it lives here rather than in `core`; core stays
// host-independent and never speaks SQL.

/**
 * Represents a parameterized SQL fragment or statement plus its bind values. The
 * `@orkestrel/database/server` entry point exports this type.
 *
 * @remarks
 * Produced by the pure SQL compilers (`compilers.ts`) that turn a core
 * `QueryInput` (or a table definition) into SQL text with `?` placeholders, and
 * consumed by the SQLite driver, which runs `sql` with `parameters` bound in
 * order — no further assembly. Keeping `sql` and `parameters` together prevents
 * the two from drifting apart across compile and execute.
 */
export interface CompiledSQL {
	readonly sql: string
	readonly parameters: readonly SQLiteValue[]
}

/**
 * Configures {@link import('./factories.js').createSQLiteDriver}. The
 * `@orkestrel/database/server` entry point exports this type.
 *
 * @remarks
 * Threaded into the underlying `@orkestrel/sqlite` wrapper's connection.
 * `path` is the required database file path (pass `':memory:'` explicitly for memory); `readonly`
 * opens the connection read-only (a write then fails as a typed `DRIVER`
 * {@link DatabaseError}); `timeout` is the busy-timeout in milliseconds before
 * a locked database fails `BUSY`, 0 when omitted: set it only when another process or a
 * worker thread opens the file, because the wait blocks the calling thread; `references`
 * enables or disables foreign-key constraint enforcement, while omission retains the
 * upstream default. A writable file opens under `journal_mode = WAL` unless `pragmas` names
 * `journal_mode`. `pragmas` is an ordered record of PRAGMA name to value, applied through
 * the wrapper's `pragma()` after the WAL default, in insertion order (for example
 * `{ synchronous: 'FULL' }`). Each name must pass `isPragmaName` and be one of
 * `PRAGMA_NAMES`, and each value must pass `isPragmaValue`, a 32-bit signed integer or a
 * bare keyword; anything else throws `VALIDATION`. Core rows are number-typed — this driver
 * never surfaces a `bigint`, so a stored integer beyond
 * `Number.MAX_SAFE_INTEGER` reads back imprecisely (the wrapper's own
 * `bigints` option is not exposed here).
 */
export interface SQLiteDriverOptions {
	readonly path: string
	readonly readonly?: boolean
	readonly timeout?: number
	readonly references?: boolean
	readonly pragmas?: Readonly<Record<string, string | number>>
}

/**
 * Represents the SQLite driver: the storage contract plus a read of one connection pragma.
 *
 * @remarks
 * `createSQLiteDriver` returns it. The `pragma` method is a root member: the scoped capability
 * a transaction passes does not declare it.
 *
 * @example
 * ```ts
 * import type { SQLiteDriverInterface } from '@orkestrel/database/server'
 * import { createSQLiteDriver } from '@orkestrel/database/server'
 *
 * const driver: SQLiteDriverInterface = createSQLiteDriver({ path: ':memory:' })
 * await driver.open([])
 * driver.pragma('journal_mode') // 'memory'
 * ```
 */
export interface SQLiteDriverInterface extends DriverInterface {
	/**
	 * Runs `PRAGMA name` with no value and returns the first value the engine answers.
	 *
	 * @remarks
	 * A name the engine treats as an action runs that action. The name must pass
	 * `isPragmaName` from `@orkestrel/sqlite`; a malformed name raises `VALIDATION` ahead of
	 * any SQL, and a call while a transaction is active raises `CONFLICT`.
	 *
	 * @param name - The pragma name
	 * @returns The first value of the engine's answer, or `undefined` when it answers no row
	 *
	 * @example
	 * ```ts
	 * import { createSQLiteDriver } from '@orkestrel/database/server'
	 *
	 * const driver = createSQLiteDriver({ path: ':memory:', pragmas: { synchronous: 'OFF' } })
	 * await driver.open([])
	 * driver.pragma('synchronous') // 0
	 * ```
	 */
	pragma(name: string): SQLiteValue | undefined
}

/**
 * Represents one open SQLite connection of the SQLite driver and the prepared statements it
 * reuses.
 *
 * @remarks
 * `database` is the wrapper connection, for work the statement cache does not serve: a
 * transaction, a pragma, a statement with no result, and an `iterate` stream. `prepare` returns
 * the cached statement for a SQL text, preparing and caching it on a miss, and evicts the least
 * recently used statement past the cache bound.
 *
 * @example
 * ```ts
 * import type { SQLiteConnectionInterface } from '@orkestrel/database/server'
 *
 * declare const connection: SQLiteConnectionInterface
 * connection.prepare('SELECT 1 AS one') === connection.prepare('SELECT 1 AS one') // true
 * ```
 */
export interface SQLiteConnectionInterface {
	readonly database: SQLiteDatabaseInterface
	/**
	 * Returns the cached statement for a SQL text, preparing and caching it on a miss.
	 *
	 * @param sql - The statement text
	 * @returns The prepared statement
	 */
	prepare(sql: string): SQLiteStatementInterface
}

/**
 * Represents the candidate schema and table identities of one SQLite transaction.
 *
 * @remarks
 * `schema` maps each table name to its candidate schema and `identities` maps each table name to
 * the identity object its handle holds. `project` replaces both with the transaction's
 * projected state.
 *
 * @example
 * ```ts
 * import type { SQLiteTransactionInterface } from '@orkestrel/database/server'
 *
 * declare const transaction: SQLiteTransactionInterface
 * transaction.project([], new Map())
 * transaction.schema.size // 0
 * ```
 */
export interface SQLiteTransactionInterface {
	readonly schema: ReadonlyMap<string, TableSchema>
	readonly identities: ReadonlyMap<string, object>
	/**
	 * Replaces the candidate schema and identities with the transaction's projected state.
	 *
	 * @param schema - The projected tables
	 * @param identities - The projected table identities
	 */
	project(schema: readonly TableSchema[], identities: ReadonlyMap<string, object>): void
}

/**
 * Represents the isolated memory store and schema of one JSON transaction.
 *
 * @remarks
 * `memory` is the candidate store the transaction works on and throws `CONFLICT` once `stop` has
 * settled the transaction. `schema` lists the candidate tables and `identities` maps each table
 * name to the identity object its handle holds. `project` replaces both with the transaction's
 * projected state.
 *
 * @example
 * ```ts
 * import type { JSONTransactionInterface } from '@orkestrel/database/server'
 *
 * declare const transaction: JSONTransactionInterface
 * transaction.stop()
 * // transaction.memory throws CONFLICT after settlement.
 * ```
 */
export interface JSONTransactionInterface {
	readonly memory: VersionedDriverInterface
	readonly schema: readonly TableSchema[]
	readonly identities: ReadonlyMap<string, object>
	/**
	 * Replaces the candidate schema and identities with the transaction's projected state.
	 *
	 * @param schema - The projected tables
	 * @param identities - The projected table identities
	 */
	project(schema: readonly TableSchema[], identities: ReadonlyMap<string, object>): void
	/**
	 * Settles the transaction and releases its memory store.
	 */
	stop(): void
}

/**
 * Options for one JSON transaction.
 *
 * @remarks
 * `schema` lists the candidate tables and `identities` maps each table name to the identity
 * object its handle holds.
 */
export interface JSONTransactionOptions {
	readonly schema: readonly TableSchema[]
	readonly identities: ReadonlyMap<string, object>
}

/**
 * Options for one SQLite transaction.
 *
 * @remarks
 * `schema` maps each table name to its candidate schema and `identities` maps each table name to
 * the identity object its handle holds.
 */
export interface SQLiteTransactionOptions {
	readonly schema: ReadonlyMap<string, TableSchema>
	readonly identities: ReadonlyMap<string, object>
}
