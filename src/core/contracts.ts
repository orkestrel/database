import type { ContractInterface } from '@orkestrel/contract'
import type { DatabaseDefinition, QueryInput } from './types.js'
import { createContract } from '@orkestrel/contract'
import { databaseDefinitionShape, queryInputShape } from './shapers.js'

/**
 * Holds the compiled contract of a portable read, which a table admits every read through.
 *
 * @example
 * ```ts
 * import { queryInputContract } from '@orkestrel/database'
 *
 * queryInputContract.is({ conditions: [{ column: 'age', operator: 'similar', values: [1], connector: 'and' }] }) // false
 * ```
 */
export const queryInputContract: ContractInterface<QueryInput> = createContract(queryInputShape)

/**
 * Holds the compiled contract of a {@link DatabaseDefinition}, which validates config-only database definitions.
 *
 * @example
 * ```ts
 * import { databaseDefinitionContract } from '@orkestrel/database'
 *
 * databaseDefinitionContract.is({ id: 'app', driver: 'memory', tables: { users: { columns: { id: 'string' } } } }) // true
 * ```
 */
export const databaseDefinitionContract: ContractInterface<DatabaseDefinition> =
	createContract(databaseDefinitionShape)
