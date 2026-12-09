import type { ContractInterface } from '@orkestrel/contract'
import type { EmitterErrorHandler } from '@orkestrel/emitter'
import type {
	ColumnSchema,
	DatabaseTableOptions,
	DatabaseTransactionInterface,
	DatabaseTransactionOptions,
	KeyFunction,
	PrimaryMap,
	RowOf,
	StorageInterface,
	TableInterface,
	TableMap,
	TransactionScopeInterface,
} from './types.js'
import { pickDefined } from '@orkestrel/contract'
import { resolvePrimary } from './helpers.js'
import { Table } from './Table.js'

/**
 * Binds a table-only database view to one driver transaction scope.
 *
 * @typeParam T - The declared table shape map
 *
 * @remarks
 * The view gives transaction work the same typed tables as its owning database
 * while enforcing a materially narrower contract and lifetime. `table` and
 * every table operation call the owning scope check, so a captured capability
 * cannot escape its transaction.
 *
 * @example
 * ```ts
 * const view = new DatabaseTransaction<typeof tables>(storage, {
 * 	contract: (name) => contracts[name],
 * 	columns: (name) => columns.get(name) ?? new Map(),
 * 	primary: {},
 * 	scope: new TransactionScope(),
 * })
 * view.table('users')
 * ```
 */
export class DatabaseTransaction<
	T extends TableMap = TableMap,
> implements DatabaseTransactionInterface<T> {
	readonly #driver: StorageInterface
	readonly #contract: <K extends keyof T & string>(name: K) => ContractInterface<RowOf<T[K]>>
	readonly #columns: (name: string) => ReadonlyMap<string, ColumnSchema>
	readonly #primary: PrimaryMap
	readonly #generator: KeyFunction | undefined
	readonly #error: EmitterErrorHandler | undefined
	readonly #scope: TransactionScopeInterface

	constructor(driver: StorageInterface, options: DatabaseTransactionOptions<T>) {
		this.#driver = driver
		this.#contract = options.contract
		this.#columns = options.columns
		this.#primary = options.primary
		this.#generator = options.generator
		this.#error = options.error
		this.#scope = options.scope
	}

	table<K extends keyof T & string>(
		name: K,
		options?: DatabaseTableOptions,
	): TableInterface<RowOf<T[K]>> {
		this.#scope.check()
		return this.#build(name, resolvePrimary(this.#primary, name), this.#contract(name), options)
	}

	#build<R>(
		name: string,
		primary: string,
		contract: ContractInterface<R>,
		options: DatabaseTableOptions | undefined,
	): TableInterface<R> {
		return new Table({
			ready: () => Promise.resolve(),
			driver: this.#driver,
			name,
			primary,
			contract,
			columns: this.#columns(name),
			admission: this.#scope,
			...pickDefined({
				generator: this.#generator,
				on: options?.on,
				error: options?.error ?? this.#error,
			}),
		})
	}
}
