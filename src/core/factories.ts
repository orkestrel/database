import type {
	CardinalitySketchInterface,
	CardinalitySketchOptions,
	DatabaseInterface,
	DatabaseOptions,
	DriverInterface,
	FrequencySketchInterface,
	FrequencySketchOptions,
	QuantileSketchInterface,
	QuantileSketchOptions,
	TableMap,
} from './types.js'
import { CardinalitySketch } from './CardinalitySketch.js'
import { Database } from './Database.js'
import { InMemoryDriver } from './drivers/InMemoryDriver.js'
import { FrequencySketch } from './FrequencySketch.js'
import { QuantileSketch } from './QuantileSketch.js'

/**
 * Creates a database over a driver and a declared `tables` schema.
 *
 * @remarks
 * `tables` maps each name to its columns (a `column → shape` map); the database
 * wraps each in an `objectShape`, so you never write `objectShape` at the table
 * level. The `const` type parameter captures the literal names and columns, so
 * `db.table('users')` is checked against the schema and typed by `Infer` of its
 * columns — no annotations. Name a non-`id` primary-key column per table through
 * the optional `primary` and `indexes` maps.
 *
 * @param options - The driver, `tables`, and optional `primary`, `indexes`,
 *   `name`, `generator`, `version`, and emitter hooks
 * @returns A typed {@link DatabaseInterface}
 *
 * @example Create a database
 * ```ts
 * import { createDatabase, createInMemoryDriver } from '@orkestrel/database'
 * import { integerShape, stringShape } from '@orkestrel/contract'
 *
 * const db = createDatabase({
 * 	driver: createInMemoryDriver(), // any DriverInterface — a persistent backend swaps in, same API
 * 	tables: {
 * 		users: { id: stringShape(), name: stringShape(), age: integerShape() },
 * 		posts: { slug: stringShape(), title: stringShape() },
 * 	},
 * 	primary: { posts: 'slug' }, // non-`id` primary-key columns, per table
 * })
 *
 * const users = db.table('users') // hold the handle; TableInterface<{ id; name; age }>
 *
 * await users.set({ id: 'u1', name: 'Ada', age: 36 }) // admitted whole through the contract
 * await users.get('u1') // typed { id; name; age } | undefined — narrowed, never `as`
 * await users
 * 	.query()
 * 	.condition({ column: 'age', operator: 'from', values: [18], connector: 'and' })
 * 	.order({ column: 'age', direction: 'descending' })
 * 	.collect() // typed rows
 * ```
 */
export function createDatabase<const T extends TableMap>(
	options: DatabaseOptions<T>,
): DatabaseInterface<T> {
	return new Database(options)
}

/**
 * Creates the in-memory reference {@link DriverInterface}.
 *
 * @remarks
 * Backed by nested maps with no I/O — the same driver runs in a browser or on a
 * server, making it the natural choice for tests and ephemeral storage.
 *
 * @returns A fresh in-memory driver
 */
export function createInMemoryDriver(): DriverInterface {
	return new InMemoryDriver()
}

/**
 * Creates a bounded-memory DDSketch quantile estimator.
 *
 * @param options - Optional `relativeAccuracy` (default `0.01`) and per-store `bins` cap (default `960`)
 * @returns A fresh {@link QuantileSketchInterface}
 *
 * @example
 * ```ts
 * import { createQuantileSketch } from '@orkestrel/database'
 *
 * const sketch = createQuantileSketch({ relativeAccuracy: 0.01 })
 * sketch.add(42)
 * sketch.quantile(0.95)
 * ```
 */
export function createQuantileSketch(options?: QuantileSketchOptions): QuantileSketchInterface {
	return new QuantileSketch(options)
}

/**
 * Creates a bounded-capacity heavy-hitter frequency sketch with guaranteed error bounds.
 *
 * @param options - Optional monitored key `capacity` (default `64`)
 * @returns A fresh {@link FrequencySketchInterface}
 *
 * @example
 * ```ts
 * import { createFrequencySketch } from '@orkestrel/database'
 *
 * const sketch = createFrequencySketch({ capacity: 64 })
 * sketch.add('alpha')
 * sketch.top(5)
 * ```
 */
export function createFrequencySketch(options?: FrequencySketchOptions): FrequencySketchInterface {
	return new FrequencySketch(options)
}

/**
 * Creates a HyperLogLog distinct-cardinality sketch with bounded byte register storage.
 *
 * @param options - Optional register exponent `precision` in `[4, 16]` (default `12` = `4,096 B`) and `snapshot`
 * @returns A fresh {@link CardinalitySketchInterface}
 *
 * @example
 * ```ts
 * import { createCardinalitySketch } from '@orkestrel/database'
 *
 * const sketch = createCardinalitySketch({ precision: 12 })
 * sketch.add('row-1')
 * sketch.estimate()
 * ```
 */
export function createCardinalitySketch(
	options?: CardinalitySketchOptions,
): CardinalitySketchInterface {
	return new CardinalitySketch(options)
}
