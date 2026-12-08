import { METRICS } from '../../setupServer.js'
import type { USERS } from '../../setupServer.js'
import {
	ROWS,
	ROW_CASES,
	SCALAR_CASES,
	memoryDatabase,
	sqliteDatabase,
	sortById,
} from '../../setupServer.js'
import type { DatabaseInterface } from '@src/core'
import { createDatabase, createInMemoryDriver, equalsValue } from '@src/core'
import { createSQLiteDriver } from '@src/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseFixture, REFUSED_PARITY_READS, collectRankStreamIds } from '../../setup.js'

// Cross-backend PARITY suite — the enduring regression net proving the
// SQLite driver (exact-or-refine over `src/server`) returns byte-identical
// query results to the reference `InMemoryDriver` (the pure core engine over
// a scan), across every clause operator, ordering, paging, and aggregate the
// public `Table` / `Query` surface exposes. Data-driven: one shared fixture +
// two CASES tables (row-returning and scalar-returning), each run against
// both backends and compared.

describe('cross-backend parity — InMemoryDriver vs SQLiteDriver', () => {
	const memory = new DatabaseFixture<DatabaseInterface<{ readonly users: typeof USERS }>>()
	const sqlite = new DatabaseFixture<DatabaseInterface<{ readonly users: typeof USERS }>>()

	beforeEach(async () => {
		memory.hold(memoryDatabase())
		sqlite.hold(sqliteDatabase())
		await memory.value.table('users').set([...ROWS])
		await sqlite.value.table('users').set([...ROWS])
	})

	afterEach(async () => {
		await memory.value.close()
		memory.clear()
		await sqlite.value.close()
		sqlite.clear()
	})

	it.for(ROW_CASES)('matches reference rows — $name', async (testCase) => {
		const expected = await testCase.execute(memory.value.table('users'))
		const actual = await testCase.execute(sqlite.value.table('users'))
		const shown = testCase.ordered === true ? actual : sortById(actual)
		const engine = testCase.ordered === true ? expected : sortById(expected)
		const ids = engine.map((row) => row.id)
		expect(testCase.binary === undefined ? shown : shown.map((row) => row.id)).toEqual(
			testCase.binary ?? engine,
		)
		expect(testCase.binary !== undefined && equalsValue(ids, testCase.binary)).toBe(false)
	})

	// The door refuses a wrong-class read before either engine answers it, with one refusal on both.
	it.for(REFUSED_PARITY_READS)('refuses on both engines — $name', async (testCase) => {
		const refusal = {
			code: 'VALIDATION',
			context: {
				table: 'users',
				column: testCase.column,
				operator: testCase.operator,
				faults: [testCase.fault],
			},
		}
		for (const users of [memory.value.table('users'), sqlite.value.table('users')]) {
			await expect(users.records({ conditions: [testCase.condition] })).rejects.toMatchObject(
				refusal,
			)
			await expect(users.query().condition(testCase.condition).count()).rejects.toMatchObject(
				refusal,
			)
		}
	})

	it.for(SCALAR_CASES)('matches reference scalar — $name', async (testCase) => {
		const expected = await testCase.execute(memory.value.table('users'))
		const actual = await testCase.execute(sqlite.value.table('users'))
		expect(actual).toBe(testCase.binary ?? expected)
		expect(testCase.binary !== undefined && expected === testCase.binary).toBe(false)
	})

	// stream() over the indexed optional `rank` column, order-insensitive.
	it('streams matching rows like the reference engine — rank below (with absent rows)', async () => {
		expect(await collectRankStreamIds(sqlite.value.table('users'))).toEqual(
			await collectRankStreamIds(memory.value.table('users')),
		)
	})
})

describe('cross-backend public aggregate adversaries', () => {
	it('matches optional-nullable and order-sensitive real accumulation through Table', async () => {
		const memory = createDatabase({
			driver: createInMemoryDriver(),
			tables: { metrics: METRICS },
		})
		const sqlite = createDatabase({
			driver: createSQLiteDriver({ path: ':memory:' }),
			tables: { metrics: METRICS },
		})
		try {
			const nullable = [
				{ id: 'null', value: null },
				{ id: 'ten', value: 10 },
			]
			await memory.table('metrics').set(nullable)
			await sqlite.table('metrics').set(nullable)
			expect(await sqlite.table('metrics').aggregate('sum', 'value')).toBe(
				await memory.table('metrics').aggregate('sum', 'value'),
			)
			expect(await sqlite.table('metrics').aggregate('average', 'value')).toBe(
				await memory.table('metrics').aggregate('average', 'value'),
			)
			expect(await sqlite.table('metrics').aggregate('minimum', 'value')).toBe(
				await memory.table('metrics').aggregate('minimum', 'value'),
			)
			expect(await sqlite.table('metrics').aggregate('maximum', 'value')).toBe(
				await memory.table('metrics').aggregate('maximum', 'value'),
			)

			await memory.table('metrics').clear()
			await sqlite.table('metrics').clear()
			const adversarial = [
				{ id: 'a', value: 2 ** 53 },
				{ id: 'c', value: -(2 ** 53) },
				{ id: 'b', value: 1 },
			]
			await memory.table('metrics').set(adversarial)
			await sqlite.table('metrics').set(adversarial)
			expect(await sqlite.table('metrics').aggregate('sum', 'value')).toBe(
				await memory.table('metrics').aggregate('sum', 'value'),
			)
			expect(await sqlite.table('metrics').aggregate('average', 'value')).toBe(
				await memory.table('metrics').aggregate('average', 'value'),
			)
		} finally {
			await memory.close()
			await sqlite.close()
		}
	})
})
