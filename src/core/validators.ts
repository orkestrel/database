import type { Guard } from '@orkestrel/contract'
import type {
	Aggregate,
	AggregateOperation,
	ColumnPrimitive,
	ColumnSchema,
	ColumnSpec,
	DatabaseDefinition,
	DriverMetadata,
	IndexMap,
	Key,
	Migration,
	MigrationInput,
	MigrationStep,
	PrimaryMap,
	Scalar,
	TableSchema,
	TableSpec,
} from './types.js'
import {
	arrayOf,
	cloneJSONRecord,
	cloneJSONValue,
	holds,
	isArray,
	isBigInt,
	isBoolean,
	isFiniteNumber,
	isNonEmptyArray,
	isNonEmptyString,
	isNull,
	isNumber,
	isRecord,
	isSafeInteger,
	isString,
	isSymbol,
	isUndefined,
	literalOf,
	recordOf,
	unionOf,
	whereOf,
} from '@orkestrel/contract'
import { AGGREGATE_OPERATIONS } from './constants.js'

/**
 * Checks whether a value is a scalar: not an object and not a function.
 *
 * @param value - The value to test
 * @returns True if `value` is `null` or a primitive; false otherwise
 *
 * @example
 * ```ts
 * isScalar('a') // true
 * isScalar({}) // false
 * ```
 */
export function isScalar(value: unknown): value is Scalar {
	return (
		isNull(value) ||
		isUndefined(value) ||
		isBoolean(value) ||
		isNumber(value) ||
		isBigInt(value) ||
		isString(value) ||
		isSymbol(value)
	)
}

/**
 * Checks whether a value is a usable database key.
 *
 * @param value - The value to test
 * @returns True if `value` is a string or a finite number; false otherwise
 *
 * @example
 * ```ts
 * isKey('order-7') // true
 * isKey(Number.NaN) // false
 * ```
 */
export function isKey(value: unknown): value is Key {
	return isString(value) || isFiniteNumber(value)
}

/**
 * Checks whether a value is a portable column schema.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a complete {@link ColumnSchema}; false otherwise
 *
 * @example
 * ```ts
 * isColumnSchema({ name: 'title', storage: 'text', optional: false, nullable: false }) // true
 * isColumnSchema({ name: 'title', storage: 'date', optional: false, nullable: false }) // false
 * ```
 */
export function isColumnSchema(value: unknown): value is ColumnSchema {
	return holds(() => {
		const column = cloneJSONRecord(value)
		const keys = Object.keys(column)
		return (
			keys.length === 4 &&
			keys.includes('name') &&
			keys.includes('storage') &&
			keys.includes('optional') &&
			keys.includes('nullable') &&
			isString(column.name) &&
			column.name.length > 0 &&
			(column.storage === 'text' ||
				column.storage === 'integer' ||
				column.storage === 'real' ||
				column.storage === 'boolean' ||
				column.storage === 'json' ||
				column.storage === 'blob') &&
			isBoolean(column.optional) &&
			isBoolean(column.nullable)
		)
	})
}

/**
 * Checks whether a value is a portable table schema.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a complete {@link TableSchema}; false otherwise
 *
 * @example
 * ```ts
 * const id = { name: 'id', storage: 'text', optional: false, nullable: false }
 * isTableSchema({ name: 'posts', primary: 'id', columns: [id], indexes: [] }) // true
 * isTableSchema({ name: 'posts', primary: 'id', columns: [id] }) // false
 * ```
 */
export function isTableSchema(value: unknown): value is TableSchema {
	return holds(() => {
		const table = cloneJSONRecord(value)
		const keys = Object.keys(table)
		if (
			keys.length !== 4 ||
			!keys.includes('name') ||
			!keys.includes('primary') ||
			!keys.includes('columns') ||
			!keys.includes('indexes') ||
			!isString(table.name) ||
			table.name.length === 0 ||
			!isString(table.primary) ||
			table.primary.length === 0 ||
			!arrayOf(isColumnSchema)(table.columns) ||
			!isArray(table.indexes)
		) {
			return false
		}
		const names = table.columns.map((column) => column.name)
		if (
			new Set(names).size !== names.length ||
			!names.includes(table.primary) ||
			!table.indexes.every(
				(index) =>
					isArray(index) &&
					index.length > 0 &&
					index.every((column) => isString(column) && names.includes(column)),
			)
		) {
			return false
		}
		const indexes = table.indexes.map((index) => JSON.stringify(index))
		return new Set(indexes).size === indexes.length
	})
}

/**
 * Checks whether a value is a complete portable driver schema.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a table-schema collection with unique table names; false otherwise
 *
 * @example
 * ```ts
 * const id = { name: 'id', storage: 'text', optional: false, nullable: false }
 * const posts = { name: 'posts', primary: 'id', columns: [id], indexes: [] }
 * isDriverSchema([posts]) // true
 * isDriverSchema([posts, posts]) // false
 * ```
 */
export function isDriverSchema(value: unknown): value is readonly TableSchema[] {
	return holds(() => {
		const schema = cloneJSONValue(value)
		if (!arrayOf(isTableSchema)(schema)) return false
		const names = schema.map((table) => table.name)
		return new Set(names).size === names.length
	})
}

/**
 * Checks whether a value is one ordered migration step.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a complete {@link MigrationStep}; false otherwise
 *
 * @example
 * ```ts
 * isMigrationStep({ operation: 'table.remove', table: 'drafts' }) // true
 * isMigrationStep({ operation: 'table.rename', table: 'drafts' }) // false
 * ```
 */
export function isMigrationStep(value: unknown): value is MigrationStep {
	return holds(() => {
		const step = cloneJSONRecord(value)
		if (!isString(step.operation)) return false
		const keys = Object.keys(step)
		switch (step.operation) {
			case 'table.add':
				return (
					keys.length === 2 &&
					keys.includes('operation') &&
					keys.includes('table') &&
					isTableSchema(step.table)
				)
			case 'table.remove':
				return (
					keys.length === 2 &&
					keys.includes('operation') &&
					keys.includes('table') &&
					isString(step.table) &&
					step.table.length > 0
				)
			case 'column.add':
				return (
					keys.length === 3 &&
					keys.includes('operation') &&
					keys.includes('table') &&
					keys.includes('column') &&
					isString(step.table) &&
					step.table.length > 0 &&
					isColumnSchema(step.column)
				)
			case 'column.remove':
				return (
					keys.length === 3 &&
					keys.includes('operation') &&
					keys.includes('table') &&
					keys.includes('column') &&
					isString(step.table) &&
					step.table.length > 0 &&
					isString(step.column) &&
					step.column.length > 0
				)
			case 'index.add':
			case 'index.remove':
				return (
					keys.length === 3 &&
					keys.includes('operation') &&
					keys.includes('table') &&
					keys.includes('index') &&
					isString(step.table) &&
					step.table.length > 0 &&
					isArray(step.index) &&
					step.index.length > 0 &&
					step.index.every((column) => isString(column) && column.length > 0)
				)
			default:
				return false
		}
	})
}

/**
 * Checks whether a value is an ordered migration plan.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a complete {@link Migration}; false otherwise
 *
 * @example
 * ```ts
 * isMigration({ from: 1, to: 2, steps: [{ operation: 'table.remove', table: 'drafts' }] }) // true
 * isMigration({ from: 1, to: 2 }) // false
 * ```
 */
export function isMigration(value: unknown): value is Migration {
	return holds(() => {
		const migration = cloneJSONRecord(value)
		const keys = Object.keys(migration)
		return (
			keys.length === 3 &&
			keys.includes('from') &&
			keys.includes('to') &&
			keys.includes('steps') &&
			isFiniteNumber(migration.from) &&
			isFiniteNumber(migration.to) &&
			isArray(migration.steps) &&
			migration.steps.every(isMigrationStep)
		)
	})
}

/**
 * Checks whether a value is persisted driver metadata.
 *
 * @remarks
 * The boundary check a versioning driver's `metadata()` narrows a stored or
 * deserialized record through, so no call site needs an assertion. Total over any
 * input: a throwing getter, a revoked proxy, or a cyclic value is contained as a
 * non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is complete {@link DriverMetadata}; false otherwise
 *
 * @example
 * ```ts
 * isDriverMetadata({ version: 2, schema: [] }) // true
 * isDriverMetadata({ version: 2 }) // false
 * ```
 */
export function isDriverMetadata(value: unknown): value is DriverMetadata {
	return holds(() => {
		const metadata = cloneJSONRecord(value)
		const keys = Object.keys(metadata)
		return (
			keys.length === 2 &&
			keys.includes('version') &&
			keys.includes('schema') &&
			isFiniteNumber(metadata.version) &&
			isDriverSchema(metadata.schema)
		)
	})
}

/**
 * Checks whether a value is one atomic migration request.
 *
 * @remarks
 * Total over any input: a throwing getter, a revoked proxy, or a cyclic value is
 * contained as a non-match rather than a throw.
 *
 * @param value - The value to test
 * @returns True if `value` is a complete {@link MigrationInput}; false otherwise
 *
 * @example
 * ```ts
 * isMigrationInput({ plan: { from: 1, to: 2, steps: [] } }) // true
 * isMigrationInput({ metadata: { version: 1, schema: [] } }) // false
 * ```
 */
export function isMigrationInput(value: unknown): value is MigrationInput {
	return holds(() => {
		const input = cloneJSONRecord(value)
		const keys = Object.keys(input)
		return (
			(keys.length === 1 || keys.length === 2) &&
			keys.includes('plan') &&
			(keys.length === 1 || keys.includes('metadata')) &&
			isMigration(input.plan) &&
			(input.metadata === undefined || isDriverMetadata(input.metadata))
		)
	})
}

/**
 * Checks whether a value is one of `AGGREGATE_OPERATIONS`.
 *
 * @example
 * ```ts
 * isAggregateOperation('sum') // true
 * isAggregateOperation('median') // false
 * ```
 */
export const isAggregateOperation: Guard<AggregateOperation> = literalOf(AGGREGATE_OPERATIONS)

/**
 * Checks whether a value is an {@link Aggregate}: one of `AGGREGATE_OPERATIONS` over a column name
 * or a non-empty list of keys.
 *
 * @param value - The value to test
 * @returns True if `value` is an aggregate; false otherwise
 *
 * @example
 * ```ts
 * isAggregate({ operation: 'sum', column: ['meta', 'total'] }) // true
 * isAggregate({ operation: 'sum', column: [] }) // false
 * ```
 */
export function isAggregate(value: unknown): value is Aggregate {
	return recordOf({
		operation: isAggregateOperation,
		column: unionOf(isString, whereOf(arrayOf(isString), isNonEmptyArray)),
	})(value)
}

/**
 * Checks whether a value is a {@link ColumnPrimitive}.
 *
 * @param value - The value to inspect
 * @returns True if `value` is `'string'`, `'integer'`, `'number'`, or `'boolean'`; false otherwise
 *
 * @example
 * ```ts
 * isColumnPrimitive('integer') // true
 * isColumnPrimitive('text') // false
 * ```
 */
export const isColumnPrimitive: Guard<ColumnPrimitive> = literalOf(
	'string',
	'integer',
	'number',
	'boolean',
)

/**
 * Checks whether a value is a {@link ColumnSpec} — a bare {@link ColumnPrimitive}, or exactly
 * `{ primitive, optional? }`.
 *
 * @param value - The value to inspect
 * @returns True if `value` is a valid shorthand or an exact record with a valid `primitive`; false otherwise
 *
 * @example
 * ```ts
 * isColumnSpec('string') // true
 * isColumnSpec({ primitive: 'integer', optional: true }) // true
 * ```
 */
export const isColumnSpec: Guard<ColumnSpec> = unionOf(
	isColumnPrimitive,
	recordOf({ primitive: isColumnPrimitive, optional: isBoolean }, ['optional']),
)

/**
 * Checks whether a value is a {@link TableSpec} — table name to exactly `{ columns }`, each column
 * a valid {@link ColumnSpec}.
 *
 * @param value - The value to inspect
 * @returns True if `value` is a table layout; false otherwise
 *
 * @example
 * ```ts
 * isTableSpec({ users: { columns: { id: 'string' } } }) // true
 * isTableSpec({ users: { columns: { id: 'text' } } }) // false
 * ```
 */
export function isTableSpec(value: unknown): value is TableSpec {
	return holds(() => {
		if (!isRecord(value)) return false
		const names = Object.keys(value)
		if (Reflect.ownKeys(value).length !== names.length) return false
		return names.every((name) => {
			const table = value[name]
			if (!isRecord(table)) return false
			const keys = Object.keys(table)
			if (keys.length !== 1 || Reflect.ownKeys(table).length !== 1 || keys[0] !== 'columns') {
				return false
			}
			const columns = table.columns
			if (!isRecord(columns)) return false
			const columnNames = Object.keys(columns)
			return (
				Reflect.ownKeys(columns).length === columnNames.length &&
				columnNames.every((columnName) => isColumnSpec(columns[columnName]))
			)
		})
	})
}

/**
 * Checks whether a value is a {@link PrimaryMap} — table name to a nonempty primary-key column name.
 *
 * @param value - The value to inspect
 * @returns True if every value is a nonempty string; false otherwise
 *
 * @example
 * ```ts
 * isPrimaryMap({ posts: 'slug' }) // true
 * isPrimaryMap({ posts: '' }) // false
 * ```
 */
export function isPrimaryMap(value: unknown): value is PrimaryMap {
	return holds(() => {
		if (!isRecord(value)) return false
		const names = Object.keys(value)
		return (
			Reflect.ownKeys(value).length === names.length &&
			names.every((name) => isNonEmptyString(value[name]))
		)
	})
}

/**
 * Checks whether a value is an {@link IndexMap} — table name to its index groups, each group a
 * nonempty list of nonempty column names.
 *
 * @param value - The value to inspect
 * @returns True if every value is a list of such groups; false otherwise
 *
 * @example
 * ```ts
 * isIndexMap({ posts: [['title'], ['author', 'title']] }) // true
 * isIndexMap({ posts: [[]] }) // false
 * ```
 */
export function isIndexMap(value: unknown): value is IndexMap {
	return holds(() => {
		if (!isRecord(value)) return false
		const names = Object.keys(value)
		if (Reflect.ownKeys(value).length !== names.length) return false
		return names.every((name) => {
			const groups = value[name]
			return (
				isArray(groups) &&
				Reflect.ownKeys(groups).length === groups.length + 1 &&
				arrayOf(
					whereOf(
						arrayOf(isNonEmptyString),
						(group): group is readonly string[] =>
							group.length > 0 && Reflect.ownKeys(group).length === group.length + 1,
					),
				)(groups)
			)
		})
	})
}

/**
 * Checks whether a value is a {@link DatabaseDefinition} — a non-empty `id` and `driver`,
 * a {@link TableSpec}, plus optional `primary`, `indexes`, and positive safe-integer `version`
 * (`>= 1`) schema configuration, refusing every other key.
 *
 * @remarks
 * A lockstep test holds this guard to {@link import('./shapers.js').databaseDefinitionShape}
 * and {@link import('./contracts.js').databaseDefinitionContract}.
 *
 * @param value - The value to inspect
 * @returns True if `value` is a complete {@link DatabaseDefinition}; false otherwise
 *
 * @example
 * ```ts
 * isDatabaseDefinition({ id: 'app', driver: 'memory', tables: { users: { columns: { id: 'string' } } } }) // true
 * isDatabaseDefinition({ id: '', driver: 'memory', tables: {} }) // false
 * ```
 */
export const isDatabaseDefinition: Guard<DatabaseDefinition> = recordOf(
	{
		id: isNonEmptyString,
		driver: isNonEmptyString,
		tables: isTableSpec,
		primary: isPrimaryMap,
		indexes: isIndexMap,
		version: whereOf(isSafeInteger, (entry): entry is number => entry >= 1),
	},
	['primary', 'indexes', 'version'],
)
