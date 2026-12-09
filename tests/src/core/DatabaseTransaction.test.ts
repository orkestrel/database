import { captureError } from '@orkestrel/test'
import { optionalShape, stringShape } from '@orkestrel/contract'
import type { TableMap } from '@src/core'
import { collectColumns, createInMemoryDriver, isDatabaseError, requireColumns } from '@src/core'
import { describe, expect, it } from 'vitest'
import { DatabaseTransaction } from '../../../src/core/DatabaseTransaction.js'
import { TransactionScope } from '../../../src/core/TransactionScope.js'
import {
	COLUMNS,
	createContractSource,
	DatabaseCounter,
	tableSchemas,
	transactionView,
} from '../../setup.js'

// `DatabaseTransaction` (`src/core/DatabaseTransaction.ts`) is the interned table-only
// view a transaction callback receives as its `DatabaseStorageInterface`. In production
// `DatabaseContext.transaction` builds it; these cases build it directly over a real
// `InMemoryDriver` and a real `TransactionScope`, so the view's own contract — the scope
// check on `table`, and the scope-bound `Table` it constructs — is pinned without a
// database transaction around it.

describe('table()', () => {
	it('returns a typed table bound to the transaction driver', async () => {
		const { view } = await transactionView()
		const users = view.table('users')
		expect(users.name).toBe('users')
		expect(users.primary).toBe('id')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })
	})

	it('writes straight through to the scoped driver', async () => {
		const { view, driver } = await transactionView()
		await view.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
		expect(await driver.read('users', 'u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })
	})

	it('throws CONFLICT once the scope has settled', async () => {
		const { view, scope } = await transactionView()
		scope.stop()
		const error = captureError(() => view.table('users'))
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('CONFLICT')
	})

	it('throws NOT_FOUND for a table the view does not declare', async () => {
		const driver = createInMemoryDriver()
		await driver.open(tableSchemas('users'))
		// Held at the open `TableMap` default, so `table` accepts any name and the
		// runtime refusal — not the compiler — is what this asserts.
		const open: DatabaseTransaction = new DatabaseTransaction(driver, {
			contract: createContractSource<TableMap>(COLUMNS),
			columns: (name) => collectColumns(requireColumns(COLUMNS, name)),
			primary: {},
			scope: new TransactionScope(),
		})
		const error = captureError(() => open.table('posts'))
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('NOT_FOUND')
	})

	it('honours a per-table primary override', async () => {
		const driver = createInMemoryDriver()
		await driver.open(tableSchemas('posts'))
		const columns = { posts: { slug: stringShape(), title: stringShape() } }
		const view = new DatabaseTransaction<typeof columns>(driver, {
			contract: createContractSource(columns),
			columns: (name) => collectColumns(requireColumns(columns, name)),
			primary: { posts: 'slug' },
			scope: new TransactionScope(),
		})
		const posts = view.table('posts')
		expect(posts.primary).toBe('slug')
		expect(await posts.set({ slug: 'hello', title: 'Hello' })).toBe('hello')
	})
})

describe('the scoped table it builds', () => {
	it('refuses an operation started after the scope settled', async () => {
		const { view, scope } = await transactionView()
		const users = view.table('users')
		scope.stop()
		await expect(users.set({ id: 'u2', name: 'Bo', age: 41 })).rejects.toMatchObject({
			code: 'CONFLICT',
		})
	})

	it('mints a key from the supplied generator for a keyless write', async () => {
		const driver = createInMemoryDriver()
		await driver.open(tableSchemas('events'))
		const columns = { events: { id: optionalShape(stringShape()), kind: stringShape() } }
		const minted = new DatabaseCounter()
		const view = new DatabaseTransaction<typeof columns>(driver, {
			contract: createContractSource(columns),
			columns: (name) => collectColumns(requireColumns(columns, name)),
			primary: {},
			generator: () => {
				minted.next()
				return `generated-${minted.count}`
			},
			scope: new TransactionScope(),
		})
		const key = await view.table('events').set({ kind: 'click' })
		expect(key).toBe('generated-1')
		expect(await driver.read('events', 'generated-1')).toEqual({
			id: 'generated-1',
			kind: 'click',
		})
	})
})
