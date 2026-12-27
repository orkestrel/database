import type {
	DriverMetadata,
	Key,
	MigrationInput,
	MigrationStep,
	OperationOptions,
	Row,
	StorageOperation,
	TableSchema,
	VersionedDriverInterface,
} from '../types.js'
import { cloneDriverMetadata, cloneMigrationInput, normalizeDriverSchema } from '../cloners.js'
import { isArray } from '@orkestrel/contract'
import { DatabaseError } from '../errors.js'
import {
	bindRowKey,
	checkAbort,
	compareValues,
	computeFirstIndexes,
	computeRemoved,
	equalsValue,
	buildBatch,
	migrateRows,
} from '../helpers.js'
import { projectMigrationSchema } from '../compilers.js'

/**
 * Implements the reference {@link VersionedDriverInterface} — nested maps, no I/O.
 *
 * @remarks
 * The in-between made concrete: it runs identically in a browser or on a server,
 * so it is the storage behind tests, ephemeral caches, and any code that wants
 * the database API without a persistent backend. Rows are deep-copied (through
 * `structuredClone`) in and out — at `write`, `insert`, `read`, and `scan` — so a caller
 * mutating a nested field of an input row or a returned row can never perturb stored state;
 * a shallow `{ ...row }` spread
 * would still share nested object/array references. Metadata instead routes
 * through `cloneDriverMetadata`: `stamp` and migration snapshot exact JSON at
 * ingress, and `metadata` returns a distinct deeply frozen owned copy. A list write or insert
 * clones and checks every row ahead of the first store change, so it applies every row or
 * none. It declares no `transaction`; the core's journal carries a scope over it. `scan` and
 * `keys` yield in key order — sorted by the core {@link compareValues} total
 * order, the same contract the SQLite (`ORDER BY`) and IndexedDB (key-ordered
 * reads) backends honor, so an unordered read agrees across every backend rather
 * than leaking Map insertion order. A persistent backend (IndexedDB, SQLite)
 * implements the same required methods over real storage.
 */
export class InMemoryDriver implements VersionedDriverInterface {
	readonly #tables = new Map<string, Map<Key, Row>>()
	// Each store's keys in key order, maintained copy-on-write on write, insert, delete, and clear.
	readonly #orders = new WeakMap<Map<Key, Row>, readonly Key[]>()
	#schema: readonly TableSchema[] = []
	#metadata: DriverMetadata | undefined

	/**
	 * Readies one empty store for each table of the schema, keeping the stores it already holds.
	 *
	 * @param schema - The tables to ready
	 */
	async open(schema: readonly TableSchema[]): Promise<void> {
		const owned = normalizeDriverSchema(schema)
		const deployed = normalizeDriverSchema(this.#metadata?.schema ?? owned)
		for (const table of deployed) {
			if (!this.#tables.has(table.name)) this.#tables.set(table.name, new Map())
		}
		this.#schema = deployed
	}

	/**
	 * Releases the backend; the in-memory driver holds no resource, so it does nothing.
	 */
	async close(): Promise<void> {}

	/**
	 * Reads one deep-copied row by key, or one per key for a list — `undefined` for each miss.
	 *
	 * @param table - The table to read
	 * @param keys - One key, or a list of keys
	 * @returns The row, or one row per listed key
	 */
	read(table: string, key: Key): Promise<Row | undefined>
	read(table: string, keys: readonly Key[]): Promise<ReadonlyArray<Row | undefined>>
	async read(
		table: string,
		keys: Key | readonly Key[],
	): Promise<Row | undefined | ReadonlyArray<Row | undefined>> {
		const store = this.#store(table)
		if (!isArray(keys)) return this.#clone(store.get(keys))
		return keys.map((key) => this.#clone(store.get(key)))
	}

	/**
	 * Writes one row at a key, or each listed row at the key of the same position, applying every
	 * row or none.
	 *
	 * @param table - The table to write
	 * @param keys - One key, or the keys of the rows
	 * @param rows - One row, or the rows in key order
	 * @param options - Optional abort signal, checked ahead of the write
	 */
	write(
		table: string,
		keys: readonly Key[],
		rows: readonly Row[],
		options?: OperationOptions,
	): Promise<void>
	write(table: string, key: Key, row: Row, options?: OperationOptions): Promise<void>
	async write(
		table: string,
		keys: Key | readonly Key[],
		rows: Row | readonly Row[],
		options?: OperationOptions,
	): Promise<void> {
		const entries = buildBatch(keys, rows)
		checkAbort(options?.signal)
		this.#apply(table, this.#own(table, entries))
	}

	/**
	 * Inserts one row at a key, or each listed row at the key of the same position, rejecting
	 * `CONFLICT` with no row applied when a key already exists.
	 *
	 * @remarks
	 * That `CONFLICT` carries `context.duplicate` as `true`, beside the `table` and the taken `key`.
	 *
	 * @param table - The table to write
	 * @param keys - One key, or the keys of the rows
	 * @param rows - One row, or the rows in key order
	 * @param options - Optional abort signal, checked ahead of the insert
	 */
	insert(
		table: string,
		keys: readonly Key[],
		rows: readonly Row[],
		options?: OperationOptions,
	): Promise<void>
	insert(table: string, key: Key, row: Row, options?: OperationOptions): Promise<void>
	async insert(
		table: string,
		keys: Key | readonly Key[],
		rows: Row | readonly Row[],
		options?: OperationOptions,
	): Promise<void> {
		const entries = buildBatch(keys, rows)
		checkAbort(options?.signal)
		const store = this.#store(table)
		const listed = entries.map(([key]) => key)
		const first = computeFirstIndexes(listed)
		const taken = listed.find((key, index) => store.has(key) || first.get(key) !== index)
		if (taken !== undefined) {
			throw new DatabaseError('CONFLICT', `Row '${taken}' already exists in table '${table}'`, {
				table,
				key: taken,
				duplicate: true,
			})
		}
		this.#apply(table, this.#own(table, entries))
	}

	/**
	 * Deletes one row by key, or each listed row, reporting whether each row existed.
	 *
	 * @param table - The table to delete from
	 * @param keys - One key, or a list of keys
	 * @param options - Optional abort signal, checked ahead of the delete
	 * @returns Whether the row existed, or one answer per listed key
	 */
	delete(table: string, key: Key, options?: OperationOptions): Promise<boolean>
	delete(
		table: string,
		keys: readonly Key[],
		options?: OperationOptions,
	): Promise<readonly boolean[]>
	async delete(
		table: string,
		keys: Key | readonly Key[],
		options?: OperationOptions,
	): Promise<boolean | readonly boolean[]> {
		checkAbort(options?.signal)
		const store = this.#store(table)
		const present = isArray(keys) ? keys.map((key) => store.has(key)) : [store.has(keys)]
		if (present.includes(true)) {
			const kept = this.#orders.get(store)
			if (kept !== undefined) {
				const removed = new Set<Key>(
					isArray(keys)
						? keys.map((key) => (Object.is(key, -0) ? 0 : key))
						: [Object.is(keys, -0) ? 0 : keys],
				)
				this.#orders.set(store, Object.freeze(kept.filter((key) => !removed.has(key))))
			}
		}
		if (!isArray(keys)) return store.delete(keys)
		for (const key of keys) store.delete(key)
		return computeRemoved(keys, present)
	}

	/**
	 * Lists a table's keys in ascending key order.
	 *
	 * @param table - The table to list
	 * @returns The table's keys
	 */
	async keys(table: string): Promise<readonly Key[]> {
		return [...this.#ordered(table)]
	}

	/**
	 * Iterates a table's rows in ascending key order, each a deep copy.
	 *
	 * @param table - The table to scan
	 * @returns The table's rows
	 */
	async *scan(table: string): AsyncIterable<Row> {
		const store = this.#store(table)
		for (const key of this.#ordered(table)) {
			const row = store.get(key)
			if (row !== undefined) yield structuredClone(row)
		}
	}

	/**
	 * Empties a table.
	 *
	 * @param table - The table to empty
	 */
	async clear(table: string): Promise<void> {
		const store = this.#store(table)
		store.clear()
		this.#orders.delete(store)
	}

	/**
	 * Executes a pre-validated list of storage mutations atomically against cloned store maps and
	 * publishes the updated maps only after every operation succeeds.
	 *
	 * @param operations - Ordered storage mutations across declared tables
	 * @param options - Optional abort signal, checked before execution
	 * @returns One list per operation in order: per-key existence booleans for `'delete'` entries
	 * and an empty list for `'write'`, `'insert'`, and `'clear'` entries
	 */
	async batch(
		operations: readonly StorageOperation[],
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>> {
		checkAbort(options?.signal)
		if (operations.length === 0) return []
		for (const op of operations) {
			this.#store(op.table)
			if (op.operation === 'write' || op.operation === 'insert') {
				buildBatch(op.keys, op.rows)
			}
		}
		const staged = new Map<string, Map<Key, Row>>()
		const results: Array<readonly boolean[]> = []
		for (const op of operations) {
			const existing = staged.get(op.table)
			const store = existing ?? new Map(this.#store(op.table))
			if (existing === undefined) staged.set(op.table, store)
			if (op.operation === 'write') {
				const entries = this.#own(op.table, buildBatch(op.keys, op.rows))
				for (const [rawKey, row] of entries) {
					store.set(Object.is(rawKey, -0) ? 0 : rawKey, row)
				}
				results.push([])
			} else if (op.operation === 'insert') {
				const entries = this.#own(op.table, buildBatch(op.keys, op.rows))
				const listed = entries.map(([key]) => (Object.is(key, -0) ? 0 : key))
				const first = computeFirstIndexes(listed)
				const taken = listed.find((key, index) => store.has(key) || first.get(key) !== index)
				if (taken !== undefined) {
					throw new DatabaseError(
						'CONFLICT',
						`Row '${taken}' already exists in table '${op.table}'`,
						{ table: op.table, key: taken, duplicate: true },
					)
				}
				for (const [rawKey, row] of entries) {
					store.set(Object.is(rawKey, -0) ? 0 : rawKey, row)
				}
				results.push([])
			} else if (op.operation === 'delete') {
				const present = op.keys.map((rawKey) => store.has(Object.is(rawKey, -0) ? 0 : rawKey))
				for (const rawKey of op.keys) store.delete(Object.is(rawKey, -0) ? 0 : rawKey)
				results.push(computeRemoved(op.keys, present))
			} else {
				store.clear()
				results.push([])
			}
		}
		for (const [name, store] of staged) {
			this.#tables.set(name, store)
			this.#orders.delete(store)
		}
		return results
	}

	/**
	 * Returns the persisted {@link DriverMetadata}, or `undefined` when the store has
	 * never been stamped.
	 *
	 * @remarks
	 * In-process only — the metadata lives in this instance's memory, exactly
	 * like the rest of this driver's storage. The returned value is a distinct
	 * deeply frozen owned snapshot. A driver-conformance-valid implementation of
	 * the optional `metadata` / `stamp` pair.
	 *
	 * @returns The last-stamped {@link DriverMetadata}, or `undefined`
	 */
	async metadata(): Promise<DriverMetadata | undefined> {
		return this.#metadata === undefined ? undefined : cloneDriverMetadata(this.#metadata)
	}

	/**
	 * Persists an owned snapshot for a later `metadata()` to return.
	 *
	 * @param metadata - The {@link DriverMetadata} to persist
	 */
	async stamp(metadata: DriverMetadata): Promise<void> {
		this.#metadata = cloneDriverMetadata(metadata)
	}

	/**
	 * Applies a {@link Migration} plan's steps against the in-memory store.
	 *
	 * @remarks
	 * Steps apply against an isolated candidate. Rows, schema changes, and
	 * optional metadata publish together only after the whole request succeeds.
	 *
	 * @param input - The migration plan and optional metadata to settle atomically
	 */
	async migrate(input: MigrationInput): Promise<void> {
		const owned = cloneMigrationInput(input)
		const schema = projectMigrationSchema(this.#schema, owned.plan.steps)
		if (
			owned.metadata !== undefined &&
			!equalsValue(normalizeDriverSchema(owned.metadata.schema), schema)
		) {
			throw new DatabaseError('MIGRATION', 'Migration metadata schema does not match the plan', {
				projected: schema,
				metadata: owned.metadata.schema,
			})
		}
		const candidate = this.#copy(this.#tables)
		for (const step of owned.plan.steps) this.#migrate(candidate, step)
		this.#tables.clear()
		for (const [name, store] of candidate) this.#tables.set(name, store)
		this.#schema = schema
		if (owned.metadata !== undefined) this.#metadata = owned.metadata
	}

	// Copy a stored row out, so a caller mutating it never reaches stored state.
	#clone(row: Row | undefined): Row | undefined {
		return row === undefined ? undefined : structuredClone(row)
	}

	// Bind and clone every entry ahead of the first store change, so a row that cannot be
	// cloned refuses the whole batch.
	#own(
		table: string,
		entries: ReadonlyArray<readonly [Key, Row]>,
	): ReadonlyArray<readonly [Key, Row]> {
		const primary = this.#table(table).primary
		return entries.map(
			([key, row]) => [key, structuredClone(bindRowKey(row, primary, key))] as const,
		)
	}

	#apply(table: string, entries: ReadonlyArray<readonly [Key, Row]>): void {
		const store = this.#store(table)
		const kept = this.#orders.get(store)
		if (kept === undefined) {
			for (const [key, row] of entries) store.set(key, row)
			return
		}
		const added: Key[] = []
		const seen = new Set<Key>()
		for (const [rawKey, row] of entries) {
			const key = Object.is(rawKey, -0) ? 0 : rawKey
			if (!store.has(key) && !seen.has(key)) {
				seen.add(key)
				added.push(key)
			}
			store.set(key, row)
		}
		if (added.length > 0) this.#orders.set(store, this.#insertKeys(kept, added))
	}

	#insertKeys(kept: readonly Key[], added: Key[]): readonly Key[] {
		if (added.length === 1) {
			const [single] = added
			if (single === undefined) return kept
			const next = kept.slice()
			next.splice(this.#lowerBound(kept, single), 0, single)
			return Object.freeze(next)
		}
		return Object.freeze([...kept, ...added.sort(compareValues)].sort(compareValues))
	}

	#lowerBound(keys: readonly Key[], target: Key, low = 0, high = keys.length): number {
		if (low >= high) return low
		const mid = (low + high) >>> 1
		const value = keys[mid]
		return value !== undefined && compareValues(value, target) < 0
			? this.#lowerBound(keys, target, mid + 1, high)
			: this.#lowerBound(keys, target, low, mid)
	}

	// A table's keys in key order — the contract `scan` and `keys` yield in.
	// `compareValues` is the core total order (number < string, natural within),
	// matching the SQLite `ORDER BY` and IndexedDB key-range orderings. The sort runs once per
	// key set; a migration publishes fresh stores, so it starts with no kept order.
	#ordered(table: string): readonly Key[] {
		const store = this.#store(table)
		const kept = this.#orders.get(store)
		if (kept !== undefined) return kept
		const ordered = Object.freeze([...store.keys()].sort(compareValues))
		this.#orders.set(store, ordered)
		return ordered
	}

	// A migration step's table must already exist — unlike `#store`, a missing
	// table here is a MIGRATION error rather than an as-yet-untouched table.
	#require(tables: Map<string, Map<Key, Row>>, table: string): Map<Key, Row> {
		const store = tables.get(table)
		if (store === undefined) {
			throw new DatabaseError('MIGRATION', `migrate: unknown table '${table}'`, { table })
		}
		return store
	}

	#copy(tables: Map<string, Map<Key, Row>>): Map<string, Map<Key, Row>> {
		const copy = new Map<string, Map<Key, Row>>()
		for (const [name, store] of tables) {
			const cloned = new Map<Key, Row>()
			for (const [key, row] of store) cloned.set(key, structuredClone(row))
			copy.set(name, cloned)
		}
		return copy
	}

	#table(name: string): TableSchema {
		const schema = this.#schema.find((table) => table.name === name)
		if (schema === undefined) {
			throw new DatabaseError('NOT_FOUND', `Unknown table '${name}'`, { table: name })
		}
		return schema
	}

	#migrate(tables: Map<string, Map<Key, Row>>, step: MigrationStep): void {
		switch (step.operation) {
			case 'table.add':
				if (!tables.has(step.table.name)) tables.set(step.table.name, new Map())
				break
			case 'table.remove':
				this.#require(tables, step.table)
				tables.delete(step.table)
				break
			case 'column.add':
			case 'column.remove': {
				const store = this.#require(tables, step.table)
				const rows = [...store.entries()]
				const migrated = migrateRows(
					rows.map(([, row]) => row),
					[step],
				)
				for (const [index, [key]] of rows.entries()) {
					const row = migrated[index]
					if (row === undefined) {
						throw new DatabaseError('MIGRATION', 'migrate: transformed row is missing', {
							table: step.table,
							index,
						})
					}
					store.set(key, row)
				}
				break
			}
			case 'index.add':
			case 'index.remove':
				this.#require(tables, step.table)
				break
		}
	}

	// Resolve only a declared table. `open` creates every backing map,
	// so a missing map is a lookup failure rather than an implicit declaration.
	#store(table: string): Map<Key, Row> {
		this.#table(table)
		const store = this.#tables.get(table)
		if (store === undefined) {
			throw new DatabaseError('NOT_FOUND', `Table '${table}' has no backing store`, { table })
		}
		return store
	}
}
