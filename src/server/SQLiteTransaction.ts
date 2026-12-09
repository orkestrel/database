import type { SQLiteTransactionInterface, SQLiteTransactionOptions } from './types.js'
import type { TableSchema } from '@src/core'

/**
 * Owns the candidate schema and table identities of one SQLite transaction.
 *
 * @example
 * ```ts
 * const transaction = new SQLiteTransaction({ schema: new Map(), identities: new Map() })
 * transaction.schema.size // 0
 * ```
 */
export class SQLiteTransaction implements SQLiteTransactionInterface {
	#schema: ReadonlyMap<string, TableSchema>
	#identities: ReadonlyMap<string, object>

	constructor(options: SQLiteTransactionOptions) {
		this.#schema = new Map(options.schema)
		this.#identities = new Map(options.identities)
	}

	get schema(): ReadonlyMap<string, TableSchema> {
		return this.#schema
	}

	get identities(): ReadonlyMap<string, object> {
		return this.#identities
	}

	project(schema: readonly TableSchema[], identities: ReadonlyMap<string, object>): void {
		this.#schema = new Map(schema.map((table) => [table.name, table]))
		this.#identities = identities
	}
}
