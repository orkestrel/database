import { COLUMN, TABLE, STEP, PLAN, METADATA } from '../../setup.js'
import {
	databaseDefinitionContract,
	isAggregate,
	isColumnPrimitive,
	isColumnSchema,
	isColumnSpec,
	isDatabaseDefinition,
	isDriverMetadata,
	isDriverSchema,
	isIndexMap,
	isKey,
	isMigration,
	isMigrationInput,
	isMigrationStep,
	isPrimaryMap,
	isScalar,
	isTableSchema,
	isTableSpec,
} from '@src/core'
import { seededRandom } from '@orkestrel/contract'
import { describe, expect, it } from 'vitest'

describe('database boundary validators', () => {
	it('accepts every valid declaration level', () => {
		expect(isKey('u1')).toBe(true)
		expect(isKey(42)).toBe(true)
		expect(isColumnSchema(COLUMN)).toBe(true)
		expect(isTableSchema(TABLE)).toBe(true)
		expect(isDriverSchema([TABLE])).toBe(true)
		expect(isMigrationStep(STEP)).toBe(true)
		expect(isMigration(PLAN)).toBe(true)
		expect(isDriverMetadata(METADATA)).toBe(true)
		expect(isMigrationInput({ plan: PLAN, metadata: METADATA })).toBe(true)
	})

	it('rejects malformed declarations without throwing', () => {
		expect(isKey(Number.NaN)).toBe(false)
		expect(isKey(Number.POSITIVE_INFINITY)).toBe(false)
		expect(isKey(true)).toBe(false)
		expect(isColumnSchema({ ...COLUMN, storage: 'string' })).toBe(false)
		expect(isColumnSchema({ ...COLUMN, extra: true })).toBe(false)
		expect(isTableSchema({ ...TABLE, columns: [null] })).toBe(false)
		expect(isTableSchema({ ...TABLE, extra: true })).toBe(false)
		expect(isMigrationStep({ ...STEP, operation: 'column.rename' })).toBe(false)
		expect(isMigration({ ...PLAN, to: Number.NaN })).toBe(false)
		expect(isDriverMetadata({ ...METADATA, version: Number.POSITIVE_INFINITY })).toBe(false)
		expect(isMigrationInput({ plan: PLAN, metadata: { version: '2', schema: [] } })).toBe(false)
		expect(isMigrationInput({ plan: PLAN, extra: true })).toBe(false)
	})

	it('rejects duplicate identities and broken table references', () => {
		expect(isTableSchema({ ...TABLE, columns: [COLUMN, COLUMN] })).toBe(false)
		expect(isTableSchema({ ...TABLE, primary: 'missing' })).toBe(false)
		expect(isTableSchema({ ...TABLE, indexes: [[]] })).toBe(false)
		expect(isTableSchema({ ...TABLE, indexes: [['missing']] })).toBe(false)
		expect(isTableSchema({ ...TABLE, indexes: [['id'], ['id']] })).toBe(false)
		expect(isDriverSchema([TABLE, TABLE])).toBe(false)
	})

	it('rejects sparse and decorated arrays at every position', () => {
		const first: unknown[] = []
		first.length = 1
		const middle: unknown[] = [COLUMN]
		middle.length = 3
		middle[2] = COLUMN
		const last: unknown[] = [COLUMN]
		last.length = 2
		const decorated: unknown[] = [COLUMN]
		Object.defineProperty(decorated, 'extra', { enumerable: true, value: true })

		for (const columns of [first, middle, last, decorated]) {
			expect(isTableSchema({ ...TABLE, columns })).toBe(false)
		}

		const steps: unknown[] = [STEP]
		Object.defineProperty(steps, 'extra', { enumerable: true, value: true })
		expect(isMigration({ ...PLAN, steps })).toBe(false)
	})

	it('is total over accessors, proxies, and revoked proxies', () => {
		const fault = new Error('hostile boundary')
		const accessor = Object.defineProperty({}, 'operation', {
			enumerable: true,
			get: () => {
				throw fault
			},
		})
		const proxy = new Proxy(
			{},
			{
				get: () => {
					throw fault
				},
			},
		)
		const revoked = Proxy.revocable({}, {})
		revoked.revoke()

		for (const value of [accessor, proxy, revoked.proxy]) {
			expect(isColumnSchema(value)).toBe(false)
			expect(isTableSchema(value)).toBe(false)
			expect(isDriverSchema(value)).toBe(false)
			expect(isMigrationStep(value)).toBe(false)
			expect(isMigration(value)).toBe(false)
			expect(isDriverMetadata(value)).toBe(false)
			expect(isMigrationInput(value)).toBe(false)
		}
	})
})

describe('isScalar', () => {
	it('accepts null and every primitive', () => {
		for (const value of [null, undefined, true, 0, Number.NaN, 'a', 1n, Symbol('s')]) {
			expect(isScalar(value)).toBe(true)
		}
	})

	it('accepts each signed zero and infinity', () => {
		for (const value of [0, -0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '']) {
			expect(isScalar(value)).toBe(true)
		}
	})

	it('refuses an object, an array, and a function', () => {
		for (const value of [{}, [], new Date(0), Math.max]) expect(isScalar(value)).toBe(false)
	})

	it('refuses a boxed primitive, a null-prototype record, a constructor, and a proxy', () => {
		const revocable = Proxy.revocable({}, {})
		revocable.revoke()
		for (const value of [
			Object(1),
			Object('a'),
			Object.create(null),
			Map,
			new Proxy(() => undefined, {}),
			revocable.proxy,
		]) {
			expect(isScalar(value)).toBe(false)
		}
	})
})

describe('isAggregate', () => {
	it('accepts valid aggregates with a string column or non-empty path', () => {
		expect(isAggregate({ operation: 'sum', column: 'age' })).toBe(true)
		expect(isAggregate({ operation: 'count', column: ['meta', 'total'] })).toBe(true)
	})

	it('refuses extra keys, empty column arrays, unknown operations, and non-records', () => {
		expect(isAggregate({ operation: 'sum', column: 'age', extra: true })).toBe(false)
		expect(isAggregate({ operation: 'sum', column: [] })).toBe(false)
		expect(isAggregate({ operation: 'sum', column: [1] })).toBe(false)
		expect(isAggregate({ operation: 'median', column: 'age' })).toBe(false)
		expect(isAggregate({ operation: 'sum' })).toBe(false)
		expect(isAggregate(null)).toBe(false)
		expect(isAggregate('sum')).toBe(false)
		expect(isAggregate([])).toBe(false)
	})

	it('is total over throwing getters, proxies, and revoked proxies', () => {
		const fault = new Error('hostile aggregate')
		const accessor = Object.defineProperty({ operation: 'sum' }, 'column', {
			enumerable: true,
			get: () => {
				throw fault
			},
		})
		const proxy = new Proxy(
			{},
			{
				get: () => {
					throw fault
				},
			},
		)
		const revoked = Proxy.revocable({}, {})
		revoked.revoke()
		for (const value of [accessor, proxy, revoked.proxy]) {
			expect(isAggregate(value)).toBe(false)
		}
	})
})

describe('isColumnPrimitive / isColumnSpec', () => {
	it('accepts every primitive shorthand and optional object column spec', () => {
		for (const primitive of ['string', 'integer', 'number', 'boolean']) {
			expect(isColumnPrimitive(primitive)).toBe(true)
			expect(isColumnSpec(primitive)).toBe(true)
			expect(isColumnSpec({ primitive })).toBe(true)
			expect(isColumnSpec({ primitive, optional: true })).toBe(true)
			expect(isColumnSpec({ primitive, optional: false })).toBe(true)
		}
	})

	it('refuses unknown primitives, extra keys, own undefined optionals, and non-records', () => {
		expect(isColumnPrimitive('text')).toBe(false)
		expect(isColumnPrimitive(42)).toBe(false)
		expect(isColumnSpec('text')).toBe(false)
		expect(isColumnSpec({ primitive: 'text' })).toBe(false)
		expect(isColumnSpec({ primitive: 'string', optional: 'yes' })).toBe(false)
		expect(isColumnSpec({ primitive: 'string', optional: undefined })).toBe(false)
		expect(isColumnSpec({ primitive: 'string', extra: true })).toBe(false)
		expect(isColumnSpec(null)).toBe(false)
		expect(isColumnSpec([])).toBe(false)
	})
})

describe('isTableSpec / isPrimaryMap / isIndexMap', () => {
	it('accepts valid table specs and refuses missing columns, extra keys, and symbol or non-enumerable keys', () => {
		expect(isTableSpec({})).toBe(true)
		expect(isTableSpec({ items: { columns: {} } })).toBe(true)
		expect(
			isTableSpec({
				items: { columns: { id: 'string', qty: { primitive: 'integer', optional: true } } },
			}),
		).toBe(true)
		expect(isTableSpec({ items: {} })).toBe(false)
		expect(isTableSpec({ items: { columns: { id: 'text' } } })).toBe(false)
		expect(isTableSpec({ items: { columns: {}, note: 'x' } })).toBe(false)
		expect(isTableSpec('items')).toBe(false)

		const symbolTable = { items: { columns: {}, [Symbol('s')]: 'x' } }
		const symbolMap = { [Symbol('s')]: { columns: {} } }
		const symbolColumns = { items: { columns: { [Symbol('s')]: 'string' } } }
		const hiddenColumns = {
			items: Object.defineProperty({}, 'columns', { enumerable: false, value: {} }),
		}
		const hiddenTable = Object.defineProperty({}, 'items', {
			enumerable: false,
			value: { columns: {} },
		})
		for (const bad of [symbolTable, symbolMap, symbolColumns, hiddenColumns, hiddenTable]) {
			expect(isTableSpec(bad)).toBe(false)
		}
	})

	it('accepts valid primary maps and refuses empty strings, non-strings, symbol keys, and non-enumerable keys', () => {
		expect(isPrimaryMap({})).toBe(true)
		expect(isPrimaryMap({ items: 'id' })).toBe(true)
		expect(isPrimaryMap({ items: '' })).toBe(false)
		expect(isPrimaryMap({ items: 1 })).toBe(false)
		expect(isPrimaryMap([])).toBe(false)
		expect(isPrimaryMap({ [Symbol('s')]: 'id' })).toBe(false)
		expect(
			isPrimaryMap(Object.defineProperty({}, 'items', { enumerable: false, value: 'id' })),
		).toBe(false)
	})

	it('accepts valid index maps and refuses empty groups, sparse or decorated arrays, symbol keys, and non-enumerable keys', () => {
		expect(isIndexMap({})).toBe(true)
		expect(isIndexMap({ items: [] })).toBe(true)
		expect(isIndexMap({ items: [['id'], ['id', 'name']] })).toBe(true)
		expect(isIndexMap({ items: [[]] })).toBe(false)
		expect(isIndexMap({ items: [['']] })).toBe(false)
		expect(isIndexMap({ items: 'id' })).toBe(false)
		expect(isIndexMap('items')).toBe(false)

		const sparse: unknown[] = []
		sparse.length = 1
		const decoratedGroups: unknown[] = [['id']]
		Object.defineProperty(decoratedGroups, 'extra', { enumerable: true, value: true })
		const decoratedColumns: unknown[] = ['id']
		Object.defineProperty(decoratedColumns, 'extra', { enumerable: true, value: true })
		expect(isIndexMap({ items: sparse })).toBe(false)
		expect(isIndexMap({ items: decoratedGroups })).toBe(false)
		expect(isIndexMap({ items: [decoratedColumns] })).toBe(false)
		expect(isIndexMap({ [Symbol('s')]: [['id']] })).toBe(false)
		expect(
			isIndexMap(Object.defineProperty({}, 'items', { enumerable: false, value: [['id']] })),
		).toBe(false)
	})
})

describe('isDatabaseDefinition', () => {
	const valid = {
		id: 'db-1',
		driver: 'memory',
		tables: {
			widgets: { columns: { name: 'string', qty: { primitive: 'integer', optional: true } } },
		},
		primary: { widgets: 'name' },
		indexes: { widgets: [['name'], ['name', 'qty']] },
		version: 1,
	}

	it('accepts valid full and minimal definitions and safe integer versions >= 1', () => {
		expect(isDatabaseDefinition(valid)).toBe(true)
		expect(isDatabaseDefinition({ ...valid, version: Number.MAX_SAFE_INTEGER })).toBe(true)
		expect(isDatabaseDefinition({ id: 'db-1', driver: 'memory', tables: {} })).toBe(true)
		expect(
			isDatabaseDefinition(
				Object.assign(Object.create(null), { id: 'db-1', driver: 'memory', tables: {} }),
			),
		).toBe(true)
	})

	it('refuses invalid versions, missing fields, extra keys, and own undefined optionals', () => {
		for (const version of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 2,
			undefined,
		]) {
			expect(isDatabaseDefinition({ ...valid, version })).toBe(false)
		}
		expect(isDatabaseDefinition({ ...valid, id: '' })).toBe(false)
		expect(isDatabaseDefinition({ ...valid, driver: '' })).toBe(false)
		expect(isDatabaseDefinition({ id: 'db-1', driver: 'memory' })).toBe(false)
		expect(isDatabaseDefinition({ ...valid, extra: true })).toBe(false)
		expect(isDatabaseDefinition({ ...valid, primary: undefined })).toBe(false)
		expect(isDatabaseDefinition({ ...valid, indexes: undefined })).toBe(false)
	})

	it('moves in lockstep with databaseDefinitionContract across fixtures, hostile inputs, and generated values', () => {
		const fault = new Error('hostile definition')
		const accessor = Object.defineProperty({ id: 'db-1', driver: 'memory' }, 'tables', {
			enumerable: true,
			get: () => {
				throw fault
			},
		})
		const proxy = new Proxy(
			{},
			{
				get: () => {
					throw fault
				},
			},
		)
		const revoked = Proxy.revocable({}, {})
		revoked.revoke()
		const nonEnumerableRoot = Object.defineProperty(
			{ id: 'db-1', driver: 'memory', tables: {} },
			'extra',
			{ enumerable: false, value: true },
		)
		const nonEnumerableTables = {
			id: 'db-1',
			driver: 'memory',
			tables: Object.defineProperty({}, 'widgets', { enumerable: false, value: { columns: {} } }),
		}
		const nonEnumerableColumns = {
			id: 'db-1',
			driver: 'memory',
			tables: {
				widgets: {
					columns: Object.defineProperty({}, 'id', { enumerable: false, value: 'string' }),
				},
			},
		}

		const cases: ReadonlyArray<{
			readonly label: string
			readonly value: unknown
			readonly expected: boolean
		}> = [
			{ label: 'full', value: valid, expected: true },
			{ label: 'minimal', value: { id: 'db-1', driver: 'memory', tables: {} }, expected: true },
			{
				label: 'null prototype',
				value: Object.assign(Object.create(null), { id: 'db-1', driver: 'memory', tables: {} }),
				expected: true,
			},
			{
				label: 'max safe version',
				value: { ...valid, version: Number.MAX_SAFE_INTEGER },
				expected: true,
			},
			{ label: 'version 0', value: { ...valid, version: 0 }, expected: false },
			{ label: 'version -1', value: { ...valid, version: -1 }, expected: false },
			{ label: 'version 1.5', value: { ...valid, version: 1.5 }, expected: false },
			{
				label: 'version MAX_SAFE_INTEGER + 2',
				value: { ...valid, version: Number.MAX_SAFE_INTEGER + 2 },
				expected: false,
			},
			{ label: 'version NaN', value: { ...valid, version: Number.NaN }, expected: false },
			{ label: 'extra string key', value: { ...valid, extra: true }, expected: false },
			{ label: 'non-enumerable root extra key', value: nonEnumerableRoot, expected: false },
			{ label: 'non-enumerable table key', value: nonEnumerableTables, expected: false },
			{ label: 'non-enumerable column key', value: nonEnumerableColumns, expected: false },
			{ label: 'own undefined version', value: { ...valid, version: undefined }, expected: false },
			{ label: 'throwing accessor', value: accessor, expected: false },
			{ label: 'throwing proxy', value: proxy, expected: false },
			{ label: 'revoked proxy', value: revoked.proxy, expected: false },
			{ label: 'null', value: null, expected: false },
			{ label: 'array', value: [], expected: false },
		]

		expect(
			cases.map((entry) => ({
				label: entry.label,
				guard: isDatabaseDefinition(entry.value),
				contract: databaseDefinitionContract.is(entry.value),
			})),
		).toEqual(
			cases.map((entry) => ({
				label: entry.label,
				guard: entry.expected,
				contract: entry.expected,
			})),
		)

		for (let seed = 1; seed <= 20; seed++) {
			const generated = databaseDefinitionContract.generate(seededRandom(seed))
			expect(databaseDefinitionContract.is(generated)).toBe(true)
			expect(isDatabaseDefinition(generated)).toBe(true)
		}
	})
})
