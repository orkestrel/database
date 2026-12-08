import type { DatabaseStorageInterface, RowOf, TableInterface } from '@src/core'
import { createDatabase, createInMemoryDriver } from '@src/core'
import { integerShape, stringShape } from '@orkestrel/contract'
import { collect } from '@orkestrel/test'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { tableSchemas } from '../../setup.js'

// The database factories — that each returns a working instance of its interface.
// The full behavior of what they build is covered in Database.test.ts / Table.test.ts
// (for `createDatabase`) and InMemoryDriver.test.ts (for `createInMemoryDriver`); here we
// only assert the factory wires up a usable object end to end.

describe('createDatabase', () => {
	it('types root and transaction storage as precise and broad views', async () => {
		const tables = { users: { id: stringShape(), name: stringShape() } }
		const database = createDatabase({ driver: createInMemoryDriver(), tables })
		try {
			const storage: DatabaseStorageInterface<typeof tables> & DatabaseStorageInterface = database
			expectTypeOf(storage.table('users')).toEqualTypeOf<
				TableInterface<RowOf<typeof tables.users>>
			>()
			await database.transaction(async (scoped) => {
				const transaction: DatabaseStorageInterface<typeof tables> & DatabaseStorageInterface =
					scoped
				expectTypeOf(transaction.table('users')).toEqualTypeOf<
					TableInterface<RowOf<typeof tables.users>>
				>()
			})
		} finally {
			await database.close()
		}
	})

	it('returns a working DatabaseInterface (a basic round-trip)', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		expect(db.status).toBe('idle')
		const users = db.table('users')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })
		expect(db.status).toBe('open') // connected lazily by the first operation
	})
})

describe('createInMemoryDriver', () => {
	it('returns a working DriverInterface (open, write, read back, scan)', async () => {
		const driver = createInMemoryDriver()
		await driver.open(tableSchemas('items'))
		await driver.write('items', 'a', { id: 'a', n: 1 })
		expect(await driver.read('items', 'a')).toEqual({ id: 'a', n: 1 })
		expect((await collect(driver.scan('items'))).map((row) => row.id)).toEqual(['a'])
	})
})
