import {
	arrayShape,
	booleanShape,
	integerShape,
	literalShape,
	objectShape,
	optionalShape,
	rawShape,
	recordShape,
	stringShape,
	unionShape,
} from '@orkestrel/contract'

/**
 * Declares a portable read, `QueryInput`, as a closed contract shape.
 *
 * @remarks
 * Each condition is a union keyed on `operator`, and each variant fixes the arity of `values`:
 * none for `absent` and `present`; one for `equals`, `not`, `above`, `below`, `from`, and
 * `to`; one string for `like`, `glob`, `starts`, and `ends`; two for `between`; and a list of
 * any length for `any` and `none`. A `column` is a column name or a non-empty list of keys, and
 * an optional `connector` is `and` or `or` (omitted defaults to `and`). An ordering term is a
 * `column` and a `direction`. `limit` and
 * `offset` are nonnegative integers. An operand is any value but `undefined`, which an array
 * member of a shape cannot declare; a table admits `undefined` itself, on an optional column.
 *
 * @example
 * ```ts
 * import { createContract } from '@orkestrel/contract'
 * import { queryInputShape } from '@orkestrel/database'
 *
 * const query = createContract(queryInputShape)
 * query.is({ conditions: [{ column: 'age', operator: 'between', values: [18], connector: 'and' }] }) // false
 * ```
 */
export const queryInputShape = objectShape({
	conditions: optionalShape(
		arrayShape(
			unionShape(
				objectShape({
					column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
					operator: literalShape(['absent', 'present']),
					values: arrayShape(rawShape({}), { max: 0 }),
					connector: optionalShape(literalShape(['and', 'or'])),
				}),
				objectShape({
					column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
					operator: literalShape(['equals', 'not', 'above', 'below', 'from', 'to']),
					values: arrayShape(rawShape({}), { min: 1, max: 1 }),
					connector: optionalShape(literalShape(['and', 'or'])),
				}),
				objectShape({
					column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
					operator: literalShape(['like', 'glob', 'starts', 'ends']),
					values: arrayShape(stringShape(), { min: 1, max: 1 }),
					connector: optionalShape(literalShape(['and', 'or'])),
				}),
				objectShape({
					column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
					operator: literalShape(['between']),
					values: arrayShape(rawShape({}), { min: 2, max: 2 }),
					connector: optionalShape(literalShape(['and', 'or'])),
				}),
				objectShape({
					column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
					operator: literalShape(['any', 'none']),
					values: arrayShape(rawShape({})),
					connector: optionalShape(literalShape(['and', 'or'])),
				}),
			),
		),
	),
	order: optionalShape(
		arrayShape(
			objectShape({
				column: unionShape(stringShape(), arrayShape(stringShape(), { min: 1 })),
				direction: literalShape(['ascending', 'descending']),
			}),
		),
	),
	limit: optionalShape(integerShape({ min: 0 })),
	offset: optionalShape(integerShape({ min: 0 })),
})

/** Describes a {@link import('./types.js').ColumnPrimitive} literal — the leaf {@link columnSpecShape} wraps. */
export const columnPrimitiveShape = literalShape(['string', 'integer', 'number', 'boolean'], {
	description: 'A column primitive: "string" | "integer" | "number" | "boolean".',
})

/** Describes a {@link import('./types.js').ColumnSpec} — a bare {@link columnPrimitiveShape}, or `{ primitive, optional }`. */
export const columnSpecShape = unionShape(
	columnPrimitiveShape,
	objectShape({
		primitive: columnPrimitiveShape,
		optional: optionalShape(
			booleanShape({ description: 'Whether the column may be absent from a row.' }),
		),
	}),
)

/** Describes a {@link import('./types.js').TableSpec} — table name to `{ columns }`, each column a {@link columnSpecShape}. */
export const tableSpecShape = recordShape(
	objectShape({
		columns: recordShape(columnSpecShape, {
			description: 'Column name to its primitive or its { primitive, optional } spec.',
		}),
	}),
	{ description: 'Table name to its column layout.' },
)

/** Describes a {@link import('./types.js').DatabaseDefinition}'s `primary` map — table name to its primary-key column. */
export const primaryShape = recordShape(stringShape({ min: 1 }), {
	description: 'Table name to its primary-key column.',
})

/** Describes a {@link import('./types.js').DatabaseDefinition}'s `indexes` map — table name to its index column groups. */
export const indexesShape = recordShape(
	arrayShape(
		arrayShape(stringShape({ min: 1 }), {
			min: 1,
			description: 'One nonempty index group of column names.',
		}),
		{ description: 'Zero or more index groups declared for the table.' },
	),
	{ description: 'Table name to its index column groups.' },
)

/**
 * Describes a {@link import('./types.js').DatabaseDefinition} exactly: an `id`, a `driver`, and
 * a {@link tableSpecShape}, with optional `primary`, `indexes`, and `version` schema configuration.
 *
 * @remarks
 * {@link import('./validators.js').isDatabaseDefinition} is the corresponding guard, and a lockstep
 * test holds it to this shape and {@link import('./contracts.js').databaseDefinitionContract}.
 *
 * @example
 * ```ts
 * import { createContract } from '@orkestrel/contract'
 * import { databaseDefinitionShape } from '@orkestrel/database'
 *
 * const definition = createContract(databaseDefinitionShape)
 * definition.is({ id: 'app', driver: 'memory', tables: { users: { columns: { id: 'string' } } } }) // true
 * ```
 */
export const databaseDefinitionShape = objectShape({
	id: stringShape({ min: 1, description: 'The database id.' }),
	driver: stringShape({ min: 1, description: 'The registered driver key.' }),
	tables: tableSpecShape,
	primary: optionalShape(primaryShape),
	indexes: optionalShape(indexesShape),
	version: optionalShape(
		integerShape({
			min: 1,
			max: Number.MAX_SAFE_INTEGER,
			description: 'The schema version for open-time reconciliation.',
		}),
	),
})
