import type { USERS } from '../../setupBrowser.js'
import {
	ROWS,
	ROW_CASES,
	SCALAR_CASES,
	memoryDatabase,
	indexedDBDatabase,
	sortById,
} from '../../setupBrowser.js'
import type { DatabaseInterface } from '@src/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseFixture, REFUSED_PARITY_READS, collectRankStreamIds } from '../../setup.js'
import { deleteDatabase, mintDatabase } from '../../setupBrowser.js'

// Cross-backend PARITY suite — the enduring regression net proving the
// IndexedDB driver (narrow-then-refine over `src/browser`, real Chromium) returns
// byte-identical query results to the reference `InMemoryDriver` (the pure core
// engine over a scan), across every clause operator, ordering, paging, and
// aggregate the public `Table` / `Query` surface exposes. Data-driven: one
// shared fixture + two CASES tables (row-returning and scalar-returning), each
// run against both backends and compared.

describe('cross-backend parity — InMemoryDriver vs IndexedDBDriver', () => {
	const name = new DatabaseFixture<string>()
	const memory = new DatabaseFixture<DatabaseInterface<{ readonly users: typeof USERS }>>()
	const indexedDB = new DatabaseFixture<DatabaseInterface<{ readonly users: typeof USERS }>>()

	beforeEach(async () => {
		name.hold(mintDatabase('database-idb-parity'))
		await deleteDatabase(name.value)
		memory.hold(memoryDatabase())
		indexedDB.hold(indexedDBDatabase(name.value))
		await memory.value.table('users').set([...ROWS])
		await indexedDB.value.table('users').set([...ROWS])
	})

	afterEach(async () => {
		await memory.value.close()
		memory.clear()
		await indexedDB.value.close()
		indexedDB.clear()
		await deleteDatabase(name.value)
		name.clear()
	})

	it.for(ROW_CASES)('matches reference rows — $name', async (testCase) => {
		const expected = await testCase.execute(memory.value.table('users'))
		const actual = await testCase.execute(indexedDB.value.table('users'))
		expect(testCase.ordered === true ? actual : sortById(actual)).toEqual(
			testCase.ordered === true ? expected : sortById(expected),
		)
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
		for (const users of [memory.value.table('users'), indexedDB.value.table('users')]) {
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
		const actual = await testCase.execute(indexedDB.value.table('users'))
		expect(actual).toBe(expected)
	})

	// stream() over the indexed optional `rank` column, order-insensitive.
	it('streams matching rows like the reference engine — rank below (with absent rows)', async () => {
		expect(await collectRankStreamIds(indexedDB.value.table('users'))).toEqual(
			await collectRankStreamIds(memory.value.table('users')),
		)
	})
})
