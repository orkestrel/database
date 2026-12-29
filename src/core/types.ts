import type {
	ContractInterface,
	ContractShape,
	FieldPath,
	Infer,
	JSONSchema,
	Result,
} from '@orkestrel/contract'
import type { EmitterErrorHandler, EmitterHooks, EmitterInterface } from '@orkestrel/emitter'

// The cross-environment database surface — one ergonomic, typed API over a
// minimal storage `Driver` that an in-memory map, IndexedDB, or SQLite can each
// satisfy. The unifying idea: a table *is* a contract. A database's `tables` map
// pairs each name with its columns (a `column → ContractShape` map, the shape DSL
// in `../contracts`), which the database wraps in an `objectShape` for you; each
// table is typed by `Infer` of its columns, with whole-row admission, JSON-Schema
// introspection, and seed generation all flowing from that one declaration.
// `import` / `export` move whole schemas between databases and environments.
// Types are the source of truth: implementation and tests conform to this file.

// === Primitives

/**
 * Represents a primary key — the value identifying a row within its table.
 *
 * @remarks
 * `string | number` is the intersection of what IndexedDB key ranges and SQL
 * primary keys both express without coercion. The default generated key is a
 * UUID string; configure a custom generator for numeric primary keys.
 */
export type Key = string | number

/**
 * Represents a key-generating function.
 *
 * @remarks
 * Supplied through {@link DatabaseOptions.generator} as an authoritative
 * override when an application needs a non-UUID key or controlled generation.
 * When omitted, a keyless write uses the global `crypto.randomUUID()`. Numeric
 * primary keys therefore require a custom generator.
 */
export type KeyFunction = () => Key

/** Represents a value that is not an object and not a function: `null` or a primitive. */
export type Scalar = null | undefined | boolean | number | bigint | string | symbol

/** Represents a table row — a plain record of column values keyed by column name. */
export type Row = Record<string, unknown>

// === Query input

/**
 * Represents a WHERE operator — the comparison a single {@link Condition} applies.
 *
 * @remarks
 * Each maps to a SQL operator and an IndexedDB read strategy (a key range where
 * the bounds allow it, a scanned predicate otherwise). The set is closed to
 * comparisons expressible on both backends.
 */
export type ConditionOperator =
	| 'equals'
	| 'not'
	| 'above'
	| 'below'
	| 'from'
	| 'to'
	| 'between'
	| 'like'
	| 'glob'
	| 'starts'
	| 'ends'
	| 'any'
	| 'none'
	| 'absent'
	| 'present'

/** Names how a {@link Condition} joins to the running result of the conditions before it. */
export type ConditionConnector = 'and' | 'or'

/**
 * Represents one compiled WHERE condition.
 *
 * @remarks
 * `values` carries the operands the operator needs — none for `absent` /
 * `present`, one for most, two for `between`, a list for `any` / `none`.
 * `connector` folds this condition into the accumulated result left-to-right
 * (omitted defaults to `'and'`);
 * the first condition's connector seeds the fold and is otherwise ignored.
 * `column` is a {@link FieldPath}: a single string is one column (never split on
 * `.`), an array descends into a nested (object/`json`) value.
 *
 * A table admits each read through `queryInputContract`, whose shape carries each operator's
 * arity, and then through the table's columns: the leading column is declared, a nested path
 * descends only a `json` column, and each operand matches its column's storage class.
 */
export interface Condition {
	readonly column: FieldPath
	readonly operator: ConditionOperator
	readonly values: readonly unknown[]
	readonly connector?: ConditionConnector
}

/** Names a sort direction. */
export type OrderDirection = 'ascending' | 'descending'

/** Represents one ordering term — a column ({@link FieldPath}, flat or nested) and its direction. */
export interface Order {
	readonly column: FieldPath
	readonly direction: OrderDirection
}

/**
 * Represents a serializable read specification — everything a backend needs to compile one
 * read, free of JS callbacks so any backend can honor it.
 *
 * @remarks
 * The post-fetch `filter` predicate lives on {@link QueryInterface}, never here,
 * so `QueryInput` stays portable across backends. When present, `limit` and
 * `offset` must be finite nonnegative integers. Zero is valid: `limit: 0`
 * selects an empty page and `offset: 0` skips nothing.
 */
export interface QueryInput {
	readonly conditions?: readonly Condition[]
	readonly order?: readonly Order[]
	readonly limit?: number
	readonly offset?: number
}

/** Names an aggregate computed over a numeric column. */
export type AggregateOperation = 'count' | 'sum' | 'average' | 'minimum' | 'maximum'

/**
 * Options for an abortable operation.
 *
 * @remarks
 * When `signal` aborts, the operation throws a {@link DatabaseError} with code
 * `ABORTED` carrying `signal.reason` in `context`. Reads check at their
 * documented boundaries; point mutations propagate the signal through the
 * driver to the backend commit point. A streamed read — {@link TableInterface.scan}
 * or {@link QueryInterface.stream} — checks the signal before each yield.
 */
export interface OperationOptions {
	readonly signal?: AbortSignal
}

// === Lifecycle

/** Names the lifecycle state of a {@link DatabaseInterface}. */
export type DatabaseStatus = 'idle' | 'open' | 'closed'

/**
 * Represents the admission boundary a scoped operation enters before it runs.
 *
 * @remarks
 * The one contract the root database context and a transaction scope both
 * expose: `accepting` reports whether the boundary still admits work, and
 * `track` enters an operation into the boundary's ledger so whoever stops the
 * boundary can contain everything already accepted. A streamed read enters each
 * continuation independently through the same pair, so an idle iterator never
 * pins the boundary open.
 *
 * @example
 * ```ts
 * import type { AdmissionInterface } from '@orkestrel/database'
 *
 * const boundary: AdmissionInterface = {
 * 	accepting: true,
 * 	track: (operation) => operation(),
 * }
 * await boundary.track(async () => 42) // 42
 * ```
 */
export interface AdmissionInterface {
	readonly accepting: boolean
	/**
	 * Enters one operation into the boundary's ledger so whoever stops the boundary
	 * contains everything already accepted.
	 */
	track<R>(operation: () => Promise<R>): Promise<R>
}

/**
 * Represents the lifetime boundary of one database transaction callback.
 *
 * @remarks
 * Extends {@link AdmissionInterface}: `accepting` reports whether the scope still admits work and
 * `track` enters one operation into its ledger. `check` throws `CONFLICT` once the scope has
 * stopped, `stream` applies the same boundary to each continuation of an async iterable, `stop`
 * closes admission permanently, and `drain` settles every operation already accepted and rethrows
 * the first failure one of them recorded.
 *
 * @example
 * ```ts
 * import type { TransactionScopeInterface } from '@orkestrel/database'
 *
 * declare const scope: TransactionScopeInterface
 * scope.stop()
 * scope.accepting // false
 * await scope.drain()
 * ```
 */
export interface TransactionScopeInterface extends AdmissionInterface {
	/**
	 * Throws `CONFLICT` when the scope no longer admits work.
	 */
	check(): void
	/**
	 * Returns an iterable whose every continuation enters the scope's ledger independently.
	 *
	 * @param source - The iterable to scope
	 * @returns The scoped iterable, which ends cleanly once admission closes
	 */
	stream<T>(source: AsyncIterable<T>): AsyncIterable<T>
	/**
	 * Closes admission permanently; work already accepted continues.
	 */
	stop(): void
	/**
	 * Settles every operation already accepted, then rethrows the first failure one recorded.
	 */
	drain(): Promise<void>
}

/**
 * Represents one async iterable scoped to an {@link AdmissionInterface}: each continuation enters
 * the admission ledger independently, so an idle iterator never delays a settlement or a close.
 *
 * @typeParam T - The yielded value type
 *
 * @remarks
 * A continuation requested after admission closes attempts source cleanup exactly once and
 * leaves the iterator terminal.
 */
export interface ScopedIteratorInterface<T> extends AsyncIterableIterator<T> {
	/**
	 * Advances the source inside the admission ledger.
	 */
	next(): Promise<IteratorResult<T>>
	/**
	 * Ends the source early inside the admission ledger.
	 */
	return(): Promise<IteratorResult<T>>
	/**
	 * Throws an error into the source inside the admission ledger.
	 *
	 * @param error - The error to throw into the source
	 */
	throw(error?: unknown): Promise<IteratorResult<T>>
}

/**
 * Options for one scoped async iterable.
 *
 * @remarks
 * `admission` is the boundary whose ledger each continuation enters, and `ready` runs inside the
 * tracked continuation before the source advances.
 */
export interface ScopedIteratorOptions {
	readonly admission: AdmissionInterface
	readonly ready: () => Promise<void>
}

/** Names a machine-readable {@link DatabaseError} code. */
export type DatabaseErrorCode =
	| 'CLOSED'
	| 'NOT_FOUND'
	| 'CONFLICT'
	| 'VALIDATION'
	| 'ABORTED'
	| 'MIGRATION'
	| 'CONFORMANCE'
	| 'DRIVER'

/**
 * Represents one violated invariant from the driver-conformance battery.
 *
 * @remarks
 * Mirrors the payload shape of a `DatabaseError` `CONFORMANCE` `context` —
 * `check` names the invariant, `message` describes the violation, and
 * `context` carries the offending table / key / value that failed it. Yielded one at a
 * time by {@link scanDriver} and collected whole by {@link auditDriver}.
 */
export interface ConformanceFinding {
	readonly check: string
	readonly message: string
	readonly context: Readonly<Record<string, unknown>>
}

/**
 * Describes the push observation surface of a {@link DatabaseInterface} — the
 * connection + transaction lifecycle a fire-and-forget observer (logging, metrics,
 * tracing, cache invalidation) subscribes to.
 *
 * @remarks
 * Pure signals carrying no row data — these are the database-level (not per-row)
 * moments, so a non-generic map stays lean (per-row writes are {@link TableEventMap}).
 * Listener isolation is the emitter's: every event is emitted directly and a
 * listener throw is routed to the emitter's own `error` handler (the `error` option), never
 * onto this domain map and never into the journal / commit / rollback flow — so a buggy
 * observer can never reorder, throw into, or corrupt a transaction. Every emit sits after the
 * relevant transition: `commit` only after the scope succeeds, `rollback` only after the
 * rollback operation completes (it observes the propagated scope error; that exact reason
 * still propagates). A rollback failure propagates instead and emits no misleading
 * `rollback` event. Subscribe through `database.emitter.on(...)`.
 *
 * Declared as a `type` alias (not `interface extends EventMap` — `EventMap` is a
 * `type` kind): a type-literal satisfies the `EventMap` constraint
 * (`Record<string, readonly unknown[]>`) structurally, whereas an interface lacks the
 * required index signature.
 */
export type DatabaseEventMap = {
	/** Signals that the driver connected (`open`, or the lazy first-use connect completed). */
	readonly open: readonly []
	/** Signals that the database was closed (the driver released). */
	readonly close: readonly []
	/** Signals that a transaction scope began after its native boundary was acquired, or its journal created. */
	readonly transaction: readonly []
	/** Signals that a transaction scope completed successfully (no rollback). */
	readonly commit: readonly []
	/** Signals that a transaction scope failed and rollback completed — the exact propagated scope error. */
	readonly rollback: readonly [error: unknown]
	/** Signals that a {@link Migration} plan was applied through `migrate` — the applied plan. */
	readonly migrate: readonly [migration: Migration]
}

/**
 * Describes the push observation surface of a {@link TableInterface} — the per-row
 * mutation moments a fire-and-forget observer (cache invalidation, sync, an audit log)
 * subscribes to, alongside the database-level {@link DatabaseEventMap}.
 *
 * @remarks
 * Events carry the affected key only — never the row value — to keep fan-out lean and
 * avoid leaking row data through the observation channel; a consumer that needs the
 * value re-reads it by key. Any row put — `set`, `add`, or `update` — emits a single
 * `write` (the consumer re-reads if it needs to know what changed); a delete emits
 * `remove`; emptying the table emits `clear`. Reads / queries / counts are not emitted
 * (too hot, and a reader does not mutate). Listener isolation is the emitter's:
 * every event is emitted directly and a listener throw is routed to the emitter's `error`
 * handler (the `error` option), never onto this map, and sits after the driver write / delete
 * / clear has completed — so a throwing observer can never corrupt a write or perturb a
 * transaction. Subscribe through `table.emitter.on(...)`. Declared as a `type` alias (
 * `EventMap` is a `type` kind).
 */
export type TableEventMap = {
	/** Signals that a row was written (set / added / updated) — the affected key (no value payload). */
	readonly write: readonly [key: Key]
	/** Signals that a row was removed — the affected key. */
	readonly remove: readonly [key: Key]
	/** Signals that the table was cleared (every row removed). */
	readonly clear: readonly []
}

// === Driver contract

/**
 * Names a portable storage type for a column — the backend maps it to its native type
 * (SQLite affinity, an IndexedDB value). Derived from a column's `ContractShape`
 * by `shapeToColumnStorage`; `json` covers object/array/union/raw values a backend stores
 * as JSON text and can `json_extract` for nested-field queries.
 */
export type ColumnStorage = 'text' | 'integer' | 'real' | 'boolean' | 'json' | 'blob'

/**
 * Represents one column of a {@link TableSchema} — its name, portable {@link ColumnStorage}, and
 * whether it independently accepts absence (`optional`) and explicit `null`
 * (`nullable`).
 */
export interface ColumnSchema {
	readonly name: string
	readonly storage: ColumnStorage
	readonly optional: boolean
	readonly nullable: boolean
}

/**
 * Represents persisted schema metadata a versioning driver owns as an immutable snapshot.
 *
 * @remarks
 * A driver snapshots metadata when it enters through `stamp` or a
 * {@link MigrationInput}, so later caller mutation cannot alter stored version
 * state. `metadata()` returns a distinct deeply frozen owned snapshot, never the
 * driver's internal reference. `undefined` distinguishes a fresh store from an
 * upgradable one: it means the store has never been stamped, not that it is at
 * version zero.
 */
export interface DriverMetadata {
	readonly version: number
	readonly schema: readonly TableSchema[]
}

/**
 * Represents a backend-agnostic description of one table — what `open` hands each driver so a
 * native backend can create real tables and indexes.
 *
 * @remarks
 * Derived by the database from its `tables` contract shapes ({@link ColumnSchema}
 * per column, through `shapeToColumnStorage`), its `primary`, and its `indexes` option
 * (`indexes`, each entry one possibly-compound index of column names). A scan-only
 * backend (the reference `InMemoryDriver`) ignores everything but `name`.
 */
export interface TableSchema {
	readonly name: string
	readonly primary: string
	readonly columns: readonly ColumnSchema[]
	readonly indexes: ReadonlyArray<readonly string[]>
}

/**
 * Represents one step of a {@link Migration} plan — a single schema change applied to one
 * table.
 *
 * @remarks
 * `operation` names the axis it splits on: adding / removing a
 * whole table, a column, or an index. A driver's optional `migrate` applies each
 * step natively; a step referencing an unknown table throws `DatabaseError`
 * `MIGRATION`.
 */
export type MigrationStep =
	| { readonly operation: 'table.add'; readonly table: TableSchema }
	| { readonly operation: 'table.remove'; readonly table: string }
	| { readonly operation: 'column.add'; readonly table: string; readonly column: ColumnSchema }
	| { readonly operation: 'column.remove'; readonly table: string; readonly column: string }
	| { readonly operation: 'index.add'; readonly table: string; readonly index: readonly string[] }
	| {
			readonly operation: 'index.remove'
			readonly table: string
			readonly index: readonly string[]
	  }

/**
 * Represents a schema migration plan — an ordered set of {@link MigrationStep}s moving a
 * database from one schema version to another.
 *
 * @remarks
 * `from` / `to` are the source and target schema versions; `steps` runs in
 * order. Applied natively through {@link DriverInterface.migrate} when a driver
 * implements it.
 */
export interface Migration {
	readonly from: number
	readonly to: number
	readonly steps: readonly MigrationStep[]
}

/**
 * Represents one atomic migration request.
 *
 * @remarks
 * `plan` carries the schema changes. `metadata`, when present, is the snapshot that
 * must settle in the same atomic unit as those changes so a failed migration
 * cannot expose a changed schema under stale version metadata.
 */
export interface MigrationInput {
	readonly plan: Migration
	readonly metadata?: DriverMetadata
}

/** Represents one aggregate a read reduces its rows to. */
export interface Aggregate {
	readonly operation: AggregateOperation
	readonly column: FieldPath
}

/**
 * Represents a read as a driver plans it: a query, and the aggregate over its rows when the
 * read computes one.
 */
export interface ReadInput extends QueryInput {
	readonly aggregate?: Aggregate
}

/**
 * Represents the split of one read between the engine and the core.
 *
 * @remarks
 * `native` is the part the driver's `records`, `stream`, or `aggregate` answers; `residual` is
 * the part the core's engine runs over those rows. A side that carries nothing is `{}`: a clause
 * the side does not hold is an absent key, never an empty list, so a read is wholly native when
 * `residual` equals `{}`. {@link DriverInterface} states the invariants a plan obeys.
 */
export interface ReadPlan {
	readonly native: ReadInput
	readonly residual: ReadInput
}

/**
 * Declares the storage operations available only inside a driver's transaction scope.
 *
 * @remarks
 * A driver owns acquisition, commit or rollback, release, and lifetime. This
 * capability exposes storage work only: it has no public `commit` / `rollback`,
 * cannot start a nested transaction, and throws `CONFLICT` after its scope
 * settles. The scoped capability declares each native member the owning driver
 * declares — `plan`, `records`, `stream`, `aggregate`, and the migration hooks —
 * under the rule {@link DriverInterface} states.
 */
export interface StorageInterface {
	/**
	 * Reads one row by key, or one row per key for a list — `undefined` for each miss.
	 */
	read(table: string, key: Key): Promise<Row | undefined>
	read(table: string, keys: readonly Key[]): Promise<ReadonlyArray<Row | undefined>>
	/**
	 * Writes one row at a key, or each listed row at the key of the same position, applying
	 * every row or none.
	 */
	write(
		table: string,
		keys: readonly Key[],
		rows: readonly Row[],
		options?: OperationOptions,
	): Promise<void>
	write(table: string, key: Key, row: Row, options?: OperationOptions): Promise<void>
	/**
	 * Inserts one row at a key, or each listed row at the key of the same position, rejecting
	 * `CONFLICT` with no row applied when a key already exists.
	 *
	 * @remarks
	 * That `CONFLICT` carries `context.duplicate` as `true`; no other `CONFLICT` carries the field.
	 */
	insert(
		table: string,
		keys: readonly Key[],
		rows: readonly Row[],
		options?: OperationOptions,
	): Promise<void>
	insert(table: string, key: Key, row: Row, options?: OperationOptions): Promise<void>
	/**
	 * Deletes one row by key, or each listed row, reporting whether each row existed.
	 *
	 * @remarks
	 * A list answers one result per key, true for the first occurrence of a key that held a
	 * row, because this is the storage contract its caller builds on: `Table.remove` emits
	 * `remove` for each removed key before it folds the list into one answer.
	 */
	delete(table: string, key: Key, options?: OperationOptions): Promise<boolean>
	delete(
		table: string,
		keys: readonly Key[],
		options?: OperationOptions,
	): Promise<readonly boolean[]>
	/**
	 * Lists a table's keys.
	 */
	keys(table: string): Promise<readonly Key[]>
	/**
	 * Iterates a table's rows in ascending key order.
	 */
	scan(table: string): AsyncIterable<Row>
	/**
	 * Empties a table.
	 */
	clear(table: string): Promise<void>
	/**
	 * Splits a read into the part the engine answers natively and the residual the core runs —
	 * an optional hook.
	 */
	plan?(table: string, input: ReadInput): ReadPlan
	/**
	 * Reads the rows matching the native side of a plan — an optional hook.
	 *
	 * @remarks
	 * Without an `order`, the rows come in ascending key order.
	 */
	records?(table: string, input: QueryInput): Promise<readonly Row[]>
	/**
	 * Computes an aggregate over the rows matching the native side of a plan — an optional hook.
	 */
	aggregate?(
		table: string,
		operation: AggregateOperation,
		column: FieldPath,
		input: QueryInput,
	): Promise<number | undefined>
	/**
	 * Iterates the rows matching the native side of a plan lazily — an optional hook.
	 *
	 * @remarks
	 * The rows come in the input's `order`, and without one in ascending key order.
	 */
	stream?(table: string, input: QueryInput): AsyncIterable<Row>
	/**
	 * Applies one atomic {@link MigrationInput} — an optional hook.
	 */
	migrate?(input: MigrationInput): Promise<void>
	/**
	 * Reads the persisted {@link DriverMetadata} as a deeply frozen copy — an optional hook.
	 */
	metadata?(): Promise<DriverMetadata | undefined>
	/**
	 * Writes the persisted {@link DriverMetadata}, snapshot at entry — an optional hook.
	 */
	stamp?(metadata: DriverMetadata): Promise<void>
}

/**
 * Describes one validated, key-bound storage mutation in a driver batch.
 *
 * @remarks
 * Discriminated on `operation` (`'write' | 'insert' | 'delete' | 'clear'`), matching the four
 * mutation methods of {@link StorageInterface}. Primary keys on `'write'` and `'insert'` are
 * already resolved and paired positionally with `rows` (`keys.length === rows.length`).
 */
export type StorageOperation =
	| {
			readonly operation: 'write'
			readonly table: string
			readonly keys: readonly Key[]
			readonly rows: readonly Row[]
	  }
	| {
			readonly operation: 'insert'
			readonly table: string
			readonly keys: readonly Key[]
			readonly rows: readonly Row[]
	  }
	| {
			readonly operation: 'delete'
			readonly table: string
			readonly keys: readonly Key[]
	  }
	| {
			readonly operation: 'clear'
			readonly table: string
	  }

/**
 * Describes one typed table mutation passed to {@link DatabaseInterface.batch}.
 *
 * @remarks
 * Discriminated on `operation` (`'set' | 'add' | 'remove' | 'clear'`), matching the four
 * mutation verbs of {@link TableInterface}, and narrowed per declared table key `K` of `T`.
 */
export type DatabaseOperation<T extends TableMap = TableMap> = {
	readonly [K in keyof T & string]:
		| {
				readonly operation: 'set'
				readonly table: K
				readonly rows: ReadonlyArray<RowOf<T[K]>>
		  }
		| {
				readonly operation: 'add'
				readonly table: K
				readonly rows: ReadonlyArray<RowOf<T[K]>>
		  }
		| {
				readonly operation: 'remove'
				readonly table: K
				readonly keys: readonly Key[]
		  }
		| {
				readonly operation: 'clear'
				readonly table: K
		  }
}[keyof T & string]

/**
 * Declares the storage contract a backend implements: its engine's native operations first,
 * and the core's engine only for the residual its plan returns.
 *
 * @remarks
 * **Native first.** A driver answers every part of a read or a write with its engine's native
 * operation wherever the engine has one: filtering, ordering, paging, counting, aggregating,
 * batch writes, keyed batch reads, streaming, and transactions. The core runs its own engine
 * only over the residual a driver's plan returns, and a driver returns a part as residual only
 * when its engine has no operation with the contract's meaning. A fallback on an engine that
 * has the native operation is a defect.
 *
 * `plan` states the rule structurally: it splits each read into a `native` and a `residual`
 * {@link ReadPlan}, and the core has no other source of work. A plan obeys these invariants,
 * and `scanDriver` checks each one:
 *
 * - Every clause of the input appears in `native`, in `residual`, or in both. A condition in
 *   both is a prefilter: the engine applies a superset form and the core rechecks it.
 * - `order` goes whole to one side.
 * - `native` carries `limit` and `offset` only when `residual` holds no condition and no order.
 * - `native` carries `aggregate` only when `residual` holds no condition.
 * - When every connector is `and`, `residual.conditions` holds the conditions the engine did
 *   not answer exactly. When any connector is `or`, `residual.conditions` is empty or is the
 *   complete list, and the engine's form replaces each condition it cannot answer with a
 *   constant true, which keeps the fold a superset.
 * - A side that carries nothing is `{}`: a clause the side does not hold is an absent key,
 *   never an empty list. A read is wholly native when `residual` equals `{}`.
 * - A driver that declares `plan` declares `records` and `stream`, and declares `aggregate`
 *   when any plan it returns keeps an aggregate native. A driver without `plan` answers
 *   nothing natively, and the core treats the whole read as residual over `scan`.
 *
 * Every write is admitted through the table's contract, so every stored row conforms; a
 * stored row that fails the contract on read is corruption, and the read raises `DRIVER`.
 *
 * `open` receives a derived {@link TableSchema}`[]` (columns, types, primary, indexes) so a
 * native backend can build real tables and indexes; a scan-only backend reads only `name`.
 * The API is async because IndexedDB is; synchronous backends resolve immediately. Lookups
 * that may miss return `undefined` / `false` rather than throwing. Metadata has the same
 * ownership boundary across every implementation: `stamp` and `migrate` snapshot
 * {@link DriverMetadata} at entry, while `metadata` returns a distinct deeply frozen
 * snapshot. A durable driver returns `undefined` only when it proves the metadata record or
 * durable store is absent. Existing unreadable or malformed durable state fails `open` /
 * `metadata` closed; it is never treated as fresh, rewritten, or repaired automatically.
 */
export interface DriverInterface extends StorageInterface {
	/**
	 * Readies the tables from a derived {@link TableSchema} list.
	 *
	 * @remarks
	 * A native backend builds real tables and indexes from the derived columns,
	 * types, primary, and index groups; a scan-only backend reads `name` alone.
	 */
	open(schema: readonly TableSchema[]): Promise<void>
	/**
	 * Releases the backend.
	 */
	close(): Promise<void>
	/**
	 * Opens a native transaction scope — an optional driver hook. The driver owns acquisition,
	 * commit or rollback, release, and invalidation of the scoped capability.
	 */
	transaction?<R>(scope: (storage: StorageInterface) => Promise<R>): Promise<R>
	/**
	 * Executes a pre-validated list of storage mutations atomically in one native transaction.
	 *
	 * @param operations - Ordered storage mutations across declared tables
	 * @param options - Optional cancellation signal
	 * @returns One list per operation in order: per-key existence booleans for `'delete'` entries
	 * and an empty list for `'write'`, `'insert'`, and `'clear'` entries
	 */
	batch?(
		operations: readonly StorageOperation[],
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>>
}

/**
 * Represents a {@link DriverInterface} that declares its versioning hooks: `migrate`, `metadata`,
 * and `stamp` are required instead of optional.
 *
 * @remarks
 * Names the driver a caller needs when it applies a {@link MigrationInput}, reads the persisted
 * {@link DriverMetadata}, or stamps it, without checking each hook for absence. The in-memory
 * driver implements it.
 *
 * @example
 * ```ts
 * import type { VersionedDriverInterface } from '@orkestrel/database'
 *
 * declare const driver: VersionedDriverInterface
 * await driver.metadata() // undefined until stamped
 * ```
 */
export interface VersionedDriverInterface extends DriverInterface {
	/**
	 * Applies one atomic {@link MigrationInput}.
	 */
	migrate(input: MigrationInput): Promise<void>
	/**
	 * Reads the persisted {@link DriverMetadata} as a deeply frozen copy.
	 */
	metadata(): Promise<DriverMetadata | undefined>
	/**
	 * Writes the persisted {@link DriverMetadata}, snapshot at entry.
	 */
	stamp(metadata: DriverMetadata): Promise<void>
}

/**
 * Records the prior row of each key a scope writes or deletes, on its first touch, and restores
 * those keys on request.
 *
 * @remarks
 * Every member forwards to the storage it wraps, so a read sees the scope's writes. `clear`
 * records the cleared table's rows before it empties the table. `restore` puts back each
 * recorded row and deletes each recorded key that held no row. It gives rollback on rejection,
 * and no crash atomicity.
 */
export interface StorageJournalInterface extends StorageInterface {
	/**
	 * Restores every key and table the journal recorded to its prior rows.
	 */
	restore(): Promise<void>
}

/**
 * Names a {@link StorageInterface} or {@link DriverInterface.batch} member a `StorageRecorder` observes.
 *
 * @example
 * ```ts
 * import type { StorageMember } from '@orkestrel/database'
 *
 * const member: StorageMember = 'records'
 * ```
 */
export type StorageMember =
	| 'read'
	| 'write'
	| 'insert'
	| 'delete'
	| 'keys'
	| 'scan'
	| 'clear'
	| 'batch'
	| 'plan'
	| 'records'
	| 'stream'
	| 'aggregate'

/**
 * Represents one storage call a `StorageRecorder` observed: the member, the keys it addressed,
 * the rows it returned or yielded, and whether a transaction scope made it.
 *
 * @example
 * ```ts
 * import type { StorageCall } from '@orkestrel/database'
 *
 * const call: StorageCall = { member: 'read', keys: 2, rows: 1, scoped: false }
 * ```
 */
export interface StorageCall {
	readonly member: StorageMember
	readonly keys: number
	readonly rows: number
	readonly scoped: boolean
}

/**
 * Represents the calls, addressed keys, and returned rows of one member across recorded calls.
 *
 * @example
 * ```ts
 * import type { StorageTally } from '@orkestrel/database'
 *
 * const tally: StorageTally = { calls: 1, keys: 0, rows: 2 }
 * ```
 */
export interface StorageTally {
	readonly calls: number
	readonly keys: number
	readonly rows: number
}

/**
 * Represents one measured operation's value and the storage calls it made.
 *
 * @example
 * ```ts
 * import type { StorageResult } from '@orkestrel/database'
 *
 * const result: StorageResult<number> = { value: 2, calls: [{ member: 'scan', keys: 0, rows: 2, scoped: false }] }
 * ```
 */
export interface StorageResult<R> {
	readonly value: R
	readonly calls: readonly StorageCall[]
}

/**
 * Represents the matching-row position of one streaming page: `next` advances past one
 * matching row and `count` reads the rows past the page's offset.
 */
export interface StreamPageInterface {
	readonly count: number
	/**
	 * Advances past one matching row.
	 *
	 * @returns True if the row lies past the page's offset; false otherwise
	 */
	next(): boolean
}

/**
 * Represents one ordered page held as rows arrive: at most `offset + limit` rows, answering what
 * a sort then a slice answer over the same rows in arrival order.
 *
 * @remarks
 * `count` reads the rows offered so far that the page holds, `rows` reads the held rows past the
 * offset in order, and `add` offers one row. A zero limit holds no row.
 *
 * @example
 * ```ts
 * import type { OrderedPageInterface } from '@orkestrel/database'
 *
 * declare const page: OrderedPageInterface
 * page.add({ age: 36 })
 * page.rows // [{ age: 36 }]
 * ```
 */
export interface OrderedPageInterface {
	readonly count: number
	readonly rows: readonly Row[]
	/**
	 * Offers one row to the page.
	 *
	 * @param row - The row to offer
	 */
	add(row: Row): void
}

/**
 * Options for one ordered page.
 *
 * @remarks
 * `order` is the sort the page holds rows in, `offset` the rows skipped from the front, and
 * `limit` the rows held past the offset.
 */
export interface OrderedPageOptions {
	readonly order: readonly Order[]
	readonly offset: number
	readonly limit: number
}

/**
 * Represents one aggregate folded over rows as they arrive, holding no row.
 *
 * @remarks
 * `value` reads the aggregate so far: a tally for `count`, and `undefined` for any numeric
 * aggregate over no numeric value.
 *
 * @example
 * ```ts
 * import type { StreamAggregateInterface } from '@orkestrel/database'
 *
 * declare const aggregate: StreamAggregateInterface
 * aggregate.add({ age: 40 })
 * aggregate.value // 40
 * ```
 */
export interface StreamAggregateInterface {
	readonly value: number | undefined
	/**
	 * Folds one value into the aggregate.
	 *
	 * @param row - The value to fold, which a numeric aggregate skips when it is no record
	 */
	add(row: unknown): void
}

/**
 * Represents a driver wrapper that records the keys each storage member addresses and the rows it
 * returns or yields.
 *
 * @remarks
 * `driver` is the recording driver, `source` the driver it wraps, and `calls` every call recorded
 * so far. `measure` returns the calls one operation made.
 *
 * @example
 * ```ts
 * import type { StorageRecorderInterface } from '@orkestrel/database'
 *
 * declare const recorder: StorageRecorderInterface
 * const { calls } = await recorder.measure(async () => 42)
 * calls.length // 0
 * ```
 */
export interface StorageRecorderInterface {
	readonly driver: DriverInterface
	readonly source: DriverInterface
	readonly calls: readonly StorageCall[]
	/**
	 * Runs one operation and returns its value with the storage calls invoked while it ran.
	 *
	 * @param operation - The operation to observe
	 * @returns The operation's value and its calls
	 */
	measure<R>(operation: () => Promise<R>): Promise<StorageResult<R>>
}

// === Database

/**
 * Represents one table's columns — a map of column name to its value {@link ContractShape}.
 *
 * @remarks
 * This is exactly the property map an `objectShape` takes. A table row is always
 * an object, so you write the columns directly (`{ id: stringShape(), … }`) and
 * the database wraps them in an `objectShape` for you — no redundant `objectShape`
 * at the table level. (Nested object *columns* still use `objectShape`, since a
 * column is not always an object.)
 */
export type ColumnMap = Readonly<Record<string, ContractShape>>

/**
 * Represents a database's table schema — a map of table name to its {@link ColumnMap}.
 *
 * @remarks
 * Each table's row type is `Infer` of its columns (see {@link RowOf}); primary-key
 * columns are named separately through {@link PrimaryMap}.
 */
export type TableMap = Readonly<Record<string, ColumnMap>>

/**
 * Represents the row type a table's {@link ColumnMap} describe — `Infer` of the `objectShape`
 * the database wraps them in.
 *
 * @remarks
 * Contract 0.0.4's non-distributive `Infer` resolves the OPEN case (the broad
 * `ColumnMap` — for example when a database is held at its default type) directly:
 * `RowOf<ColumnMap>` and {@link Row} are mutually assignable, so no short-circuit
 * to `Row` and no `additionalProperties: false` pin are needed — `Infer` no
 * longer trips TS's instantiation-depth guard over the open shape, and the
 * inferred row matches the CLOSED object `objectShape(columns)` builds at
 * runtime (its additional-properties parameter defaults to `false`) for every
 * concrete column map.
 */
export type RowOf<C extends ColumnMap> = Infer<{
	readonly category: 'object'
	readonly properties: C
}>

/**
 * Holds per-table primary-key column overrides — `{ [table]: column }`.
 *
 * @remarks
 * A table absent from this map keys its rows by {@link DEFAULT_PRIMARY} (`id`).
 * Kept separate from {@link TableMap} so the table map stays purely columns.
 */
export type PrimaryMap = Readonly<Record<string, string>>

/**
 * Holds per-table secondary indexes — `{ [table]: groups }`, each group one
 * (possibly compound) index of column names.
 *
 * @remarks
 * Contracts don't express indexes, so they're declared here on `createDatabase`
 * and flow into each {@link TableSchema}'s `indexes` (SQLite `CREATE INDEX`,
 * IndexedDB `createIndex`). Mirrors {@link PrimaryMap}.
 */
export type IndexMap = Readonly<Record<string, ReadonlyArray<readonly string[]>>>

// === Definition (config-only)

/** Represents one column's declared primitive — a shorthand, or `integer` for a whole-number `number`. */
export type ColumnPrimitive = 'string' | 'integer' | 'number' | 'boolean'

/**
 * Represents one table column's spec — either a bare {@link ColumnPrimitive} shorthand, or
 * `{ primitive, optional }` when the column may be absent from a row.
 */
export type ColumnSpec =
	| ColumnPrimitive
	| Readonly<{ readonly primitive: ColumnPrimitive; readonly optional?: boolean }>

/**
 * Represents a database's table layout — one entry per table, each a flat map of column name to
 * {@link ColumnSpec}.
 */
export type TableSpec = Readonly<
	Record<string, Readonly<{ readonly columns: Readonly<Record<string, ColumnSpec>> }>>
>

/**
 * Represents one database's config-only definition — an `id`, a `driver`, and a {@link TableSpec},
 * with optional `primary`, `indexes`, and `version` schema configuration.
 *
 * @remarks
 * A `DatabaseDefinition` is never a live handle — it is the durable, serializable config validated
 * by {@link isDatabaseDefinition}, {@link databaseDefinitionShape}, and
 * {@link databaseDefinitionContract}, and materialized into a {@link DatabaseInterface} through
 * `createDatabase`. `primary` maps table names to primary-key columns ({@link PrimaryMap});
 * `indexes` maps table names to index column groups ({@link IndexMap}); `version` is an optional
 * positive safe integer (`>= 1`) that opts a capable driver into open-time schema reconciliation.
 */
export interface DatabaseDefinition {
	readonly id: string
	readonly driver: string
	readonly tables: TableSpec
	readonly primary?: PrimaryMap
	readonly indexes?: IndexMap
	readonly version?: number
}

/**
 * Options for `createDatabase`.
 *
 * @remarks
 * `driver` is the storage backend; `tables` declares each table's columns;
 * `primary` overrides the primary-key column per table ({@link DEFAULT_PRIMARY}
 * otherwise); `indexes` declares secondary indexes per table (contracts don't
 * express them) that flow into each derived {@link TableSchema}; `name` labels
 * the database; `on` wires initial {@link DatabaseEventMap} listeners; `error`
 * is the emitter's listener-error handler (a listener throw routes here);
 * `generator` is the authoritative key-generation override a table uses when a
 * written row's primary is exactly `undefined`. When omitted, the table uses
 * global `crypto.randomUUID()`; numeric primary keys require a custom generator.
 */
export interface DatabaseOptions<T extends TableMap = TableMap> {
	readonly on?: EmitterHooks<DatabaseEventMap>
	/**
	 * Holds the listener-error handler shared by the database and every table emitter.
	 *
	 * @remarks
	 * Listener throws from root, imported, and transaction-scoped handles route
	 * here as `(error, event)`, never to a domain event and never into the
	 * completed operation.
	 */
	readonly error?: EmitterErrorHandler
	readonly driver: DriverInterface
	readonly tables: T
	readonly primary?: PrimaryMap
	readonly indexes?: IndexMap
	readonly name?: string
	/**
	 * Holds the authoritative key-generation override for a keyless write.
	 *
	 * @remarks
	 * Omit it to use global `crypto.randomUUID()`. A numeric primary requires a
	 * custom generator. Explicit primary values never invoke this function. A
	 * custom generator throw is `VALIDATION`; a host `crypto.randomUUID()` failure
	 * is `DRIVER`. An invalid returned key is `VALIDATION`; neither branch falls
	 * back or retries.
	 */
	readonly generator?: KeyFunction
	/**
	 * Holds the declared schema version.
	 *
	 * @remarks
	 * Only meaningful when the driver implements both {@link DriverInterface.metadata}
	 * and {@link DriverInterface.stamp} (a versioning driver); unset, or a
	 * non-versioning driver, leaves `open()` unchanged from today's behavior.
	 * When set and the driver versions, `open()` reconciles against the driver's
	 * persisted {@link DriverMetadata}:
	 * - **Fresh store** (`metadata()` returns `undefined` after the durable
	 *   driver proves absence) — no migration is possible (there is nothing
	 *   deployed to diff against), so `open()` stamps `{ version, schema }` for
	 *   next time.
	 * - **Stored version < `version`** — `planMigration(stored.schema, declared
	 *   schema)` computes the upgrade plan, applied through the driver's optional
	 *   `migrate` hook. If `migrate` is absent and the plan is non-empty,
	 *   `open()` throws `DatabaseError` `MIGRATION`. On success, `open()`
	 *   `stamp`s the new `{ version, schema }` and emits the `migrate` event.
	 * - **Stored version > `version`** — the store is newer than the declared
	 *   schema; `open()` throws `DatabaseError` `MIGRATION`.
	 * - **Stored version === `version`** — the persisted and declared schemas
	 *   must still match. Schema drift throws `DatabaseError` `MIGRATION`;
	 *   otherwise `open()` is a no-op.
	 *
	 * A non-empty version upgrade passes both the plan and target metadata to
	 * {@link DriverInterface.migrate} as one {@link MigrationInput}; the driver
	 * settles both atomically. A zero-step version transition may use `stamp`
	 * directly because no schema or rows change.
	 */
	readonly version?: number
}

/**
 * Represents one table's portable definition, produced by `export` — the unit of schema /
 * migration exchange across environments.
 *
 * @remarks
 * `schema` is the JSON Schema (universally portable, serializable); `columns` is
 * the source column map, which re-imports losslessly through `import` within a
 * TypeScript environment. `primary` is the primary-key column.
 */
export interface TableDefinition {
	readonly primary: string
	readonly columns: ColumnMap
	readonly schema: JSONSchema
}

/**
 * Represents a table-only database view.
 *
 * @remarks
 * A root database presents this view for its lifetime. A transaction scope
 * presents a view backed by the driver's scoped {@link StorageInterface};
 * that view cannot open, close, import, migrate, or nest a transaction.
 * The scoped view and every table captured from it throw `CONFLICT` after
 * the scope settles.
 */
export interface DatabaseStorageInterface<T extends TableMap = TableMap> {
	/**
	 * Returns the typed handle for a declared table.
	 *
	 * @remarks
	 * On a transaction's storage the handle throws `CONFLICT` for work started
	 * after the scope settles. `options.on` registers initial listeners on the
	 * handle's emitter, and `options.error` routes their throws instead of the
	 * database's `error` option.
	 */
	table<K extends keyof T & string>(
		name: K,
		options?: DatabaseTableOptions,
	): TableInterface<RowOf<T[K]>>
}

/**
 * Represents a table-only database view bound to one driver transaction scope.
 *
 * @typeParam T - The declared table shape map
 *
 * @remarks
 * Adds no member to {@link DatabaseStorageInterface}: it names the scoped view the transaction
 * callback receives, whose `table` and every table operation throw `CONFLICT` once the owning
 * scope settles.
 */
export interface DatabaseTransactionInterface<
	T extends TableMap = TableMap,
> extends DatabaseStorageInterface<T> {}

/**
 * Options for one transaction-scoped database view.
 *
 * @typeParam T - The declared table shape map
 *
 * @remarks
 * `contract` resolves a table's compiled contract, `columns` its column schemas, and `primary`
 * holds the per-table primary-key overrides. `generator` is the key-generation override of
 * {@link DatabaseOptions.generator}, `error` the listener-error handler the view's tables use, and
 * `scope` the lifetime boundary every table operation checks.
 */
export interface DatabaseTransactionOptions<T extends TableMap = TableMap> {
	readonly contract: <K extends keyof T & string>(name: K) => ContractInterface<RowOf<T[K]>>
	readonly columns: (name: string) => ReadonlyMap<string, ColumnSchema>
	readonly primary: PrimaryMap
	readonly generator?: KeyFunction
	readonly error?: EmitterErrorHandler
	readonly scope: TransactionScopeInterface
}

/**
 * Represents a database — the ergonomic entry point that owns the driver and its tables.
 *
 * @remarks
 * Extends {@link DatabaseStorageInterface}, so a database is accepted wherever
 * table-only storage is accepted.
 *
 * A database is a typed view over a set of tables on one driver. Tables are
 * declared up front in `createDatabase({ tables })` and reached, fully typed,
 * with `table(name)`. The driver connects lazily on first use, so a freshly
 * created database is immediately usable. `import` defines more than one table
 * from a shape map and returns a new typed view of **those** tables over the
 * same driver and storage (so views can be split by concern and still share
 * data); `export` produces a portable {@link TableDefinition} per table for moving a
 * schema between databases or environments. `transaction` runs a table-only
 * scoped callback through a native driver transaction when available, otherwise
 * through the core's before-image journal, which restores only the keys a scope touched.
 */
export interface DatabaseInterface<
	T extends TableMap = TableMap,
> extends DatabaseStorageInterface<T> {
	readonly emitter: EmitterInterface<DatabaseEventMap>
	readonly name: string
	readonly status: DatabaseStatus
	/**
	 * Defines a further shape map of tables as a typed view over the same driver and storage.
	 */
	import<U extends TableMap>(tables: U, primary?: PrimaryMap): DatabaseInterface<U>
	/**
	 * Returns one portable {@link TableDefinition} per declared table.
	 */
	export(): Readonly<Record<string, TableDefinition>>
	/**
	 * Connects the driver eagerly, ahead of the lazy connect on first use.
	 */
	open(): Promise<void>
	/**
	 * Closes the database and releases its driver.
	 *
	 * @remarks
	 * Destroys the database emitter last, after the `close` event and also when
	 * the driver refuses to close, so a listener receives nothing after `close`.
	 */
	close(): Promise<void>
	/**
	 * Runs a scope over a {@link DatabaseTransactionInterface}, committing when the callback
	 * fulfills and rolling back when it rejects.
	 *
	 * @remarks
	 * A native driver transaction carries the scope where the driver offers one;
	 * otherwise the core's before-image journal does, restoring the keys the scope touched on
	 * rejection, with no crash atomicity. `options.signal` is
	 * checked once, at entry.
	 */
	transaction<R>(
		scope: (transaction: DatabaseTransactionInterface<T>) => Promise<R>,
		options?: OperationOptions,
	): Promise<R>
	/**
	 * Validates all operations synchronously before opening storage and commits them atomically in
	 * one driver batch or transaction.
	 *
	 * @remarks
	 * Checks `CLOSED`, cancellation (`ABORTED`), unknown tables (`NOT_FOUND`), schema admission
	 * (`VALIDATION`), synchronous primary-key minting, and intra-operation conflicts before invoking
	 * the driver, so no non-storage microtask runs while a native transaction (such as IndexedDB's
	 * `IDBTransaction`) is active. Uses `driver.batch` when available, else `driver.transaction`,
	 * and refuses with `CONFORMANCE` when a driver offers neither (never falling back to the
	 * non-atomic before-image journal). An empty list resolves `[]` with no driver call and no
	 * events. Emits `transaction` before execution and `commit` on success, or `rollback` on
	 * failure.
	 *
	 * @param operations - Ordered mutations across one or more declared tables
	 * @param options - Optional cancellation signal
	 * @returns One list per operation in order: per-key existence booleans for `'remove'` entries
	 * and an empty list for `'set'`, `'add'`, and `'clear'` entries
	 */
	batch(
		operations: ReadonlyArray<DatabaseOperation<T>>,
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>>
	/**
	 * Diffs a caller-supplied deployed schema against this database's declared
	 * schema (its `tables`, as configured) through `planMigration`, applies the
	 * resulting plan through the driver's optional `migrate` hook, and returns
	 * the applied plan.
	 *
	 * @param deployed - The deployed schema, as {@link TableSchema}s
	 * @param options - Optional abort signal, checked at entry
	 * @returns The applied {@link Migration} plan
	 *
	 * @remarks
	 * Throws `DatabaseError` `MIGRATION` when the driver does not implement
	 * `migrate`, or when a step references an unknown table (propagated from
	 * the driver). Throws `ABORTED` when `options.signal` has already fired at
	 * entry. For explicit `migrate`, driver open and migration apply form one
	 * readiness transition: status and the `open` event publish only after apply
	 * succeeds. A failed explicit apply blocks ordinary open/table work with that
	 * exact failure until a later explicit `migrate` succeeds; `close` remains
	 * available. Automatic versioned open has a separate lifecycle: successful
	 * physical driver open publishes `open` status and one `open` event before
	 * reconciliation. If reconciliation fails, its readiness Promise and table
	 * work reject until a later automatic retry succeeds on the same physical
	 * handle. Emits the `migrate` event after a successful apply. Explicit
	 * migration still accepts the caller's deployed schema; versioned open uses
	 * {@link DatabaseOptions.version} with a driver's paired `metadata` / `stamp`
	 * capabilities to persist and reconcile deployed version metadata.
	 */
	migrate(deployed: readonly TableSchema[], options?: OperationOptions): Promise<Migration>
}

/**
 * Represents the shared state behind every typed view of one database: its driver, merged
 * physical schema, lifecycle, observation, migration, and single transaction admission.
 *
 * @remarks
 * Extends {@link AdmissionInterface}: `accepting` is false once the database closes or while a
 * transaction is active, and `track` enters one operation into the context's ledger. `register`
 * merges a schema before opening starts, `connect` opens the driver once and reconciles its
 * stored version, and `open`, `close`, `transaction`, and `migrate` carry the lifecycle behind
 * the matching {@link DatabaseInterface} members.
 *
 * @example
 * ```ts
 * import type { DatabaseContextInterface } from '@orkestrel/database'
 *
 * declare const context: DatabaseContextInterface
 * context.register([])
 * await context.open()
 * context.status // 'open'
 * ```
 */
export interface DatabaseContextInterface extends AdmissionInterface {
	readonly driver: DriverInterface
	readonly emitter: EmitterInterface<DatabaseEventMap>
	readonly error: EmitterErrorHandler | undefined
	readonly name: string
	readonly status: DatabaseStatus
	readonly version: number | undefined
	/**
	 * Merges tables into the physical schema before the driver opens.
	 *
	 * @param schema - The tables to register
	 */
	register(schema: readonly TableSchema[]): void
	/**
	 * Connects the driver, refused while a transaction is active.
	 */
	open(): Promise<void>
	/**
	 * Closes the database and releases its driver, refused while a transaction is active.
	 */
	close(): Promise<void>
	/**
	 * Connects the driver once and reconciles its stored version.
	 */
	connect(): Promise<void>
	/**
	 * Runs a scope over a driver transaction, committing when the scope returns a success outcome
	 * and rolling back when it returns a failure.
	 *
	 * @param scope - The callback over the scoped storage and its lifetime
	 * @param options - Optional abort signal, checked at entry
	 * @returns The scope's value
	 */
	transaction<R>(
		scope: (
			storage: StorageInterface,
			lifetime: TransactionScopeInterface,
		) => Promise<Result<R, unknown>>,
		options?: OperationOptions,
	): Promise<R>
	/**
	 * Executes pre-validated storage mutations atomically through `driver.batch` when present, else
	 * `driver.transaction`, refusing with `CONFORMANCE` when the driver offers neither.
	 *
	 * @param operations - Ordered storage mutations across declared tables
	 * @param options - Optional cancellation signal
	 * @returns One list per operation in order: per-key existence booleans for `'delete'` entries
	 * and an empty list for `'write'`, `'insert'`, and `'clear'` entries
	 */
	batch(
		operations: readonly StorageOperation[],
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>>
	/**
	 * Applies a caller-supplied deployed schema before the database opens.
	 *
	 * @param deployed - The deployed schema
	 * @param options - Optional abort signal, checked at entry
	 * @returns The applied {@link Migration} plan
	 */
	migrate(deployed: readonly TableSchema[], options?: OperationOptions): Promise<Migration>
}

// === Table

/**
 * Options for one table handle that `table` returns.
 *
 * @remarks
 * `on` wires initial {@link TableEventMap} listeners on the handle's emitter; `error` is that
 * emitter's listener-error handler, used instead of the database's `error` option, which serves
 * when it is omitted. A handle has no lifecycle verb: its emitter ends with the handle, and after
 * the database closes no operation runs, so no handle emits.
 */
export interface DatabaseTableOptions {
	readonly on?: EmitterHooks<TableEventMap>
	readonly error?: EmitterErrorHandler
}

/**
 * Options for constructing one table handle.
 *
 * @typeParam T - The row type the table holds
 *
 * @remarks
 * `ready` readies the owning database before an operation, `driver` is the storage the handle
 * reads and writes, `name` is the table's name, `primary` its primary-key column, `contract` its
 * compiled contract, and `columns` its column schemas. `generator` is the key-generation override
 * of {@link DatabaseOptions.generator}. `on` and `error` come from {@link DatabaseTableOptions}:
 * `on` carries the handle's initial listeners, and `error` is the resolved listener-error handler,
 * which the caller sets to the table's own handler or else the database's. `admission` is the
 * boundary that admits and tracks the handle's operations and scopes its streams: the database
 * for a root handle, or the transaction scope for a transaction handle.
 */
export interface TableHandleOptions<T = Row> extends DatabaseTableOptions {
	readonly ready: () => Promise<void>
	readonly driver: StorageInterface
	readonly name: string
	readonly primary: string
	readonly contract: ContractInterface<T>
	readonly columns: ReadonlyMap<string, ColumnSchema>
	readonly generator?: KeyFunction
	readonly admission: AdmissionInterface
}

/**
 * Exposes typed keyed CRUD plus fluent query and cursor access.
 *
 * @remarks
 * Writes are admitted whole through the table's contract by `admitValue`: a row with a
 * mistyped column (a numeric string for an integer column included), an undeclared
 * column, or a missing column throws `VALIDATION` whose `context` carries `table` and
 * the contract's `faults` and whose message names each fault. Pass loose data through
 * `repairValue(table.contract, row)` before the write to repair a lossless leaf. A
 * row whose primary is `undefined` receives a generated key. `get` returns `undefined`
 * when a key is absent; `resolve` throws `NOT_FOUND`. `set` upserts; `add`
 * inserts and throws `CONFLICT` on a duplicate key. `contract` exposes the
 * compiled contract for introspection (`schema`) and fixtures (`generate`).
 *
 * Every read — `records`, `count`, `aggregate`, `scan`, and each `query()` terminal — is admitted
 * through `queryInputContract` and then through the table's columns before any driver call; a
 * refused read throws `VALIDATION` whose `context` carries `table` and `faults`, and `column`
 * and `operator` where the first fault names them. A lone surrogate in a written `text` value or
 * a key throws `VALIDATION` with `table` and `column`; a `json` cell holding one round-trips.
 *
 * The keyed methods batch by overload: pass one key/row for one result, or an array for an
 * array of results in the same order — a single verb, never `getMany` / `setAll`. `remove` of a
 * list answers one boolean, true only when every distinct listed key held a row and was removed, and `has` of a list
 * answers per key, because a read returns state. A batch is one driver call that applies every
 * row or none, and every row is admitted ahead of it.
 */
export interface TableInterface<T = Row> {
	readonly emitter: EmitterInterface<TableEventMap>
	readonly name: string
	readonly primary: string
	readonly contract: ContractInterface<T>
	/**
	 * Reads one row by key, or one row per key for a list — `undefined` for each miss.
	 */
	get(key: Key): Promise<T | undefined>
	get(keys: readonly Key[]): Promise<ReadonlyArray<T | undefined>>
	/**
	 * Reads one row by key, or one row per key for a list, throwing `NOT_FOUND` on a miss.
	 */
	resolve(key: Key): Promise<T>
	resolve(keys: readonly Key[]): Promise<readonly T[]>
	/**
	 * Reports whether one key exists, or one result per key for a list.
	 */
	has(key: Key): Promise<boolean>
	has(keys: readonly Key[]): Promise<readonly boolean[]>
	/**
	 * Lists every primary key in order.
	 */
	keys(): Promise<readonly Key[]>
	/**
	 * Reads the rows matching an optional {@link QueryInput}.
	 *
	 * @remarks
	 * Every write is admitted through the contract, so every stored row conforms; a returned
	 * row that fails the contract is corruption and raises `DRIVER` with `table`, `key`,
	 * and the contract's `faults`. No read skips a row.
	 */
	records(input?: QueryInput, options?: OperationOptions): Promise<readonly T[]>
	/**
	 * Counts the stored rows matching `input`'s conditions.
	 *
	 * @remarks
	 * Paging is ignored. `count()` is `aggregate('count')`, and it reads the stored set
	 * `records()` reads, so the two agree for one input.
	 */
	count(input?: QueryInput, options?: OperationOptions): Promise<number>
	/**
	 * Computes an aggregate over `column` across the stored rows matching `input`'s
	 * conditions.
	 *
	 * @remarks
	 * Paging is ignored. An aggregate returns no row, so it asserts no row against the
	 * contract.
	 */
	aggregate(
		operation: AggregateOperation,
		column: FieldPath,
		input?: QueryInput,
		options?: OperationOptions,
	): Promise<number | undefined>
	/**
	 * Iterates the table's rows lazily with filtering.
	 *
	 * @remarks
	 * `input`'s `conditions` / `offset` / `limit` are honored lazily as rows
	 * stream; `order` is intentionally ignored — streaming yields ascending key
	 * order, sorted output is `records()`'s job. Breaking out of the
	 * iteration early closes the underlying source. The signal (if any) is
	 * checked before each yield. A yielded row that fails the contract raises `DRIVER`.
	 */
	scan(input?: QueryInput, options?: OperationOptions): AsyncIterable<T>
	/**
	 * Upserts one or more rows.
	 *
	 * @param row - The row to upsert
	 * @param options - Optional abort signal
	 * @returns The row's key
	 */
	set(row: T, options?: OperationOptions): Promise<Key>
	/**
	 * Upserts one or more rows.
	 *
	 * @param rows - The rows to upsert
	 * @param options - Optional abort signal, checked at entry and at the commit point
	 * @returns Each row's key, in order
	 *
	 * @remarks
	 * One driver call applies every row or none. The signal (if any) is checked at entry and
	 * at the driver's commit point; an abort ahead of the commit surfaces as `DatabaseError`
	 * `ABORTED` with no row applied.
	 */
	set(rows: readonly T[], options?: OperationOptions): Promise<readonly Key[]>
	/**
	 * Inserts one or more rows, throwing `CONFLICT` on a duplicate key.
	 *
	 * @param row - The row to insert
	 * @param options - Optional abort signal
	 * @returns The row's key
	 */
	add(row: T, options?: OperationOptions): Promise<Key>
	/**
	 * Inserts one or more rows, throwing `CONFLICT` on a duplicate key.
	 *
	 * @param rows - The rows to insert
	 * @param options - Optional abort signal, checked at entry and at the commit point
	 * @returns Each row's key, in order
	 *
	 * @remarks
	 * One driver call applies every row or none. The signal (if any) is checked at entry and
	 * at the driver's commit point; an abort ahead of the commit surfaces as `DatabaseError`
	 * `ABORTED` with no row applied.
	 */
	add(rows: readonly T[], options?: OperationOptions): Promise<readonly Key[]>
	/**
	 * Applies a partial change to one or more rows.
	 *
	 * @param key - The key of the row to update
	 * @param changes - The partial changes to apply
	 * @param options - Optional abort signal
	 * @returns True if the row existed and was updated; false otherwise
	 */
	update(key: Key, changes: Partial<T>, options?: OperationOptions): Promise<boolean>
	/**
	 * Applies a partial change to one or more rows.
	 *
	 * @param keys - The keys of the rows to update
	 * @param changes - The partial changes to apply to each row
	 * @param options - Optional abort signal, checked at entry and at the commit point
	 * @returns Each row's update result, in order
	 *
	 * @remarks
	 * One driver call applies every row or none. The signal (if any) is checked at entry and
	 * at the driver's commit point; an abort ahead of the commit surfaces as `DatabaseError`
	 * `ABORTED` with no row applied.
	 */
	update(
		keys: readonly Key[],
		changes: Partial<T>,
		options?: OperationOptions,
	): Promise<readonly boolean[]>
	/**
	 * Deletes one or more rows.
	 *
	 * @param key - The key of the row to remove
	 * @param options - Optional abort signal
	 * @returns True if the row existed and was removed; false otherwise
	 */
	remove(key: Key, options?: OperationOptions): Promise<boolean>
	/**
	 * Deletes one or more rows.
	 *
	 * @param keys - The keys of the rows to remove
	 * @param options - Optional abort signal, checked at entry and at the commit point
	 * @returns True if every distinct listed key held a row and was removed; false otherwise. A key
	 *   repeated in the list is one key
	 *
	 * @remarks
	 * One driver call applies every row or none, and emits `remove` for each row it removed.
	 * The signal (if any) is checked at entry and at the driver's commit point; an abort ahead
	 * of the commit surfaces as `DatabaseError` `ABORTED` with no row applied.
	 */
	remove(keys: readonly Key[], options?: OperationOptions): Promise<boolean>
	/**
	 * Empties the table.
	 */
	clear(): Promise<void>
	/**
	 * Opens a fluent query builder over the table.
	 */
	query(): QueryInterface<T>
	/**
	 * Opens a forward row cursor for bulk mutation.
	 */
	cursor(): Promise<CursorInterface<T>>
}

// === Query

/**
 * Builds a read through a fluent chain.
 *
 * @remarks
 * `condition` appends one portable condition and `order` appends one portable
 * ordering term. `filter` adds a post-fetch JavaScript predicate (applied after
 * the backend read, before paging). The terminals (`collect` / `find` / `count`
 * / `aggregate`) execute against the table; each call mutates and returns the
 * same builder, so a chain reads as one statement. Every `column` is a
 * {@link FieldPath} — a string is one column, an array descends a nested value.
 */
export interface QueryInterface<T = Row> {
	/**
	 * Adds one portable condition, including its explicit connector.
	 */
	condition(input: Condition): QueryInterface<T>
	/**
	 * Adds one portable ordering term — a column and a direction.
	 */
	order(input: Order): QueryInterface<T>
	/**
	 * Adds a post-fetch JavaScript predicate.
	 */
	filter(predicate: (row: T) => boolean): QueryInterface<T>
	/**
	 * Caps the result count.
	 */
	limit(count: number): QueryInterface<T>
	/**
	 * Skips the leading rows.
	 */
	offset(count: number): QueryInterface<T>
	/**
	 * Executes the accumulated read and collects every matching row.
	 */
	collect(): Promise<readonly T[]>
	/**
	 * Executes the accumulated read and returns the first match, or `undefined`.
	 */
	find(): Promise<T | undefined>
	/**
	 * Executes the accumulated read and returns the match count.
	 */
	count(): Promise<number>
	/**
	 * Evaluates this query's conditions / filters / offset / limit lazily, row
	 * by row.
	 *
	 * @remarks
	 * `order` and its comparators are ignored (streaming yields unsorted, as
	 * rows are evaluated one at a time). Same abort semantics as
	 * {@link TableInterface.scan}: the signal (if any) is checked before each
	 * yield, and breaking out early closes the underlying source.
	 */
	stream(options?: OperationOptions): AsyncIterable<T>
	/**
	 * Executes a named aggregate over one column.
	 */
	aggregate(operation: AggregateOperation, column: FieldPath): Promise<number | undefined>
}

/**
 * Options for one fluent query over a table.
 *
 * @typeParam T - The row type the query yields
 *
 * @remarks
 * `admit` admits one raw input as a {@link QueryInput}, `aggregate` admits one raw input and one
 * raw aggregate as an aggregate {@link ReadInput}, and `select` reads the rows an input matches
 * that `accept` keeps.
 */
export interface QueryOptions<T = Row> {
	readonly admit: (input: unknown) => QueryInput
	readonly aggregate: (
		input: unknown,
		aggregate: unknown,
	) => ReadInput & { readonly aggregate: Aggregate }
	readonly select: (input: QueryInput, accept: (row: T) => boolean) => Promise<readonly T[]>
}

// === Cursor

/**
 * Walks a table's rows forward for bulk in-place mutation.
 *
 * @remarks
 * Iterates a snapshot of the table's keys taken at creation; `update` and
 * `remove` act on the row at the current position through the owning table.
 * Promise operations execute serially in invocation order, and one rejection
 * does not prevent later admitted work. `done` is `true` once iteration has
 * advanced past the last key. `close` is synchronous and terminal: it clears
 * the current value, queued work becomes a no-op, and in-flight work never
 * republishes a value after settling.
 */
export interface CursorInterface<T = Row> {
	readonly value: T | undefined
	readonly index: number
	readonly done: boolean
	/**
	 * Advances to the next present row.
	 */
	next(): Promise<void>
	/**
	 * Merges changes into the row at the current position.
	 */
	update(changes: Partial<T>): Promise<void>
	/**
	 * Deletes the row at the current position.
	 */
	remove(): Promise<void>
	/**
	 * Closes the cursor terminally, so every later operation is a no-op.
	 */
	close(): void
}

/**
 * Options for one cursor over a table's rows.
 *
 * @typeParam T - The row type the cursor yields
 *
 * @remarks
 * `read` reads one row by key, `update` merges changes into one row, and `remove` deletes one
 * row; each acts through the owning table. `track` enters one operation into the owning
 * admission ledger. `initial` opens the cursor on its first row; default: `false`, so the first
 * `next` call reaches the first row.
 */
export interface CursorOptions<T = Row> {
	readonly read: (key: Key) => Promise<T | undefined>
	readonly update: (key: Key, changes: Partial<T>) => Promise<boolean>
	readonly remove: (key: Key) => Promise<boolean>
	readonly track: <R>(operation: () => Promise<R>) => Promise<R>
	readonly initial?: boolean
}

// === Sketches

/**
 * Configures a bounded-memory DDSketch quantile estimator.
 *
 * @remarks
 * `relativeAccuracy` sets the worst-case relative error `alpha` in `(0, 1)` (default `0.01`).
 * `bins` caps each signed logarithmic store so memory stays bounded under arbitrary ranges
 * (default `960`).
 */
export interface QuantileSketchOptions {
	readonly relativeAccuracy?: number
	readonly bins?: number
}

/**
 * Captures the portable state of a {@link QuantileSketchInterface} for associative merges.
 *
 * @remarks
 * Stores signed logarithmic bin counts beside the zero bucket and exact observed extrema.
 * Each array carries contiguous bin counts starting at its paired offset index.
 */
export interface QuantileSketchSnapshot {
	readonly relativeAccuracy: number
	readonly bins: number
	readonly count: number
	readonly zero: number
	readonly min: number | undefined
	readonly max: number | undefined
	readonly positiveOffset: number
	readonly positive: readonly number[]
	readonly negativeOffset: number
	readonly negative: readonly number[]
}

/**
 * Estimates streaming quantiles with guaranteed relative accuracy over bounded memory.
 *
 * @remarks
 * Implements DDSketch with split positive and negative logarithmic stores, a zero bucket,
 * lowest-rank bin collapse at `bins`, and associative merges across compatible sketches.
 *
 * @example
 * ```ts
 * import type { QuantileSketchInterface } from '@orkestrel/database'
 *
 * declare const sketch: QuantileSketchInterface
 * sketch.add(42)
 * sketch.quantile(0.95)
 * ```
 */
export interface QuantileSketchInterface {
	readonly count: number
	readonly min: number | undefined
	readonly max: number | undefined
	readonly bytes: number
	/**
	 * Records one finite numeric observation into the sketch.
	 *
	 * @param value - Finite number to record
	 */
	add(value: number): void
	/**
	 * Estimates the value at quantile `q` in `[0, 1]`, or `undefined` when empty.
	 *
	 * @param q - Target quantile fraction in `[0, 1]`
	 * @returns Estimated quantile value clamped to `[min, max]`, or `undefined` when empty
	 */
	quantile(q: number): number | undefined
	/**
	 * Folds all observations from `other` into this sketch associatively.
	 *
	 * @param other - Compatible quantile sketch to merge
	 */
	merge(other: QuantileSketchInterface): void
	/**
	 * Clears every bin, bucket, count, and extremum in this sketch.
	 */
	clear(): void
	/**
	 * Returns an immutable portable snapshot of this sketch's stores and extrema.
	 *
	 * @returns Snapshot compatible with `merge`
	 */
	snapshot(): QuantileSketchSnapshot
}

/**
 * Configures a bounded-capacity heavy-hitter frequency sketch.
 *
 * @remarks
 * `capacity` sets the maximum number of monitored keys `k` (default `64`).
 */
export interface FrequencySketchOptions {
	readonly capacity?: number
}

/**
 * Describes one monitored key inside a {@link FrequencySketchInterface}.
 *
 * @remarks
 * Guarantees `count - error <= trueCount <= count` for every observed key in the stream.
 */
export interface FrequencyEntry {
	readonly key: string
	readonly count: number
	readonly error: number
}

/**
 * Tracks approximate top-k heavy hitters in bounded memory with exact additive error bounds.
 *
 * @remarks
 * Implements the Metwally et al. fixed-capacity counter replacement algorithm with deterministic
 * tie-breaking and associative merges, guaranteeing `count - error <= trueCount <= count`.
 *
 * @example
 * ```ts
 * import type { FrequencySketchInterface } from '@orkestrel/database'
 *
 * declare const sketch: FrequencySketchInterface
 * sketch.add('alpha')
 * sketch.top(5)
 * ```
 */
export interface FrequencySketchInterface {
	readonly capacity: number
	readonly count: number
	readonly size: number
	/**
	 * Records `weight` occurrences (default `1`) of `key`.
	 *
	 * @param key - Stream key to tally
	 * @param weight - Positive finite count increment (default `1`)
	 */
	add(key: string, weight?: number): void
	/**
	 * Returns up to `limit` monitored entries ordered by descending `count`.
	 *
	 * @param limit - Maximum entries to return (defaults to all monitored entries)
	 * @returns Frozen frequency entries sorted deterministically
	 */
	top(limit?: number): readonly FrequencyEntry[]
	/**
	 * Merges another frequency sketch into this sketch while preserving error bounds.
	 *
	 * @param other - Frequency sketch whose counters merge into this instance
	 */
	merge(other: FrequencySketchInterface): void
	/**
	 * Clears every monitored entry and resets `count` to zero.
	 */
	clear(): void
}

/**
 * Configures a HyperLogLog distinct-cardinality sketch.
 *
 * @remarks
 * `precision` sets the register exponent `p` in `[4, 16]` (`m = 2^p` byte registers;
 * default `12` = `4,096 B`, theoretical standard error `1.04 / sqrt(m) ≈ 1.625%`).
 * `snapshot` optionally hydrates a fresh sketch from a portable {@link CardinalitySketchSnapshot}.
 */
export interface CardinalitySketchOptions {
	readonly precision?: number
	readonly snapshot?: CardinalitySketchSnapshot
}

/**
 * Captures the portable state of a {@link CardinalitySketchInterface} for persistence and merges.
 *
 * @remarks
 * Matches {@link QuantileSketchSnapshot} by storing an immutable, JSON-portable
 * `readonly number[]` of length `2^precision` holding maximum leading-zero ranks (`0..(65 - precision)`).
 */
export interface CardinalitySketchSnapshot {
	readonly precision: number
	readonly count: number
	readonly registers: readonly number[]
}

/**
 * Estimates streaming distinct cardinality in bounded memory using HyperLogLog.
 *
 * @remarks
 * Uses a `Uint8Array` of `2^precision` registers with a deterministic 64-bit mixing hash,
 * small-range LinearCounting, large-range correction, and associative element-wise max merges
 * across sketches sharing the same `precision`.
 *
 * @example
 * ```ts
 * import type { CardinalitySketchInterface } from '@orkestrel/database'
 *
 * declare const sketch: CardinalitySketchInterface
 * sketch.add('row-1')
 * sketch.estimate()
 * ```
 */
export interface CardinalitySketchInterface {
	readonly precision: number
	readonly count: number
	readonly bytes: number
	/**
	 * Records one string observation into the HyperLogLog register table.
	 *
	 * @param value - String value to hash and record
	 */
	add(value: string): void
	/**
	 * Estimates the number of distinct values observed so far.
	 *
	 * @returns Estimated distinct count (`0` when empty)
	 */
	estimate(): number
	/**
	 * Folds all registers and observation counts from `other` into this sketch associatively.
	 *
	 * @param other - Compatible cardinality sketch sharing the same `precision`
	 */
	merge(other: CardinalitySketchInterface): void
	/**
	 * Clears every register and resets `count` to zero.
	 */
	clear(): void
	/**
	 * Returns an immutable JSON-portable snapshot of this sketch's registers and count.
	 *
	 * @returns Snapshot matching `QuantileSketchSnapshot` conventions
	 */
	snapshot(): CardinalitySketchSnapshot
}
