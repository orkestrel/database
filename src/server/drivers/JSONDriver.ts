import type {
	DriverInterface,
	DriverMetadata,
	Key,
	MigrationInput,
	MigrationStep,
	OperationOptions,
	Row,
	TableSchema,
	StorageInterface,
	VersionedDriverInterface,
} from '@src/core'
import {
	applyKeys,
	DatabaseError,
	DriverIterator,
	InMemoryDriver,
	checkAbort,
	cloneDriverMetadata,
	cloneMigrationInput,
	equalsValue,
	buildBatch,
	extractKey,
	isDatabaseError,
	normalizeDriverSchema,
	projectMigrationSchema,
	ScopedStorage,
	StorageJournal,
} from '@src/core'
import { decodeBase64, encodeBase64 } from '@orkestrel/codec'
import { attempt, isArray, isRecord, isString, isUint8Array, settle } from '@orkestrel/contract'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { JSONTransaction } from '../JSONTransaction.js'
import { matchesAbsentPath } from '../helpers.js'

/**
 * Implements a persistent {@link DriverInterface} backed by a single JSON file — the
 * reference {@link InMemoryDriver} plus file load / flush.
 *
 * @remarks
 * A decorator, not a reimplementation: storage primitives delegate to an inner
 * {@link InMemoryDriver}, while this layer owns persistence, writer ordering,
 * and isolated transactions. `open` loads the file into memory; every mutation (`write` /
 * `insert` / `delete` / `clear`, a list included) records its prior rows in a
 * {@link StorageJournal}, applies to memory, and flushes the whole store back once; a failed
 * flush restores the journaled rows, so memory and the file hold the same rows. The file is one JSON object, `{ metadata?: DriverMetadata, tables: {
 * [name]: rows } }` — `metadata` is present only once the store has been `stamp`ed
 * (an unstamped store omits `metadata`); a per-table array of rows, each row carrying its own
 * primary (the table contract), so the key is recovered on load with
 * {@link extractKey} and the file need not store it. Declared `blob` columns hold
 * `Uint8Array` values in memory, serialize to canonical RFC 4648 base64 strings on
 * disk through `@orkestrel/codec`, and fail closed with `DRIVER` if a stored cell
 * is neither `null`/absent nor canonical base64. The parsed JSON crosses the
 * boundary as `unknown` and is narrowed with {@link isRecord} / {@link extractKey},
 * never asserted. A read that reports no document there starts empty —
 * `ENOENT` for a plain absence, and `ENOTDIR` for a path whose parent is not a
 * directory, which no later write could find either; every other read failure or
 * invalid existing document fails closed without publication, mutation, or
 * automatic repair. It declares no `plan`, so the core engine answers every
 * query over `scan`. For development, small datasets, and portable / inspectable
 * data; for large or concurrent workloads reach for a SQLite-backed driver.
 *
 * Metadata crosses {@link cloneDriverMetadata} at parsed-file ingress, public and
 * scoped write ingress, candidate/root publication, serialization, and copy-out.
 * Callers therefore cannot mutate queued metadata, and `metadata()` always returns a
 * distinct deeply frozen snapshot. A failure in the write path ({@link
 * JSONDriver.#serialize} — `mkdir` / `writeFile` / `rename`) is wrapped and
 * rethrown as `DatabaseError` `DRIVER`, carrying the target `path` and native
 * `cause` in its context. If temporary-file cleanup also fails, the top-level
 * `DRIVER` context additionally carries `temp` and `cleanup`; a precommit abort
 * remains an `ABORTED` `DatabaseError` in `context.cause`. The fail-closed read path
 * ({@link JSONDriver.#document}) remains separate from this write-error contract.
 */
export class JSONDriver implements DriverInterface {
	readonly #path: string
	#memory: VersionedDriverInterface = new InMemoryDriver()
	#identities = new Map<string, object>()
	#schema: readonly TableSchema[] = []
	#metadata: DriverMetadata | undefined
	#flushCount = 0
	// Serializes point mutations and whole transaction callbacks. Reads await
	// the same chain and cannot observe a half-published file/memory transition.
	#chain: Promise<void> = Promise.resolve()
	// The token and candidate are present only while one isolated transaction
	// callback owns the writer. Root operations conflict instead of reaching
	// speculative state; the scoped capability checks the token on every call.
	readonly #transactions = new Set<JSONTransaction>()

	constructor(path: string) {
		this.#path = path
	}

	/**
	 * Loads the JSON file when it exists and readies each table of the schema from it.
	 *
	 * @param schema - The tables to ready
	 */
	async open(schema: readonly TableSchema[]): Promise<void> {
		this.#root()
		const owned = normalizeDriverSchema(schema)
		await this.#enqueue(() => this.#open(owned))
	}

	/**
	 * Settles every queued write, then releases the memory store.
	 */
	async close(): Promise<void> {
		this.#root()
		await this.#chain
		await this.#memory.close()
	}

	/**
	 * Reads one row by key, or one row per key for a list — `undefined` for each miss.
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
		this.#root()
		await this.#chain
		// The ternary only selects the overload; both arms make the same call.
		return isArray(keys) ? this.#memory.read(table, keys) : this.#memory.read(table, keys)
	}

	/**
	 * Writes one row at a key, or each listed row at the key of the same position, applying every
	 * row or none, then persists the file.
	 *
	 * @param table - The table to write
	 * @param keys - One key, or the keys of the rows
	 * @param rows - One row, or the rows in key order
	 * @param options - Optional abort signal, checked before the write commits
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
		this.#root()
		const entries = buildBatch(keys, rows)
		await this.#enqueue(() => this.#write(table, entries, false, options), options?.signal)
	}

	/**
	 * Inserts one row at a key, or each listed row at the key of the same position, rejecting
	 * `CONFLICT` with no row applied when a key already exists, then persists the file.
	 *
	 * @remarks
	 * That `CONFLICT` comes from the in-memory store and carries `context.duplicate` as `true`; the
	 * `CONFLICT` a root call raises while a transaction is active carries no such field.
	 *
	 * @param table - The table to write
	 * @param keys - One key, or the keys of the rows
	 * @param rows - One row, or the rows in key order
	 * @param options - Optional abort signal, checked before the insert commits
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
		this.#root()
		const entries = buildBatch(keys, rows)
		await this.#enqueue(() => this.#write(table, entries, true, options), options?.signal)
	}

	/**
	 * Deletes one row by key, or each listed row, reporting whether each row existed, then
	 * persists the file.
	 *
	 * @param table - The table to delete from
	 * @param keys - One key, or a list of keys
	 * @param options - Optional abort signal, checked before the delete commits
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
		this.#root()
		return applyKeys(keys, (listed) =>
			this.#enqueue(() => this.#delete(table, listed, options), options?.signal),
		)
	}

	/**
	 * Lists a table's keys in ascending key order.
	 *
	 * @param table - The table to list
	 * @returns The table's keys
	 */
	async keys(table: string): Promise<readonly Key[]> {
		this.#root()
		await this.#chain
		return this.#memory.keys(table)
	}

	/**
	 * Iterates a table's rows in ascending key order.
	 *
	 * @param table - The table to scan
	 * @returns The table's rows
	 */
	scan(table: string): AsyncIterable<Row> {
		return new DriverIterator(this.#scan(table)[Symbol.asyncIterator](), () => this.#root())
	}

	/**
	 * Empties a table, then persists the file.
	 *
	 * @param table - The table to empty
	 */
	async clear(table: string): Promise<void> {
		this.#root()
		await this.#enqueue(() => this.#clear(table))
	}

	/**
	 * Runs an isolated native transaction callback over a candidate memory store.
	 *
	 * @remarks
	 * Single-writer: nesting and root operations while active throw `CONFLICT`.
	 * The callback receives a capability over cloned rows, schema, and metadata.
	 * Fulfillment atomically serializes that candidate and publishes it to root
	 * memory only after file replacement succeeds. Rejection or persistence
	 * failure discards the candidate, and every captured capability call after
	 * settlement throws `CONFLICT`.
	 *
	 * @returns The callback's resolved value
	 */
	async transaction<R>(scope: (storage: StorageInterface) => Promise<R>): Promise<R> {
		this.#root()
		return this.#enqueue(() => this.#transact(scope))
	}

	/**
	 * Returns the persisted {@link DriverMetadata} as a distinct deeply frozen copy, or `undefined`
	 * when none was stamped.
	 *
	 * @returns The persisted metadata, or `undefined`
	 */
	async metadata(): Promise<DriverMetadata | undefined> {
		this.#root()
		await this.#chain
		return this.#metadata === undefined ? undefined : cloneDriverMetadata(this.#metadata)
	}

	/**
	 * Persists an owned metadata snapshot for a later `metadata()` to copy out.
	 *
	 * @remarks
	 * Root stamping conflicts while a transaction is active. The scoped
	 * {@link StorageInterface.stamp} updates candidate metadata and publishes
	 * with the candidate rows on callback fulfillment.
	 *
	 * @param metadata - The {@link DriverMetadata} to persist
	 */
	async stamp(metadata: DriverMetadata): Promise<void> {
		this.#root()
		const owned = cloneDriverMetadata(metadata)
		await this.#enqueue(() => this.#stamp(owned))
	}

	/**
	 * Applies one atomic {@link MigrationInput} through an isolated candidate.
	 *
	 * @remarks
	 * The candidate receives every plan step plus optional metadata. Its complete
	 * rows, derived schema, and metadata serialize through one atomic file
	 * replacement before root memory changes. Any migration or persistence failure
	 * therefore leaves root state and the prior file exact.
	 *
	 * @param input - The plan and optional metadata to settle together
	 */
	async migrate(input: MigrationInput): Promise<void> {
		this.#root()
		const owned = cloneMigrationInput(input)
		await this.#enqueue(() => this.#migrate(owned))
	}

	// === Private

	async *#scan(table: string): AsyncIterable<Row> {
		await this.#chain
		for await (const row of this.#memory.scan(table)) yield row
	}

	async #open(declared: readonly TableSchema[]): Promise<void> {
		const parsed = await this.#document()
		const [stored, tables] = this.#decodeDocument(parsed, declared)
		const schema = normalizeDriverSchema(stored?.schema ?? declared)
		const names = new Set(schema.map((table) => table.name))
		for (const table of schema) {
			if (!Object.hasOwn(tables, table.name)) {
				throw new DatabaseError('DRIVER', 'Stored JSON table set is invalid', {
					path: this.#path,
					table: table.name,
					aspect: 'missing',
				})
			}
		}
		const unknown = Object.keys(tables).filter((name) => !names.has(name)).length
		if (unknown > 0) {
			throw new DatabaseError('DRIVER', 'Stored JSON table set is invalid', {
				path: this.#path,
				aspect: 'unknown',
				count: unknown,
			})
		}
		const memory = new InMemoryDriver()
		await memory.open(schema)
		await this.#hydrate(memory, schema, tables)
		if (stored !== undefined) await memory.stamp(stored)
		this.#memory = memory
		this.#schema = schema
		this.#identities = this.#alignIdentities(schema)
		const metadata = await memory.metadata()
		this.#metadata = metadata === undefined ? undefined : cloneDriverMetadata(metadata)
	}

	async #migrate(input: MigrationInput): Promise<void> {
		const candidate = await this.#clone()
		const identities = this.#projectIdentities(this.#identities, input.plan.steps)
		const schema = await this.#apply(candidate, this.#schema, input)
		const metadata = await candidate.metadata()
		await this.#serialize(undefined, candidate, schema, metadata)
		this.#memory = candidate
		this.#identities = identities
		this.#schema = schema
		this.#metadata = metadata === undefined ? undefined : cloneDriverMetadata(metadata)
	}

	async #apply(
		memory: VersionedDriverInterface,
		current: readonly TableSchema[],
		input: MigrationInput,
	): Promise<readonly TableSchema[]> {
		const schema = projectMigrationSchema(current, input.plan.steps)
		if (
			input.metadata !== undefined &&
			!equalsValue(normalizeDriverSchema(input.metadata.schema), schema)
		) {
			throw new DatabaseError('MIGRATION', 'Migration metadata schema does not match the plan', {
				projected: schema,
				metadata: input.metadata.schema,
			})
		}
		await memory.migrate(input)
		return schema
	}

	async #transact<R>(scope: (storage: StorageInterface) => Promise<R>): Promise<R> {
		this.#root()
		const candidate = await this.#clone()
		const token = new JSONTransaction(candidate, {
			schema: this.#schema,
			identities: this.#identities,
		})
		this.#transactions.add(token)
		try {
			const value = await scope(this.#capability(token))
			const schema = token.schema
			const identities = token.identities
			token.stop()
			const metadata = await candidate.metadata()
			await this.#serialize(undefined, candidate, schema, metadata)
			this.#memory = candidate
			this.#identities = new Map(identities)
			this.#schema = schema
			this.#metadata = metadata === undefined ? undefined : cloneDriverMetadata(metadata)
			return value
		} finally {
			token.stop()
			this.#transactions.delete(token)
		}
	}

	async #clone(): Promise<VersionedDriverInterface> {
		const candidate = new InMemoryDriver()
		await candidate.open(this.#schema)
		for (const table of this.#schema) {
			for await (const row of this.#memory.scan(table.name)) {
				const key = extractKey(row, table.primary)
				if (key !== undefined) await candidate.write(table.name, key, row)
			}
		}
		if (this.#metadata !== undefined) {
			await candidate.stamp(cloneDriverMetadata(this.#metadata))
		}
		return candidate
	}

	#capability(token: JSONTransaction): StorageInterface {
		// The candidate store answers the scope, wrapped once in the scope's lifetime boundary.
		const memory = token.memory
		return new ScopedStorage(
			{
				read: memory.read.bind(memory),
				write: memory.write.bind(memory),
				insert: memory.insert.bind(memory),
				delete: memory.delete.bind(memory),
				keys: memory.keys.bind(memory),
				scan: memory.scan.bind(memory),
				clear: memory.clear.bind(memory),
				migrate: this.#migrateCandidate.bind(this, token),
				metadata: this.#metadataCandidate.bind(this, token),
				stamp: this.#stampCandidate.bind(this, token),
			},
			() => {
				this.#requireCandidate(token)
			},
		)
	}

	async #migrateCandidate(token: JSONTransaction, input: MigrationInput): Promise<void> {
		const memory = this.#requireCandidate(token)
		const schema = token.schema
		const identities = token.identities
		const owned = cloneMigrationInput(input)
		const projected = this.#projectIdentities(identities, owned.plan.steps)
		token.project(await this.#apply(memory, schema, owned), projected)
	}

	async #metadataCandidate(token: JSONTransaction): Promise<DriverMetadata | undefined> {
		const metadata = await this.#requireCandidate(token).metadata()
		return metadata === undefined ? undefined : cloneDriverMetadata(metadata)
	}

	async #stampCandidate(token: JSONTransaction, metadata: DriverMetadata): Promise<void> {
		const memory = this.#requireCandidate(token)
		const owned = cloneDriverMetadata(metadata)
		await memory.stamp(owned)
	}

	#requireCandidate(token: JSONTransaction): VersionedDriverInterface {
		if (!this.#transactions.has(token)) {
			throw new DatabaseError('CONFLICT', 'Transaction scope has settled')
		}
		return token.memory
	}

	#alignIdentities(schema: readonly TableSchema[]): Map<string, object> {
		const aligned = new Map<string, object>()
		for (const table of schema) {
			aligned.set(table.name, this.#identities.get(table.name) ?? {})
		}
		return aligned
	}

	#projectIdentities(
		identities: ReadonlyMap<string, object>,
		steps: readonly MigrationStep[],
	): Map<string, object> {
		const projected = new Map(identities)
		for (const step of steps) {
			if (step.operation === 'table.add') projected.set(step.table.name, {})
			if (step.operation === 'table.remove') projected.delete(step.table)
		}
		return projected
	}

	#root(): void {
		if (this.#transactions.size !== 0) {
			throw new DatabaseError('CONFLICT', 'A transaction is active on this driver')
		}
	}

	// Read and parse without publishing state. Absence is what the host reports when
	// nothing is there to read: ENOENT for a plain absence, and ENOTDIR for a path
	// whose parent is not a directory. The second is absence in the stronger sense —
	// no file can exist at that name — and hosts disagree on which of the two they
	// return for it, so reading only ENOENT made the same tree open on one host and
	// fail closed on another. Every existing unreadable or syntactically invalid file
	// still fails closed, which is what this branch is for.
	#decodeDocument(
		parsed: unknown,
		declared: readonly TableSchema[],
	): readonly [DriverMetadata | undefined, Readonly<Record<string, unknown>>] {
		if (parsed === undefined) {
			return [
				undefined,
				Object.fromEntries(Iterator.from(declared).map((table) => [table.name, []])),
			]
		}
		if (
			!isRecord(parsed) ||
			!Object.hasOwn(parsed, 'tables') ||
			Object.keys(parsed).some((key) => key !== 'tables' && key !== 'metadata')
		) {
			throw new DatabaseError('DRIVER', 'Stored JSON database document is invalid', {
				path: this.#path,
				aspect: 'document',
			})
		}
		if (!isRecord(parsed.tables)) {
			throw new DatabaseError('DRIVER', 'Stored JSON tables are invalid', {
				path: this.#path,
				aspect: 'tables',
			})
		}
		const tables = parsed.tables
		if (Object.hasOwn(parsed, 'metadata')) {
			try {
				return [cloneDriverMetadata(parsed.metadata), tables]
			} catch {
				const cause = new DatabaseError('VALIDATION', 'Stored JSON metadata failed validation', {
					path: 'metadata',
				})
				throw new DatabaseError('DRIVER', 'Stored JSON metadata is invalid', {
					path: this.#path,
					aspect: 'metadata',
					cause,
				})
			}
		}
		return [undefined, tables]
	}

	async #document(): Promise<unknown> {
		const raw = await this.#readDocument()
		if (raw === undefined) return undefined
		try {
			return JSON.parse(raw)
		} catch {
			throw new DatabaseError('DRIVER', 'Stored JSON database is invalid JSON', {
				path: this.#path,
				aspect: 'syntax',
			})
		}
	}

	async #readDocument(): Promise<string | undefined> {
		const read = await settle(() => readFile(this.#path, 'utf-8'))
		if (read.success) return read.value
		if (matchesAbsentPath(read.error)) return undefined
		throw new DatabaseError('DRIVER', 'Failed to read the JSON database file', {
			path: this.#path,
			cause: read.error,
		})
	}

	// Validate and hydrate only into the local candidate memory. The caller
	// publishes that candidate after every selected table and row succeeds.
	async #hydrate(
		memory: VersionedDriverInterface,
		schema: readonly TableSchema[],
		tables: Readonly<Record<string, unknown>>,
	): Promise<void> {
		for (const table of schema) {
			const rows = tables[table.name]
			if (!isArray(rows)) {
				throw new DatabaseError('DRIVER', 'Stored JSON table is invalid', {
					path: this.#path,
					table: table.name,
					aspect: 'container',
				})
			}
			const blobColumns = table.columns
				.filter((column) => column.storage === 'blob')
				.map((column) => column.name)
			const keys = new Set<Key>()
			for (const [index, entry] of rows.entries()) {
				if (!isRecord(entry)) {
					throw new DatabaseError('DRIVER', 'Stored JSON row is invalid', {
						path: this.#path,
						table: table.name,
						index,
						aspect: 'record',
					})
				}
				const key = extractKey(entry, table.primary)
				if (key === undefined) {
					throw new DatabaseError('DRIVER', 'Stored JSON row is invalid', {
						path: this.#path,
						table: table.name,
						index,
						aspect: 'primary',
					})
				}
				if (keys.has(key)) {
					throw new DatabaseError('DRIVER', 'Stored JSON row is invalid', {
						path: this.#path,
						table: table.name,
						index,
						aspect: 'duplicate',
					})
				}
				keys.add(key)
				await memory.write(table.name, key, this.#decodeRow(table, entry, index, blobColumns))
			}
		}
	}

	// Queue a nontransactional operation behind #chain.
	async #enqueue<R>(operation: () => Promise<R>, signal?: AbortSignal): Promise<R> {
		checkAbort(signal)
		const cleanup = new AbortController()
		const next = this.#chain.then(async () => {
			cleanup.abort()
			checkAbort(signal)
			return operation()
		})
		this.#chain = next.then(
			() => {},
			() => {},
		)
		if (signal === undefined) return next
		return new Promise<R>((resolve, reject) => {
			signal.addEventListener(
				'abort',
				() => {
					const aborted = attempt(() => checkAbort(signal))
					if (!aborted.success) reject(aborted.error)
				},
				{ once: true, signal: cleanup.signal },
			)
			next.then(
				(result) => {
					cleanup.abort()
					resolve(result)
				},
				(error) => {
					cleanup.abort()
					reject(error)
				},
			)
		})
	}

	// Apply every entry to memory through a journal and flush once; a failed flush restores the
	// entries' prior rows, so memory and the file keep the same rows.
	async #write(
		table: string,
		entries: ReadonlyArray<readonly [Key, Row]>,
		insert: boolean,
		options: OperationOptions | undefined,
	): Promise<void> {
		const keys = entries.map(([key]) => key)
		const rows = entries.map(([, row]) => row)
		// An empty batch changes no row: refuse an unknown table or an abort, and leave the file.
		if (entries.length === 0) {
			await this.#memory.write(table, keys, rows, options)
			return
		}
		const journal = new StorageJournal(this.#memory)
		if (insert) await journal.insert(table, keys, rows, options)
		else await journal.write(table, keys, rows, options)
		await this.#persist(journal, options?.signal)
	}

	async #delete(
		table: string,
		keys: readonly Key[],
		options: OperationOptions | undefined,
	): Promise<readonly boolean[]> {
		const journal = new StorageJournal(this.#memory)
		const removed = await journal.delete(table, keys, options)
		// A delete that removed no row leaves the file as it is.
		if (removed.includes(true)) await this.#persist(journal, options?.signal)
		else checkAbort(options?.signal)
		return removed
	}

	// Flush the table as empty ahead of clearing memory, so a failed flush leaves memory holding
	// every row it held; the empty list read refuses an unknown table first.
	async #clear(table: string): Promise<void> {
		await this.#memory.read(table, [])
		await this.#serialize(undefined, this.#memory, this.#schema, this.#metadata, table)
		await this.#memory.clear(table)
	}

	async #persist(journal: StorageJournal, signal?: AbortSignal): Promise<void> {
		try {
			await this.#serialize(signal)
		} catch (error) {
			await journal.restore()
			throw error
		}
	}

	async #stamp(metadata: DriverMetadata): Promise<void> {
		const previous = this.#metadata
		this.#metadata = cloneDriverMetadata(metadata)
		try {
			await this.#serialize()
		} catch (error) {
			this.#metadata = previous
			throw error
		}
	}

	// Drain every declared table's rows from memory (in key order) and write the
	// whole store back as one pretty-printed JSON object, creating the directory.
	//
	// @remarks
	// Written atomically: the payload lands in a sibling temp file (same directory,
	// so the platform rename is atomic) and is then renamed onto `#path`. A crash
	// mid-flush can no longer truncate or corrupt the previous good file — POSIX
	// `rename` replaces the destination in one indivisible step, so a reader always
	// sees either the old file or the fully-written new one, never a partial write.
	// `#enqueue` serializes calls to this method through `#chain` — each job awaits
	// its predecessor before draining `#memory` and writing, so the payload always
	// reflects the latest memory state. Without this, overlapping flushes triggered
	// by non-awaited concurrent mutations could serialize out of order and persist a
	// stale snapshot as the "latest" file. `metadata` is included in the payload only
	// once the store has been stamped; an unstamped store omits it. Metadata is cloned before the
	// first scan so this serialization owns one validated immutable snapshot.
	// A lone write-path failure becomes `DRIVER` after cleanup succeeds, while a
	// precommit abort retains `ABORTED`. If cleanup also fails, the top-level
	// `DRIVER` context carries `path`, `temp`, the mapped/original `cause`, and
	// `cleanup`.
	async #serialize(
		signal?: AbortSignal,
		memory = this.#memory,
		schema = this.#schema,
		metadata = this.#metadata,
		cleared?: string,
	): Promise<void> {
		const owned = metadata === undefined ? undefined : cloneDriverMetadata(metadata)
		const tables: Record<string, readonly Row[]> = {}
		checkAbort(signal)
		for (const table of schema) {
			const rows: Row[] = []
			if (table.name === cleared) {
				tables[table.name] = rows
				continue
			}
			const blobColumns = table.columns
				.filter((column) => column.storage === 'blob')
				.map((column) => column.name)
			for await (const row of memory.scan(table.name)) {
				checkAbort(signal)
				rows.push(this.#encodeRow(table, row, blobColumns))
			}
			tables[table.name] = rows
		}
		checkAbort(signal)
		this.#flushCount += 1
		const temp = `${this.#path}.${process.pid}.${this.#flushCount}.tmp`
		const payload = owned === undefined ? { tables } : { metadata: owned, tables }
		try {
			await mkdir(dirname(this.#path), { recursive: true })
			const serialized = JSON.stringify(payload, null, 2)
			checkAbort(signal)
			await writeFile(temp, serialized, {
				encoding: 'utf-8',
				flush: true,
				signal,
			})
			checkAbort(signal)
		} catch (error) {
			const aborted = attempt(() => checkAbort(signal))
			await this.#persistFailure(aborted.success ? error : aborted.error, temp)
		}
		const renamed = await settle(() => rename(temp, this.#path))
		if (!renamed.success) await this.#persistFailure(renamed.error, temp)
	}

	#encodeRow(table: TableSchema, row: Row, blobColumns: readonly string[]): Row {
		if (blobColumns.length === 0) return row
		const encoded: Record<string, unknown> = { ...row }
		for (const column of blobColumns) {
			if (!Object.hasOwn(row, column)) continue
			const value = row[column]
			if (value === undefined || value === null) continue
			if (!isUint8Array(value)) {
				throw new DatabaseError('DRIVER', 'Declared blob column must hold a Uint8Array', {
					path: this.#path,
					table: table.name,
					column,
					aspect: 'blob',
				})
			}
			encoded[column] = encodeBase64(value)
		}
		return encoded
	}

	#decodeRow(
		table: TableSchema,
		entry: Readonly<Record<string, unknown>>,
		index: number,
		blobColumns: readonly string[],
	): Row {
		if (blobColumns.length === 0) return entry
		const decoded: Record<string, unknown> = { ...entry }
		for (const column of blobColumns) {
			if (!Object.hasOwn(entry, column)) continue
			const value = entry[column]
			if (value === undefined || value === null) continue
			if (!isString(value)) {
				throw new DatabaseError('DRIVER', 'Stored JSON blob value is not a base64 string', {
					path: this.#path,
					table: table.name,
					index,
					column,
					aspect: 'blob',
				})
			}
			const bytes = decodeBase64(value)
			if (bytes === undefined) {
				throw new DatabaseError('DRIVER', 'Stored JSON blob value is invalid base64', {
					path: this.#path,
					table: table.name,
					index,
					column,
					aspect: 'blob',
				})
			}
			decoded[column] = bytes
		}
		return decoded
	}

	async #persistFailure(cause: unknown, temp: string): Promise<never> {
		const cleaned = await settle(() => rm(temp, { force: true }))
		// A temp file that cannot exist was never left behind, so removing it did
		// not fail in the sense this branch reports. `force` already absorbs
		// ENOENT; ENOTDIR reaches here when the write failed before the temp was
		// created because its parent is not a directory, and reporting `temp` and
		// `cleanup` there would name residue that is not on disk.
		if (!cleaned.success && !matchesAbsentPath(cleaned.error)) {
			throw new DatabaseError('DRIVER', 'Failed to persist and clean the database file', {
				path: this.#path,
				temp,
				cause,
				cleanup: cleaned.error,
			})
		}
		if (isDatabaseError(cause) && cause.code === 'ABORTED') throw cause
		throw new DatabaseError('DRIVER', 'Failed to persist the database file', {
			path: this.#path,
			cause,
		})
	}
}
