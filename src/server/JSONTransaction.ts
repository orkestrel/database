import type { JSONTransactionInterface, JSONTransactionOptions } from './types.js'
import type { TableSchema, VersionedDriverInterface } from '@src/core'
import { DatabaseError } from '@src/core'

/**
 * Owns the isolated memory store and schema of one JSON transaction.
 *
 * @example
 * ```ts
 * const transaction = new JSONTransaction(new InMemoryDriver(), {
 * 	schema: [],
 * 	identities: new Map(),
 * })
 * transaction.stop()
 * // transaction.memory throws CONFLICT after settlement.
 * ```
 */
export class JSONTransaction implements JSONTransactionInterface {
	#memory: VersionedDriverInterface | undefined
	#schema: readonly TableSchema[]
	#identities: ReadonlyMap<string, object>

	constructor(memory: VersionedDriverInterface, options: JSONTransactionOptions) {
		this.#memory = memory
		this.#schema = options.schema
		this.#identities = new Map(options.identities)
	}

	get memory(): VersionedDriverInterface {
		if (this.#memory === undefined)
			throw new DatabaseError('CONFLICT', 'Transaction scope has settled')
		return this.#memory
	}

	get schema(): readonly TableSchema[] {
		return this.#schema
	}

	get identities(): ReadonlyMap<string, object> {
		return this.#identities
	}

	project(schema: readonly TableSchema[], identities: ReadonlyMap<string, object>): void {
		this.#schema = schema
		this.#identities = identities
	}

	stop(): void {
		this.#memory = undefined
	}
}
