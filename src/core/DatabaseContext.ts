import type { Result } from '@orkestrel/contract'
import type { EmitterErrorHandler, EmitterInterface } from '@orkestrel/emitter'
import type {
	DatabaseContextInterface,
	DatabaseEventMap,
	DatabaseOptions,
	DatabaseStatus,
	DriverInterface,
	DriverMetadata,
	Migration,
	MigrationInput,
	OperationOptions,
	StorageInterface,
	StorageOperation,
	TableSchema,
	TransactionScopeInterface,
} from './types.js'
import {
	attempt,
	defaultOption,
	isFunction,
	isNumber,
	isObject,
	isRecord,
	isString,
	optionalOption,
	pickDefined,
	requiredOption,
	resolveOptionFields,
} from '@orkestrel/contract'
import { Emitter } from '@orkestrel/emitter'
import { DatabaseError } from './errors.js'
import { normalizeDriverSchema } from './cloners.js'
import { planMigration } from './compilers.js'
import { checkAbort, deriveOptionError, equalsValue } from './helpers.js'
import { isIndexMap, isPrimaryMap } from './validators.js'
import { StorageJournal } from './StorageJournal.js'
import { TransactionScope } from './TransactionScope.js'

/**
 * Owns the internal shared state behind every typed view of one database.
 *
 * @remarks
 * A context owns the driver, merged physical schema, lifecycle, observation,
 * migration, and single transaction admission. {@link Database} is the
 * consumer-facing typed view over it.
 *
 * @example
 * ```ts
 * const context = new DatabaseContext({ driver: createInMemoryDriver(), tables: {} })
 * context.register([])
 * await context.open()
 * context.status // 'open'
 * ```
 */
export class DatabaseContext implements DatabaseContextInterface {
	readonly #driver: DriverInterface
	readonly #name: string
	readonly #version: number | undefined
	readonly #error: EmitterErrorHandler | undefined
	readonly #emitter: Emitter<DatabaseEventMap>
	readonly #operations = new Set<Promise<unknown>>()
	#schema: readonly TableSchema[] = []
	readonly #transactions = new Set<TransactionScopeInterface>()
	#status: DatabaseStatus = 'idle'
	#ready: Promise<void> | undefined
	#closing: Promise<void> | undefined
	#failure: { readonly error: unknown } | undefined

	constructor(options: DatabaseOptions) {
		// The caller's own bag resolves against every declared key, so an unknown key is refused.
		const { name } = resolveOptionFields(
			options,
			{
				on: optionalOption(isRecord),
				error: optionalOption(isFunction),
				driver: requiredOption(isObject),
				tables: requiredOption(isRecord),
				primary: optionalOption(isPrimaryMap),
				indexes: optionalOption(isIndexMap),
				name: defaultOption(isString, 'database'),
				generator: optionalOption(isFunction),
				version: optionalOption(isNumber),
			},
			{ refuse: deriveOptionError },
		)
		this.#driver = options.driver
		this.#name = name
		this.#version = options.version
		this.#error = options.error
		this.#emitter = new Emitter<DatabaseEventMap>(
			pickDefined({ on: options.on, error: options.error }),
		)
	}

	get driver(): DriverInterface {
		return this.#driver
	}

	get emitter(): EmitterInterface<DatabaseEventMap> {
		return this.#emitter
	}

	get error(): EmitterErrorHandler | undefined {
		return this.#error
	}

	get name(): string {
		return this.#name
	}

	get accepting(): boolean {
		return this.#status !== 'closed' && this.#transactions.size === 0
	}

	get status(): DatabaseStatus {
		return this.#status
	}

	get version(): number | undefined {
		return this.#version
	}

	register(schema: readonly TableSchema[]): void {
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		if (this.#ready !== undefined || this.#transactions.size !== 0) {
			throw new DatabaseError(
				'CONFLICT',
				`Database '${this.#name}' cannot import tables after opening has started`,
				{ name: this.#name, status: this.#status },
			)
		}
		const registered = normalizeDriverSchema(schema)
		const merged = [...this.#schema]
		for (const table of registered) {
			const existing = merged.find((candidate) => candidate.name === table.name)
			if (existing === undefined) {
				merged.push(table)
				continue
			}
			if (!equalsValue(existing, table)) {
				throw new DatabaseError(
					'VALIDATION',
					`Table '${table.name}' conflicts with its registered schema`,
					{ table: table.name },
				)
			}
		}
		this.#schema = normalizeDriverSchema(merged)
	}

	async open(): Promise<void> {
		this.#outside()
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		await this.connect()
	}

	async close(): Promise<void> {
		this.#outside()
		if (this.#closing !== undefined) return this.#closing
		if (this.#status === 'closed') return
		this.#status = 'closed'
		const closing = this.#close()
		this.#closing = closing
		try {
			await closing
		} finally {
			if (this.#closing === closing) this.#closing = undefined
		}
	}

	connect(): Promise<void> {
		if (this.#ready !== undefined) return this.#ready
		if (this.#failure !== undefined) throw this.#failure.error
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		const readiness = this.#driver
			.open(this.#schema)
			.then(async () => {
				if (this.#status === 'closed') {
					throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
						name: this.#name,
					})
				}
				if (this.#status === 'idle') {
					this.#status = 'open'
					this.#emitter.emit('open')
				}
				await this.#reconcile()
			})
			.catch((error: unknown) => {
				if (this.#ready === readiness) this.#ready = undefined
				throw error
			})
		this.#ready = readiness
		return readiness
	}

	track<R>(operation: () => Promise<R>): Promise<R> {
		try {
			this.#admit()
		} catch (error) {
			return Promise.reject(error)
		}
		const outcome = attempt(operation)
		const promise = outcome.success ? outcome.value : Promise.reject<R>(outcome.error)
		this.#operations.add(promise)
		promise.then(
			() => {
				this.#operations.delete(promise)
			},
			() => {
				this.#operations.delete(promise)
			},
		)
		return promise
	}

	async transaction<R>(
		scope: (
			storage: StorageInterface,
			lifetime: TransactionScopeInterface,
		) => Promise<Result<R, unknown>>,
		options?: OperationOptions,
	): Promise<R> {
		checkAbort(options?.signal)
		this.#admit()
		const lifetime: TransactionScopeInterface = new TransactionScope()
		this.#transactions.add(lifetime)
		try {
			await this.#drain()
			checkAbort(options?.signal)
			await this.connect()
			checkAbort(options?.signal)
			if (this.#driver.transaction !== undefined) {
				const rejection = new AbortController()
				try {
					const value = await this.#driver.transaction(async (storage) => {
						this.#emitter.emit('transaction')
						const outcome = await scope(storage, lifetime)
						if (!outcome.success) {
							rejection.abort(outcome)
							throw rejection.signal
						}
						return outcome.value
					})
					this.#emitter.emit('commit')
					return value
				} catch (error) {
					const failure: unknown = rejection.signal.reason
					if (rejection.signal.aborted && isRecord(failure) && failure.success === false) {
						if (Object.is(error, rejection.signal)) {
							this.#emitter.emit('rollback', failure.error)
							throw failure.error
						}
						throw this.#rollbackError(failure.error, error)
					}
					throw error
				}
			}
			const journal = new StorageJournal(this.#driver)
			this.#emitter.emit('transaction')
			const outcome = await scope(this.#journal(journal), lifetime)
			if (outcome.success) {
				this.#emitter.emit('commit')
				return outcome.value
			}
			try {
				await journal.restore()
			} catch (cause) {
				throw this.#rollbackError(outcome.error, cause)
			}
			this.#emitter.emit('rollback', outcome.error)
			throw outcome.error
		} finally {
			this.#transactions.delete(lifetime)
		}
	}

	async batch(
		operations: readonly StorageOperation[],
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>> {
		checkAbort(options?.signal)
		this.#admit()
		if (operations.length === 0) return []
		if (this.#driver.batch === undefined && this.#driver.transaction === undefined) {
			throw new DatabaseError(
				'CONFORMANCE',
				`Database '${this.#name}' driver supports neither batch nor transaction`,
				{ name: this.#name },
			)
		}
		const lifetime: TransactionScopeInterface = new TransactionScope()
		this.#transactions.add(lifetime)
		try {
			await this.#drain()
			checkAbort(options?.signal)
			await this.connect()
			checkAbort(options?.signal)
			if (this.#driver.batch !== undefined) {
				this.#emitter.emit('transaction')
				try {
					const results = await this.#driver.batch(operations, options)
					this.#emitter.emit('commit')
					return results
				} catch (error) {
					this.#emitter.emit('rollback', error)
					throw error
				}
			}
			if (this.#driver.transaction === undefined) {
				throw new DatabaseError(
					'CONFORMANCE',
					`Database '${this.#name}' driver supports neither batch nor transaction`,
					{ name: this.#name },
				)
			}
			const rejection = new AbortController()
			try {
				const value = await this.#driver.transaction<ReadonlyArray<readonly boolean[]>>(
					async (storage) => {
						this.#emitter.emit('transaction')
						try {
							const results: Array<readonly boolean[]> = []
							for (const op of operations) {
								checkAbort(options?.signal)
								if (op.operation === 'write') {
									if (op.keys.length > 0) await storage.write(op.table, op.keys, op.rows, options)
									results.push([])
								} else if (op.operation === 'insert') {
									if (op.keys.length > 0) await storage.insert(op.table, op.keys, op.rows, options)
									results.push([])
								} else if (op.operation === 'delete') {
									results.push(
										op.keys.length > 0 ? await storage.delete(op.table, op.keys, options) : [],
									)
								} else {
									await storage.clear(op.table)
									results.push([])
								}
							}
							return results
						} catch (error) {
							rejection.abort(error)
							throw rejection.signal
						}
					},
				)
				this.#emitter.emit('commit')
				return value
			} catch (error) {
				const failure: unknown = rejection.signal.reason
				if (rejection.signal.aborted) {
					if (Object.is(error, rejection.signal)) {
						this.#emitter.emit('rollback', failure)
						throw failure
					}
					throw this.#rollbackError(failure, error)
				}
				this.#emitter.emit('rollback', error)
				throw error
			}
		} finally {
			this.#transactions.delete(lifetime)
		}
	}

	async migrate(deployed: readonly TableSchema[], options?: OperationOptions): Promise<Migration> {
		checkAbort(options?.signal)
		this.#outside()
		if (this.#ready !== undefined || this.#status !== 'idle') {
			throw new DatabaseError(
				'CONFLICT',
				`Database '${this.#name}' cannot apply an explicit deployed schema after opening`,
				{ name: this.#name, status: this.#status },
			)
		}
		if (this.#driver.migrate === undefined) {
			throw new DatabaseError(
				'MIGRATION',
				`Database '${this.#name}' driver does not support migration`,
				{ name: this.#name },
			)
		}
		const plan = planMigration(deployed, this.#schema)
		const readiness = this.#transition(deployed, plan).catch((error: unknown) => {
			if (this.#ready === readiness) this.#ready = undefined
			this.#failure = { error }
			throw error
		})
		this.#failure = undefined
		this.#ready = readiness
		await readiness
		return plan
	}

	#admit(): void {
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		if (this.#transactions.size !== 0) {
			throw new DatabaseError('CONFLICT', `Database '${this.#name}' has an active transaction`, {
				name: this.#name,
			})
		}
		if (this.#failure !== undefined) throw this.#failure.error
	}

	#outside(): void {
		if (this.#transactions.size !== 0) {
			throw new DatabaseError('CONFLICT', `Database '${this.#name}' has an active transaction`, {
				name: this.#name,
			})
		}
	}

	async #close(): Promise<void> {
		try {
			await this.#drain()
			const ready = this.#ready
			if (ready !== undefined) await Promise.allSettled([ready])
			this.#ready = undefined
			await this.#driver.close()
			this.#emitter.emit('close')
		} finally {
			this.#emitter.destroy()
		}
	}

	async #drain(): Promise<void> {
		while (this.#operations.size > 0) {
			await Promise.allSettled(this.#operations)
		}
	}

	async #reconcile(): Promise<void> {
		if (
			this.#version === undefined ||
			this.#driver.metadata === undefined ||
			this.#driver.stamp === undefined
		) {
			return
		}
		const metadata = await this.#driver.metadata()
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		if (metadata === undefined) {
			await this.#stamp()
			return
		}
		if (metadata.version > this.#version) {
			throw new DatabaseError(
				'MIGRATION',
				`Database '${this.#name}' store version ${metadata.version} is newer than declared version ${this.#version}`,
				{ name: this.#name, stored: metadata.version, declared: this.#version },
			)
		}
		if (metadata.version === this.#version) {
			if (!equalsValue(normalizeDriverSchema(metadata.schema), this.#schema)) {
				throw new DatabaseError(
					'MIGRATION',
					`Database '${this.#name}' stored schema differs at version ${this.#version}`,
					{ name: this.#name, version: this.#version },
				)
			}
			return
		}
		const plan = planMigration(metadata.schema, this.#schema, metadata.version, this.#version)
		if (plan.steps.length > 0 && this.#driver.migrate === undefined) {
			throw new DatabaseError(
				'MIGRATION',
				`Database '${this.#name}' driver does not support migration`,
				{ name: this.#name, stored: metadata.version, declared: this.#version },
			)
		}
		await this.#apply(plan)
	}

	async #apply(plan: Migration): Promise<void> {
		if (this.#driver.transaction !== undefined) {
			await this.#driver.transaction(async (storage) => {
				if (plan.steps.length > 0 && storage.migrate === undefined) {
					throw new DatabaseError(
						'MIGRATION',
						`Database '${this.#name}' transaction does not support migration`,
						{ name: this.#name },
					)
				}
				if (storage.migrate === undefined) await this.#stamp(storage)
				else await storage.migrate(this.#migration(plan))
			})
			this.#emitter.emit('migrate', plan)
			return
		}
		if (this.#driver.migrate === undefined) await this.#stamp()
		else await this.#driver.migrate(this.#migration(plan))
		this.#emitter.emit('migrate', plan)
	}

	async #transition(deployed: readonly TableSchema[], plan: Migration): Promise<void> {
		await this.#driver.open(deployed)
		if (this.#status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#name}' is closed`, {
				name: this.#name,
			})
		}
		await this.#apply(plan)
		if (this.#status === 'idle') {
			this.#status = 'open'
			this.#emitter.emit('open')
		}
	}

	async #stamp(storage?: StorageInterface): Promise<void> {
		const target = storage ?? this.#driver
		if (this.#version === undefined || target.stamp === undefined) return
		const metadata: DriverMetadata = {
			version: this.#version,
			schema: this.#schema,
		}
		await target.stamp(metadata)
	}

	#migration(plan: Migration): MigrationInput {
		if (this.#version === undefined) return { plan }
		return {
			plan,
			metadata: { version: this.#version, schema: this.#schema },
		}
	}

	// The scope's storage: the journal records each write, and the driver's native read members
	// answer reads, so a native read sees the scope's writes.
	#journal(journal: StorageJournal): StorageInterface {
		const driver = this.#driver
		return {
			read: journal.read.bind(journal),
			write: journal.write.bind(journal),
			insert: journal.insert.bind(journal),
			delete: journal.delete.bind(journal),
			keys: journal.keys.bind(journal),
			scan: journal.scan.bind(journal),
			clear: journal.clear.bind(journal),
			...(driver.plan === undefined ? {} : { plan: driver.plan.bind(driver) }),
			...(driver.records === undefined ? {} : { records: driver.records.bind(driver) }),
			...(driver.stream === undefined ? {} : { stream: driver.stream.bind(driver) }),
			...(driver.aggregate === undefined ? {} : { aggregate: driver.aggregate.bind(driver) }),
		}
	}

	#rollbackError(transaction: unknown, cause: unknown): DatabaseError {
		return new DatabaseError('DRIVER', `Database '${this.#name}' rollback failed`, {
			cause,
			transaction,
		})
	}
}
