import type { AuditFault, ContractInterface, Result } from '@orkestrel/contract'
import type { EmitterInterface } from '@orkestrel/emitter'
import type {
	ColumnSchema,
	DatabaseEventMap,
	DatabaseInterface,
	DatabaseOperation,
	DatabaseOptions,
	DatabaseContextInterface,
	DatabaseStatus,
	DatabaseTransactionInterface,
	IndexMap,
	Key,
	KeyFunction,
	Migration,
	OperationOptions,
	PrimaryMap,
	Row,
	RowOf,
	StorageOperation,
	TableDefinition,
	TableInterface,
	TableMap,
	DatabaseTableOptions,
	TableSchema,
	TransactionScopeInterface,
} from './types.js'
import {
	admitValue,
	compileSchema,
	createContract,
	defaultOption,
	describeFaults,
	FAULT_TEXT_LIMIT,
	isArray,
	isRecord,
	isString,
	objectShape,
	pickDefined,
	resolveOptionFields,
} from '@orkestrel/contract'
import { DatabaseError } from './errors.js'
import {
	checkAbort,
	collectColumns,
	deriveOptionError,
	extractKey,
	findIllFormedColumn,
	matchesIllFormedText,
	requireColumns,
	resolvePrimary,
} from './helpers.js'
import { isIndexMap, isKey, isPrimaryMap } from './validators.js'
import { DatabaseContext } from './DatabaseContext.js'
import { DatabaseTransaction } from './DatabaseTransaction.js'
import { Table } from './Table.js'

/**
 * Exposes a typed view over one shared internal lifecycle and storage context.
 *
 * @remarks
 * Each view owns only its table contracts, primary columns, indexes, and key
 * generator. Imported views register their physical schemas with the same
 * internal context before opening begins, so every view observes one driver,
 * merged schema, emitter, status, transaction boundary, and terminal close.
 *
 * The view owns the driver and its declared `tables`, connects that driver lazily on
 * first use, `import`s further tables and `export`s their portable definitions, and
 * runs `transaction` scopes over the shared context.
 */
export class Database<T extends TableMap = TableMap> implements DatabaseInterface<T> {
	#context: DatabaseContextInterface
	readonly #tables: T
	readonly #primary: PrimaryMap
	readonly #indexes: IndexMap
	readonly #generator: KeyFunction | undefined
	// Each table's compiled contract, built on its first use and shared with every transaction.
	readonly #contracts: { [K in keyof T]?: ContractInterface<RowOf<T[K]>> } = {}
	// Each table's declared columns by name, which its read door checks a query against.
	readonly #columns: ReadonlyMap<string, ReadonlyMap<string, ColumnSchema>>

	constructor(options: DatabaseOptions<T>) {
		// The context resolves the caller's whole bag first, so an unknown key is refused here too.
		this.#context = new DatabaseContext(options)
		const { primary, indexes } = resolveOptionFields(
			{ primary: options.primary, indexes: options.indexes },
			{
				primary: defaultOption(isPrimaryMap, {}),
				indexes: defaultOption(isIndexMap, {}),
			},
			{ refuse: deriveOptionError },
		)
		this.#tables = options.tables
		this.#primary = primary
		this.#indexes = indexes
		this.#generator = options.generator
		this.#columns = new Map(
			Object.keys(options.tables).map((name) => [
				name,
				collectColumns(requireColumns(options.tables, name)),
			]),
		)
		this.#context.register(this.#schema())
	}

	get emitter(): EmitterInterface<DatabaseEventMap> {
		return this.#context.emitter
	}

	get name(): string {
		return this.#context.name
	}

	get status(): DatabaseStatus {
		return this.#context.status
	}

	table<K extends keyof T & string>(
		name: K,
		options?: DatabaseTableOptions,
	): TableInterface<RowOf<T[K]>> {
		if (this.#context.status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#context.name}' is closed`, {
				name: this.#context.name,
			})
		}
		return this.#build(name, resolvePrimary(this.#primary, name), this.#contract(name), options)
	}

	import<U extends TableMap>(tables: U, primary?: PrimaryMap): DatabaseInterface<U> {
		return this.#spawn(tables, { ...this.#primary, ...primary })
	}

	export(): Readonly<Record<string, TableDefinition>> {
		const result: Record<string, TableDefinition> = {}
		for (const name of Object.keys(this.#tables)) {
			const columns = requireColumns(this.#tables, name)
			result[name] = {
				primary: resolvePrimary(this.#primary, name),
				columns,
				schema: compileSchema(objectShape(columns)),
			}
		}
		return result
	}

	open(): Promise<void> {
		return this.#context.open()
	}

	close(): Promise<void> {
		return this.#context.close()
	}

	transaction<R>(
		scope: (transaction: DatabaseTransactionInterface<T>) => Promise<R>,
		options?: OperationOptions,
	): Promise<R> {
		return this.#context.transaction(async (storage, lifetime) => {
			const transaction = new DatabaseTransaction<T>(storage, {
				contract: (name) => this.#contract(name),
				columns: (name) => this.#layout(name),
				primary: this.#primary,
				scope: lifetime,
				...pickDefined({ generator: this.#generator, error: this.#context.error }),
			})
			return this.#settle(scope, transaction, lifetime)
		}, options)
	}

	async batch(
		operations: ReadonlyArray<DatabaseOperation<T>>,
		options?: OperationOptions,
	): Promise<ReadonlyArray<readonly boolean[]>> {
		checkAbort(options?.signal)
		if (this.#context.status === 'closed') {
			throw new DatabaseError('CLOSED', `Database '${this.#context.name}' is closed`, {
				name: this.#context.name,
			})
		}
		if (!isArray(operations)) {
			throw new DatabaseError('VALIDATION', 'Batch operations must be an array')
		}
		const compiled = operations.map((entry, index) => this.#compile(entry, index))
		return this.#context.batch(compiled, options)
	}

	migrate(deployed: readonly TableSchema[], options?: OperationOptions): Promise<Migration> {
		return this.#context.migrate(deployed, options)
	}

	#compile(entry: unknown, index: number): StorageOperation {
		if (!isRecord(entry) || !isString(entry.table)) {
			throw new DatabaseError(
				'VALIDATION',
				`Batch operation at index ${index} must be a record naming a table`,
				{ index },
			)
		}
		const table = entry.table
		if (!Object.hasOwn(this.#tables, table)) {
			throw new DatabaseError('NOT_FOUND', `Unknown table '${table}'`, { table, index })
		}
		const operation = entry.operation
		if (operation === 'clear') return { operation: 'clear', table }
		if (operation === 'remove') {
			if (!isArray(entry.keys)) {
				throw new DatabaseError(
					'VALIDATION',
					`Batch 'remove' operation at index ${index} requires a keys array`,
					{ table, index },
				)
			}
			const primary = resolvePrimary(this.#primary, table)
			const keys: Key[] = entry.keys.map((key) => {
				if (!isKey(key)) {
					throw new DatabaseError(
						'VALIDATION',
						`Batch 'remove' operation at index ${index} contains an invalid key`,
						{ table, index },
					)
				}
				if (matchesIllFormedText(key)) {
					throw new DatabaseError(
						'VALIDATION',
						`Key for column '${primary}' of table '${table}' is ill-formed text: a lone surrogate has no UTF-8 form`,
						{ table, column: primary, index },
					)
				}
				return key
			})
			return { operation: 'delete', table, keys }
		}
		if (operation === 'set' || operation === 'add') {
			if (!isArray(entry.rows)) {
				throw new DatabaseError(
					'VALIDATION',
					`Batch '${operation}' operation at index ${index} requires a rows array`,
					{ table, index },
				)
			}
			const primary = resolvePrimary(this.#primary, table)
			const contract = this.#contract(table)
			const columns = this.#layout(table)
			const pairs = entry.rows.map((row) =>
				this.#admitRow(table, primary, contract, columns, row, index),
			)
			return {
				operation: operation === 'set' ? 'write' : 'insert',
				table,
				keys: pairs.map(([key]) => key),
				rows: pairs.map(([, row]) => row),
			}
		}
		throw new DatabaseError(
			'VALIDATION',
			`Batch operation at index ${index} uses an unknown operation`,
			{ table, index },
		)
	}

	#admitRow(
		table: string,
		primary: string,
		contract: ContractInterface<RowOf<T[keyof T & string]>>,
		columns: ReadonlyMap<string, ColumnSchema>,
		row: unknown,
		index: number,
	): readonly [Key, Row] {
		if (!isRecord(row)) {
			throw new DatabaseError('VALIDATION', `Row for table '${table}' is not a record`, {
				table,
				index,
			})
		}
		const prepared: Row = { ...row }
		if (prepared[primary] === undefined) {
			if (this.#generator !== undefined) {
				try {
					prepared[primary] = this.#generator()
				} catch (cause) {
					throw new DatabaseError(
						'VALIDATION',
						`Failed to generate primary column '${primary}' for table '${table}'`,
						{ table, column: primary, index, cause },
					)
				}
			} else {
				try {
					prepared[primary] = crypto.randomUUID()
				} catch (cause) {
					throw new DatabaseError(
						'DRIVER',
						`Host failed to generate primary column '${primary}' for table '${table}'`,
						{ table, column: primary, index, cause },
					)
				}
			}
		}
		const admission = admitValue(contract, prepared)
		if (!admission.success || !isRecord(admission.value)) {
			const faults: readonly AuditFault[] = admission.success ? [] : admission.error.faults
			const head = `Row failed the '${table}' contract`
			const limit = Math.max(0, FAULT_TEXT_LIMIT - head.length - 2)
			const message =
				faults.length === 0
					? head
					: `${head}: ${describeFaults(faults, contract.schema, { limit })}`
			throw new DatabaseError('VALIDATION', message, { table, index, faults })
		}
		const admitted = admission.value
		const badColumn = findIllFormedColumn(admitted, columns)
		if (badColumn !== undefined) {
			throw new DatabaseError(
				'VALIDATION',
				`Column '${badColumn}' of table '${table}' holds ill-formed text: a lone surrogate has no UTF-8 form; replace it before writing`,
				{ table, column: badColumn, index },
			)
		}
		const key = extractKey(admitted, primary)
		if (key === undefined) {
			throw new DatabaseError('VALIDATION', `Row has no usable key in column '${primary}'`, {
				table,
				column: primary,
				index,
			})
		}
		if (matchesIllFormedText(key)) {
			throw new DatabaseError(
				'VALIDATION',
				`Key for column '${primary}' of table '${table}' is ill-formed text: a lone surrogate has no UTF-8 form`,
				{ table, column: primary, index },
			)
		}
		return [key, admitted] as const
	}

	#contract<K extends keyof T & string>(name: K): ContractInterface<RowOf<T[K]>> {
		const cached = this.#contracts[name]
		if (cached !== undefined) return cached
		const contract = createContract(objectShape(requireColumns(this.#tables, name)))
		this.#contracts[name] = contract
		return contract
	}

	// Every declared table has an entry, because the constructor derives one per table.
	#layout(name: string): ReadonlyMap<string, ColumnSchema> {
		return this.#columns.get(name) ?? new Map()
	}

	#build<R>(
		name: string,
		key: string,
		contract: ContractInterface<R>,
		options: DatabaseTableOptions | undefined,
	): TableInterface<R> {
		return new Table({
			ready: () => this.#context.connect(),
			driver: this.#context.driver,
			name,
			primary: key,
			contract,
			columns: this.#layout(name),
			admission: this.#context,
			...pickDefined({
				generator: this.#generator,
				on: options?.on,
				error: options?.error ?? this.#context.error,
			}),
		})
	}

	#spawn<X extends TableMap>(tables: X, primary: PrimaryMap): DatabaseInterface<X> {
		return Database.#attach(
			{
				driver: this.#context.driver,
				tables,
				primary,
				name: this.#context.name,
				...pickDefined({
					error: this.#context.error,
					generator: this.#generator,
					version: this.#context.version,
				}),
			},
			this.#context,
		)
	}

	#schema(): readonly TableSchema[] {
		return Object.keys(this.#tables).map((name) => ({
			name,
			primary: resolvePrimary(this.#primary, name),
			columns: [...this.#layout(name).values()],
			indexes: this.#indexes[name] ?? [],
		}))
	}

	async #settle<R>(
		scope: (transaction: DatabaseTransactionInterface<T>) => Promise<R>,
		transaction: DatabaseTransactionInterface<T>,
		lifetime: TransactionScopeInterface,
	): Promise<Result<R, unknown>> {
		const outcome: Result<R, unknown> = await Promise.resolve()
			.then(() => scope(transaction))
			.then(
				(value) => ({ success: true, value }),
				(error: unknown) => ({ success: false, error }),
			)
		lifetime.stop()
		const drained: Result<void, unknown> = await lifetime.drain().then(
			() => ({ success: true, value: undefined }),
			(error: unknown) => ({ success: false, error }),
		)
		if (!outcome.success) return outcome
		if (!drained.success) return drained
		return outcome
	}

	static #attach<X extends TableMap>(
		options: DatabaseOptions<X>,
		context: DatabaseContextInterface,
	): Database<X> {
		const database = new Database(options)
		database.#context = context
		context.register(database.#schema())
		return database
	}
}
