import type {
	ColumnMap,
	DatabaseEventMap,
	DatabaseInterface,
	CursorInterface,
	MigrationInput,
	QueryInput,
	QueryInterface,
	Row,
	RowOf,
	TableInterface,
	TableSchema,
} from '@src/core'
import type { DatabaseEvent, MigrateEvent, UserRow } from '../../setup.js'
import {
	captureFailure,
	createDatabase,
	createInMemoryDriver,
	isDatabaseError,
	StorageJournal,
	StorageRecorder,
	tallyCalls,
} from '@src/core'
import {
	functionShape,
	integerShape,
	interfaceShape,
	jsonShape,
	nullableShape,
	optionalShape,
	stringShape,
	undefinedShape,
} from '@orkestrel/contract'
import { captureError, createRecorder, createRecorders } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { Database } from '../../../src/core/Database.js'
import {
	buildUserRows,
	createConstrainedUsersDatabase as userDatabase,
	createInMemoryAdapter,
	createRecordedUsers,
	interceptStorage,
	DatabaseCounter,
	DatabaseSwitch,
	ReopenDriverFixture,
	DATABASE_EVENTS,
	MIGRATE_EVENTS,
	createReconciliationDriver,
	IteratorSource,
	RecordingIterator,
	tableSchemas,
} from '../../setup.js'

// Database-level behavior only — lazy connect / close lifecycle, the per-table
// `keys` / `indexes` options, the typed `table()` accessor, `import` / `export`,
// `transaction`, and the push observation `emitter`. Keyed CRUD, batch
// overloads, coercion / error paths, and contract introspection are `Table`'s own
// surface and live in `Table.test.ts`.

describe('Database lifecycle', () => {
	it('connects lazily on first use', async () => {
		const { db, users } = userDatabase()
		expect(db.status).toBe('idle')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		expect(db.status).toBe('open')
	})

	it('opens explicitly without an operation', async () => {
		const { db } = userDatabase()
		await db.open()
		expect(db.status).toBe('open')
	})

	it('retries a failed lazy driver open and publishes one successful open transition', async () => {
		const memory = createInMemoryDriver()
		const failure = new Error('first open failed')
		const opens: Array<readonly TableSchema[]> = []
		const driver = createInMemoryAdapter(memory, {
			async open(schema) {
				opens.push(schema)
				if (opens.length === 1) throw failure
				await memory.open(schema)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, 'open'>(db.emitter, ['open'])

		await expect(db.open()).rejects.toBe(failure)
		expect(db.status).toBe('idle')
		expect(events.open.count).toBe(0)
		await expect(db.open()).resolves.toBeUndefined()
		expect(opens).toHaveLength(2)
		expect(db.status).toBe('open')
		expect(events.open.calls).toEqual([[]])
		await db.table('users').set({ id: 'u1', name: 'Ada' })
		expect(await db.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
	})

	it('skips republishing open when reconciliation retries after physical open succeeded', async () => {
		const fixture = new ReopenDriverFixture()
		const driver = fixture.driver
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const events = createRecorders<DatabaseEventMap, 'open'>(db.emitter, ['open'])

		await expect(db.open()).rejects.toMatchObject({ code: 'MIGRATION' })
		expect(db.status).toBe('open')
		expect(events.open.calls).toEqual([[]])
		await expect(db.open()).resolves.toBeUndefined()
		expect(fixture.opens).toBe(2)
		expect(events.open.calls).toEqual([[]])
	})

	it('rejects operations after close', async () => {
		const { db, users } = userDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		await db.close()
		expect(db.status).toBe('closed')
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CLOSED' })
	})
})

describe('table() accessor', () => {
	it('returns the typed table for a declared name', () => {
		const { db } = userDatabase()
		const users = db.table('users')
		expect(users.name).toBe('users')
		expect(users.primary).toBe('id')
	})

	// Type-level regression lock (`AGENTS.md` § TTTDD, types first): a `db.table('x')` result annotated
	// against a concrete `TableInterface<UserRow>` — exactly what `setup.ts`'s
	// `createConstrainedUsersDatabase` does (its `db`, inferred through
	// `createDatabase<const T>`, only widens to `DatabaseInterface` in the returned
	// object field; the `table('users')` call itself runs over the concrete `T`).
	// This annotation compiles ONLY while the `TableInterface<RowOf<T[K]>>` → concrete
	// relation stays shallow; a return of the TS2589 instantiation-depth blow-up fails
	// `npm run check`, never silently. `db` is also handed to a `DatabaseInterface`
	// slot to lock the open-view widening the same call site relies on.
	it('locks the concrete-consumer annotation pattern (guards TS2589)', () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const users: TableInterface<UserRow> = db.table('users')
		const view: DatabaseInterface = db
		expect(users.name).toBe('users')
		expect(view.name).toBe('database')
	})

	// Type-level precision lock: a concrete column map must infer its EXACT row.
	// `TableInterface<T>` carries `T` in both co- and contravariant positions, so a
	// clean assignment against `TableInterface<WidgetRow>` holds only when the
	// inferred row is mutually assignable with `{ id: string; age: number }` — a
	// widening to `Row` (or any drift) breaks it.
	it('infers a declared table row precisely', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { widgets: { id: stringShape(), age: integerShape() } },
		})
		const widgets: TableInterface<{ readonly id: string; readonly age: number }> =
			db.table('widgets')
		await widgets.set({ id: 'w1', age: 7 })
		const found = await widgets.get('w1')
		expect(found?.age).toBe(7)
	})

	// Type-level regression lock: contract 0.0.4's non-distributive `Infer` resolves
	// the OPEN case of `RowOf<ColumnMap>` directly to {@link Row} — mutually assignable
	// both directions, with no `[ColumnMap] extends [C]` short-circuit. A regression to
	// a broader or narrower inferred shape (or a TS2589 blow-up) fails `npm run check`.
	it('keeps RowOf<ColumnMap> mutually assignable with Row (open case)', () => {
		const row: Row = { id: 'u1' }
		const asOpen: RowOf<ColumnMap> = row
		const asRow: Row = asOpen
		expect(asRow).toBe(row)
	})
})

describe('primary option', () => {
	it('names a non-id primary-key column per table', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { posts: { slug: stringShape(), title: stringShape() } },
			primary: { posts: 'slug' },
		})
		const posts = db.table('posts')
		expect(posts.primary).toBe('slug')
		expect(await posts.set({ slug: 'hello', title: 'Hello' })).toBe('hello')
		expect((await posts.get('hello'))?.title).toBe('Hello')
	})

	it('refuses a primary option that is no record of column names as a VALIDATION error', () => {
		for (const primary of [7, [], { posts: 7 }]) {
			const error = captureError(() =>
				Reflect.construct(Database, [
					{ driver: createInMemoryDriver(), tables: { posts: { id: stringShape() } }, primary },
				]),
			)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
			expect(isDatabaseError(error) ? error.context : undefined).toMatchObject({
				reason: 'invalid',
				path: ['primary'],
			})
		}
	})
})

describe('indexes option', () => {
	it('accepts a per-table indexes option; CRUD works (the scan-only driver ignores it)', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: {
				posts: { id: stringShape(), title: stringShape(), author: stringShape() },
			},
			indexes: { posts: [['title'], ['author', 'title']] },
		})
		const posts = db.table('posts')
		await posts.set({ id: 'p1', title: 'Hello', author: 'u1' })
		await posts.set({ id: 'p2', title: 'World', author: 'u1' })
		expect((await posts.get('p1'))?.title).toBe('Hello')
		expect(await posts.count()).toBe(2)
		expect(
			(
				await posts
					.query()
					.condition({ column: 'author', operator: 'equals', values: ['u1'], connector: 'and' })
					.collect()
			).map((p) => p.id),
		).toEqual(['p1', 'p2'])
	})

	it('refuses an indexes option that is no record of index groups as a VALIDATION error', () => {
		for (const indexes of [7, [], { posts: [[]] }]) {
			const error = captureError(() =>
				Reflect.construct(Database, [
					{ driver: createInMemoryDriver(), tables: { posts: { id: stringShape() } }, indexes },
				]),
			)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
			expect(isDatabaseError(error) ? error.context : undefined).toMatchObject({
				reason: 'invalid',
				path: ['indexes'],
			})
		}
	})
})

describe('unknown option keys', () => {
	it('refuses a key the options do not declare as a VALIDATION error', () => {
		const error = captureError(() =>
			Reflect.construct(Database, [
				{ driver: createInMemoryDriver(), tables: { posts: { id: stringShape() } }, extra: 1 },
			]),
		)
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
		expect(isDatabaseError(error) ? error.context : undefined).toMatchObject({
			reason: 'unknown',
			path: ['extra'],
		})
	})

	it('refuses a key the options do not declare through createDatabase', () => {
		const error = captureError(() =>
			Reflect.apply(createDatabase, undefined, [
				{ driver: createInMemoryDriver(), tables: {}, primay: {} },
			]),
		)
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
		expect(isDatabaseError(error) ? error.context : undefined).toMatchObject({
			reason: 'unknown',
			path: ['primay'],
		})
	})

	it('accepts every declared key', () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { posts: { id: stringShape() } },
			primary: { posts: 'id' },
			indexes: { posts: [['id']] },
			name: 'declared',
			generator: () => 'k',
			version: 1,
			on: {},
			error: () => undefined,
		})
		expect(db.name).toBe('declared')
	})
})

describe('import / export', () => {
	it('imports tables as a typed view over the same driver', async () => {
		const { db, users } = userDatabase()
		const logs = db.import({ logs: { id: stringShape(), msg: stringShape() } }).table('logs')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		await logs.set({ id: 'l1', msg: 'hello' })
		expect((await logs.get('l1'))?.msg).toBe('hello')
		// Same driver/storage: the original table is still intact.
		expect((await users.get('u1'))?.name).toBe('Ada')
	})

	it('shares one emitter, status, merged schema, and terminal close across views', async () => {
		const { db, users } = userDatabase()
		const logs = db.import({ logs: { id: stringShape(), message: stringShape() } })
		const sessions = db.import({ sessions: { id: stringShape(), user: stringShape() } })
		expect(logs.emitter).toBe(db.emitter)
		expect(sessions.emitter).toBe(db.emitter)
		const events = createRecorders<DatabaseEventMap, 'close'>(db.emitter, ['close'])

		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		await logs.table('logs').set({ id: 'l1', message: 'started' })
		await sessions.table('sessions').set({ id: 's1', user: 'u1' })
		expect(db.status).toBe('open')
		expect(logs.status).toBe('open')
		expect(sessions.status).toBe('open')

		await logs.close()
		expect(db.status).toBe('closed')
		expect(sessions.status).toBe('closed')
		await db.close()
		expect(events.close.count).toBe(1)
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CLOSED' })
	})

	it('accepts identical same-name registration and rejects a conflicting schema', () => {
		const { db } = userDatabase()
		const identical = db.import({
			users: { id: stringShape(), name: stringShape(), age: integerShape() },
		})
		expect(identical.emitter).toBe(db.emitter)
		expect(() =>
			db.import({
				users: { id: integerShape(), name: stringShape(), age: integerShape() },
			}),
		).toThrow(expect.objectContaining({ code: 'VALIDATION' }))
	})

	it('restricts import to composition time', async () => {
		const pending = userDatabase().db
		const opening = pending.open()
		expect(() => pending.import({ logs: { id: stringShape(), message: stringShape() } })).toThrow(
			expect.objectContaining({ code: 'CONFLICT' }),
		)
		await opening
		expect(() => pending.import({ sessions: { id: stringShape(), user: stringShape() } })).toThrow(
			expect.objectContaining({ code: 'CONFLICT' }),
		)

		const active = userDatabase().db
		await active.transaction(async () => {
			expect(() => active.import({ logs: { id: stringShape(), message: stringShape() } })).toThrow(
				expect.objectContaining({ code: 'CONFLICT' }),
			)
		})

		const closed = userDatabase().db
		await closed.close()
		expect(() => closed.import({ logs: { id: stringShape(), message: stringShape() } })).toThrow(
			expect.objectContaining({ code: 'CLOSED' }),
		)
	})

	it('retains the complete imported schema across a versioned reopen', async () => {
		const driver = createInMemoryDriver()
		const first = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const firstLogs = first.import({ logs: { id: stringShape(), message: stringShape() } })
		await first.table('users').set({ id: 'u1', name: 'Ada' })
		await firstLogs.table('logs').set({ id: 'l1', message: 'started' })
		await first.close()

		const reopened = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const reopenedLogs = reopened.import({
			logs: { id: stringShape(), message: stringShape() },
		})
		await reopened.open()
		expect((await reopened.table('users').get('u1'))?.name).toBe('Ada')
		expect((await reopenedLogs.table('logs').get('l1'))?.message).toBe('started')
		expect((await driver.metadata?.())?.schema.map((table) => table.name)).toEqual([
			'logs',
			'users',
		])
	})

	it('exports a portable schema per table', () => {
		const { db } = userDatabase()
		const exported = db.export()
		expect(Object.keys(exported)).toEqual(['users'])
		expect(exported.users?.primary).toBe('id')
		expect(exported.users?.schema.type).toBe('object')
		expect(Object.keys(exported.users?.columns ?? {})).toEqual(['id', 'name', 'age'])
	})
})

describe('transactions', () => {
	it('commits on success', async () => {
		const { db, users } = userDatabase()
		await db.transaction(async (transaction) => {
			const scoped = transaction.table('users')
			await scoped.set({ id: 'u1', name: 'Ada', age: 36 })
			await scoped.set({ id: 'u2', name: 'Bo', age: 41 })
		})
		expect(await users.count()).toBe(2)
	})

	it('returns the scope value', async () => {
		const { db } = userDatabase()
		const value = await db.transaction(async (transaction) => {
			await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
			return 'done'
		})
		expect(value).toBe('done')
	})

	it('persists a global UUID generated inside a real Memory transaction', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(stringShape()), kind: stringShape() } },
		})
		const key = await db.transaction(async (transaction) => {
			return transaction.table('events').set({ kind: 'click' })
		})
		expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		if (key === undefined) throw new Error('Expected a generated key')
		expect(await db.table('events').get(key)).toEqual({ id: key, kind: 'click' })
	})

	it('rolls back every write on a throw', async () => {
		const { db, users } = userDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		await expect(
			db.transaction(async (transaction) => {
				const scoped = transaction.table('users')
				await scoped.update('u1', { age: 99 })
				await scoped.set({ id: 'u2', name: 'Bo', age: 41 })
				throw new Error('boom')
			}),
		).rejects.toThrow('boom')
		expect((await users.get('u1'))?.age).toBe(36) // restored
		expect(await users.has('u2')).toBe(false) // never committed
	})

	it('rejects captured root operations and nesting promptly while the scope is active', async () => {
		const { db, users } = userDatabase()
		const imported = db.import({ logs: { id: stringShape(), message: stringShape() } })
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const running = db.transaction(async (transaction) => {
			await transaction.table('users').update('u1', { age: 37 })
			entered.resolve()
			await release.promise
		})
		await entered.promise
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(imported.table('logs').keys()).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(imported.status).toBe('open')
		await expect(db.open()).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(db.close()).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(db.migrate([])).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(
			db.transaction(async () => {
				throw new Error('nested scope ran')
			}),
		).rejects.toMatchObject({ code: 'CONFLICT' })
		release.resolve()
		await running
		expect((await users.get('u1'))?.age).toBe(37)
	})

	it('drains an immediately admitted root write before a failing transaction snapshots', async () => {
		const memory = createInMemoryDriver()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const blocked = new DatabaseSwitch(true)
		const driver = interceptStorage(memory, {
			async write(table, keys, rows, options) {
				if (blocked.active) {
					blocked.disable()
					entered.resolve()
					await release.promise
				}
				await memory.write(table, keys, rows, options)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		const writing = users.set({ id: 'u1', name: 'Ada' })
		await entered.promise
		const reason = new Error('transaction failed')
		const started = new DatabaseSwitch()
		const running = db.transaction(async () => {
			started.enable()
			throw reason
		})
		expect(started.active).toBe(false)
		release.resolve()
		await writing
		await expect(running).rejects.toBe(reason)
		expect(started.active).toBe(true)
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada' })
	})

	it('closes admission first and drains an admitted delayed write before driver close', async () => {
		const memory = createInMemoryDriver()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const closes = createRecorder<[]>()
		const blocked = new DatabaseSwitch(true)
		const intercepted = interceptStorage(memory, {
			async write(table, keys, rows, options) {
				if (blocked.active) {
					blocked.disable()
					entered.resolve()
					await release.promise
				}
				await memory.write(table, keys, rows, options)
			},
		})
		const driver = createInMemoryAdapter(intercepted, {
			async close() {
				closes.handler()
				await memory.close()
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		const writing = users.set({ id: 'u1', name: 'Ada' })
		await entered.promise
		const closing = db.close()
		expect(db.status).toBe('closed')
		expect(closes.count).toBe(0)
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CLOSED' })
		release.resolve()
		await writing
		await closing
		expect(closes.count).toBe(1)
	})

	it('admits each root iterator continuation and cleans a rejected source exactly once', async () => {
		const memory = createInMemoryDriver()
		const cleanups = createRecorder<[]>()
		const driver = createInMemoryAdapter(memory, {
			scan(table) {
				return new IteratorSource(
					new RecordingIterator(memory.scan(table)[Symbol.asyncIterator](), cleanups.handler),
				)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		await users.set([
			{ id: 'u1', name: 'Ada' },
			{ id: 'u2', name: 'Bo' },
		])

		const iterator = users.scan()[Symbol.asyncIterator]()
		expect((await iterator.next()).value?.id).toBe('u1')
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const running = db.transaction(async () => {
			entered.resolve()
			await release.promise
		})
		await entered.promise
		await expect(iterator.next()).rejects.toMatchObject({ code: 'CONFLICT' })
		await Promise.resolve()
		expect(cleanups.count).toBe(1)
		release.resolve()
		await running
		expect((await iterator.next()).done).toBe(true)
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada' })

		const closed = users.scan()[Symbol.asyncIterator]()
		expect((await closed.next()).value?.id).toBe('u1')
		await db.close()
		await expect(closed.next()).rejects.toMatchObject({ code: 'CLOSED' })
		await Promise.resolve()
		expect(cleanups.count).toBe(2)
	})

	it('invalidates scoped tables, queries, cursors, and partially consumed streams after settle', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const captured = Promise.withResolvers<{
			readonly table: TableInterface<UserRow>
			readonly query: QueryInterface<UserRow>
			readonly cursor: CursorInterface<UserRow>
			readonly iterator: AsyncIterator<UserRow>
		}>()
		await db.transaction(async (transaction) => {
			const table = transaction.table('users')
			await table.set({ id: 'u1', name: 'Ada', age: 36 })
			await table.set({ id: 'u2', name: 'Bo', age: 41 })
			const query = table
				.query()
				.condition({ column: 'age', operator: 'above', values: [20], connector: 'and' })
			const cursor = await table.cursor()
			const iterator = table.scan()[Symbol.asyncIterator]()
			expect((await iterator.next()).value?.id).toBe('u1')
			captured.resolve({ table, query, cursor, iterator })
		})
		const { table, query, cursor, iterator } = await captured.promise
		await expect(table.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(query.collect()).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(cursor.next()).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(iterator.next()).rejects.toMatchObject({ code: 'CONFLICT' })
	})

	it('drains an unawaited accepted update while root access remains blocked', async () => {
		const memory = createInMemoryDriver()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const held = new DatabaseSwitch(true)
		const driver = interceptStorage(memory, {
			async read(table, keys) {
				if (held.active) {
					held.disable()
					entered.resolve()
					await release.promise
				}
				return memory.read(table, keys)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const users = db.table('users')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const captured = Promise.withResolvers<TableInterface<UserRow>>()
		const running = db.transaction(async (transaction) => {
			const scoped = transaction.table('users')
			captured.resolve(scoped)
			const operation = scoped.update('u1', { age: 37 })
			await entered.promise
			expect(operation).toBeInstanceOf(Promise)
		})
		const scoped = await captured.promise
		await entered.promise
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		release.resolve()
		await running
		expect((await users.get('u1'))?.age).toBe(37)
		await expect(scoped.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
	})

	it('rolls back when an unawaited accepted operation rejects', async () => {
		const { db, users } = userDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		await expect(
			db.transaction(async (transaction) => {
				const operation = transaction.table('users').add({ id: 'u1', name: 'Duplicate', age: 99 })
				expect(operation).toBeInstanceOf(Promise)
			}),
		).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })
	})

	it('preserves a scope rejection exactly after accepted work drains', async () => {
		const { db, users } = userDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const reason = Number.NaN
		await expect(
			db.transaction(async (transaction) => {
				const operation = transaction.table('users').update('u1', { age: 99 })
				expect(operation).toBeInstanceOf(Promise)
				throw reason
			}),
		).rejects.toBe(reason)
		expect((await users.get('u1'))?.age).toBe(36)
	})

	it('drains accepted work and rolls back after a synchronous callback throw', async () => {
		const memory = createInMemoryDriver()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const blocking = new DatabaseSwitch()
		const driver = interceptStorage(memory, {
			async write(table, keys, rows, options) {
				if (blocking.active) {
					entered.resolve()
					await release.promise
				}
				await memory.write(table, keys, rows, options)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const users = db.table('users')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		blocking.enable()
		const scoped = Promise.withResolvers<TableInterface<UserRow>>()
		const reason = Symbol('synchronous callback failure')
		const running = db.transaction((transaction) => {
			const table = transaction.table('users')
			scoped.resolve(table)
			void table.update('u1', { age: 99 })
			throw reason
		})
		await entered.promise
		await expect((await scoped.promise).get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		release.resolve()
		await expect(running).rejects.toBe(reason)
		expect((await users.get('u1'))?.age).toBe(36)
	})
})

describe('transaction() abort signal (journal scope)', () => {
	it('checks the abort signal at entry before creating the journal', async () => {
		const { db } = userDatabase()
		const controller = new AbortController()
		controller.abort('too slow')
		await expect(
			db.transaction(
				async () => {
					throw new Error('should not run')
				},
				{ signal: controller.signal },
			),
		).rejects.toMatchObject({ code: 'ABORTED' })
		expect(db.status).toBe('idle')
	})
})

// ── Emitter — the PUSH observation surface ───────────────────────────────────
//
// `.claude/rules/patterns.md` § Stateful emitters owns this pattern.
// The Database exposes a typed `emitter` (`DatabaseEventMap`) carrying its connection +
// transaction lifecycle for fire-and-forget observers. Every event is emitted directly; the
// emitter isolates a listener throw (it can never escape into the snapshot / commit / rollback
// flow — `.claude/rules/patterns.md` § Listener isolation), routing it to the emitter's own
// `error` handler (the `error` option), and
// every emit sits AFTER its transition (`commit` after the scope succeeds, `rollback` after
// every table is restored — and the `rollback` emit OBSERVES the propagated error, never
// swallowing it). These pin: each event fires at the right moment; `on?` wires initial
// listeners; and the LOAD-BEARING emit-safety guarantee — a throwing observer can corrupt
// neither the committed state nor the propagation of the original transaction error, yet the
// `error` handler fires.

// The DatabaseEventMap event names recorded across the emitter tests — fed to the shipped
// `createRecorders` (`.claude/rules/tests.md` § Shared test infrastructure: the per-event
// wiring lives in `@orkestrel/test`; this file
// keeps only the names its scenarios observe). Each list carries its own exact union rather
// than `keyof DatabaseEventMap`, because a name in the type argument that the array omits
// reads `undefined` at runtime under a non-optional recorder type.

describe('Database — emitter (push observation surface)', () => {
	it('fires open once on lazy first-use connect and then fires terminal close', async () => {
		const { db, users } = userDatabase()
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		expect(events.open.count).toBe(0) // idle — nothing connected yet
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		expect(events.open.count).toBe(1) // the lazy connect fired `open` once
		await users.get('u1') // a further op re-awaits the cached connect — no new `open`
		expect(events.open.count).toBe(1)
		await db.close()
		expect(events.close.calls).toEqual([[]])
	})

	it('fires open on an explicit open() with no operation', async () => {
		const { db } = userDatabase()
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		await db.open()
		expect(events.open.calls).toEqual([[]])
	})

	it('fires transaction then commit on a successful scope (no rollback)', async () => {
		const { db } = userDatabase()
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		await db.transaction(async (transaction) => {
			await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
		})
		expect(events.transaction.count).toBe(1)
		expect(events.commit.count).toBe(1)
		expect(events.rollback.count).toBe(0)
	})

	it('fires transaction then rollback (with the error) on a throwing scope; commit never fires', async () => {
		const { db, users } = userDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		const boom = new Error('boom')
		await expect(
			db.transaction(async (transaction) => {
				await transaction.table('users').update('u1', { age: 99 })
				throw boom
			}),
		).rejects.toBe(boom)
		expect(events.transaction.count).toBe(1)
		expect(events.commit.count).toBe(0) // a throwing scope never commits
		// `rollback` fired once, carrying the propagated error — and the table was restored.
		expect(events.rollback.calls).toEqual([[boom]])
		expect((await users.get('u1'))?.age).toBe(36)
	})

	it('emits no rollback event when rollback itself fails', async () => {
		const memory = createInMemoryDriver()
		const failure = new Error('rollback failed')
		const reason = new Error('scope failed')
		const failing = new DatabaseSwitch()
		// The journal restores a scope's inserted row through a delete, which fails here.
		const driver = interceptStorage(memory, {
			async delete(table, keys, options) {
				if (failing.active) throw failure
				return memory.delete(table, keys, options)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		const error = await db
			.transaction(async (transaction) => {
				await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
				failing.enable()
				throw reason
			})
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('DRIVER')
		expect(error.context).toEqual({ cause: failure, transaction: reason })
		expect(events.transaction.count).toBe(1)
		expect(events.commit.count).toBe(0)
		expect(events.rollback.count).toBe(0)
	})

	it('preserves native rollback cleanup and transaction evidence in one DRIVER error', async () => {
		const memory = createInMemoryDriver()
		const cleanup = new Error('native cleanup failed')
		const reason = new Error('native scope failed')
		const driver = createInMemoryAdapter(memory, {
			async transaction(scope) {
				const journal = new StorageJournal(memory)
				try {
					return await scope(journal)
				} catch {
					await journal.restore()
					throw cleanup
				}
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		const error = await db
			.transaction(async (transaction) => {
				await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
				throw reason
			})
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('DRIVER')
		expect(error.context).toEqual({ cause: cleanup, transaction: reason })
		expect(events.rollback.count).toBe(0)
		expect(await db.table('users').get('u1')).toBeUndefined()
	})

	it('wires initial listeners from the `on` option at construction', async () => {
		const open = createRecorder<[]>()
		const commit = createRecorder<[]>()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
			on: { open: open.handler, commit: commit.handler },
		})
		await db.transaction(async (transaction) => {
			await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 })
		})
		expect(open.calls).toEqual([[]]) // the lazy connect inside the txn fired `open`
		expect(commit.calls).toEqual([[]])
	})

	it('isolates a throwing commit listener without corrupting committed state and routes it to the error handler', async () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const { db, users } = userDatabase(errors.handler)
		// A buggy `commit` observer that throws on the audited transaction path. It must NOT
		// undo the commit nor escape the transaction.
		db.emitter.on('commit', () => {
			throw new Error('commit observer blew up')
		})
		// The transaction still resolves (the throw never escaped) and the writes committed.
		await db.transaction(async (transaction) => {
			const scoped = transaction.table('users')
			await scoped.set({ id: 'u1', name: 'Ada', age: 36 })
			await scoped.set({ id: 'u2', name: 'Bo', age: 41 })
		})
		// THE LOAD-BEARING ASSERTION: the committed state is intact despite the throwing observer.
		expect(await users.count()).toBe(2)
		expect((await users.get('u1'))?.name).toBe('Ada')
		// The throw was routed to the emitter's error handler — (error, event) order.
		expect(errors.calls).toEqual([[expect.any(Error), 'commit']])
		// A fresh transaction still commits after the storm.
		await db.transaction(async (transaction) =>
			transaction.table('users').set({ id: 'u3', name: 'Cy', age: 22 }),
		)
		expect(await users.count()).toBe(3)
	})

	it('isolates a throwing rollback listener without suppressing the propagated transaction error', async () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const { db, users } = userDatabase(errors.handler)
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		db.emitter.on('rollback', () => {
			throw new Error('rollback observer blew up')
		})
		const boom = new Error('boom')
		// THE LOAD-BEARING ASSERTION: the ORIGINAL transaction error still propagates — the
		// throwing `rollback` observer did not replace or swallow it.
		await expect(
			db.transaction(async (transaction) => {
				await transaction.table('users').update('u1', { age: 99 })
				throw boom
			}),
		).rejects.toBe(boom)
		expect((await users.get('u1'))?.age).toBe(36) // the rollback still restored the table
		expect(errors.calls).toEqual([[expect.any(Error), 'rollback']])
	})

	it('isolates a throwing error handler without escaping or recursing', async () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const { db, users } = userDatabase((error, event) => {
			errors.handler(error, event)
			throw new Error('error handler blew up too')
		})
		db.emitter.on('commit', () => {
			throw new Error('commit listener blew up')
		})
		// The transaction STILL commits — neither throw escaped into the flow.
		await db.transaction(async (transaction) =>
			transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36 }),
		)
		expect(await users.count()).toBe(1)
		// The error handler fired exactly once (its own throw was swallowed, not re-entered —
		// so it could not recurse).
		expect(errors.count).toBe(1)
		expect(errors.calls[0]?.[1]).toBe('commit')
	})
})

// ── migrate() ─────────────────────────────────────────────────────────────────
//
// Diffs a caller-supplied `deployed` schema against the database's declared schema
// by using `planMigration`, applies the resulting plan through the driver's optional
// `migrate` hook, and returns the applied plan. Throws `MIGRATION` when the driver
// lacks the hook (propagated driver errors, for example unknown-table, pass through
// as-is — covered by `InMemoryDriver`'s own tests and `conformDriver`). Checks abort
// at entry.
// Emits `migrate` AFTER a successful apply (`.claude/rules/patterns.md` § Stateful emitters).

describe('migrate()', () => {
	it('applies a column.remove plan, strips stored rows, and emits migrate once', async () => {
		const driver = createInMemoryDriver()
		const deployed: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [
					{ name: 'id', storage: 'text', optional: false, nullable: false },
					{ name: 'name', storage: 'text', optional: false, nullable: false },
					{ name: 'legacy', storage: 'text', optional: false, nullable: false },
				],
				indexes: [],
			},
		]
		await driver.open(deployed)
		await driver.write('users', 'u1', { id: 'u1', name: 'Ada', legacy: 'remove' })
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		const plan = await db.migrate(deployed)
		expect(plan.steps).toEqual([{ operation: 'column.remove', table: 'users', column: 'legacy' }])
		expect(events.migrate.calls).toEqual([[plan]])
		expect(events.migrate.count).toBe(1)
		expect(await db.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
	})

	it('rejects an explicit deployed schema after the database has opened', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		await db.open()
		await expect(db.migrate(tableSchemas('users'))).rejects.toMatchObject({ code: 'CONFLICT' })
	})

	it('rejects with MIGRATION when the driver has no migrate hook; no event fires', async () => {
		const memory = createInMemoryDriver()
		const driver = createInMemoryAdapter(memory)
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		await expect(db.migrate([])).rejects.toMatchObject({ code: 'MIGRATION' })
		expect(events.migrate.count).toBe(0)
	})

	it('checks the abort signal at entry; driver.migrate is never called, no event fires', async () => {
		const memory = createInMemoryDriver()
		const calls: MigrationInput[] = []
		const driver = createInMemoryAdapter(memory, {
			async migrate(plan) {
				calls.push(plan)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		const controller = new AbortController()
		controller.abort('too slow')
		await expect(db.migrate([], { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
		})
		expect(calls).toEqual([])
		expect(events.migrate.count).toBe(0)
	})

	it('fails closed after apply rejection and allows an explicit migration retry', async () => {
		const memory = createInMemoryDriver()
		const failure = new Error('apply failed')
		const applies = new DatabaseCounter()
		const driver = createInMemoryAdapter(memory, {
			async migrate(input) {
				applies.next()
				if (applies.count === 1) throw failure
				await memory.migrate?.(input)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		const events = createRecorders<DatabaseEventMap, 'open' | 'migrate' | 'close'>(db.emitter, [
			'open',
			'migrate',
			'close',
		])

		await expect(db.migrate([])).rejects.toBe(failure)
		expect(db.status).toBe('idle')
		expect(events.open.count).toBe(0)
		expect(events.migrate.count).toBe(0)
		await expect(db.open()).rejects.toBe(failure)
		await expect(users.keys()).rejects.toBe(failure)

		const plan = await db.migrate([])
		expect(applies.count).toBe(2)
		expect(db.status).toBe('open')
		expect(events.open.calls).toEqual([[]])
		expect(events.migrate.calls).toEqual([[plan]])
		await users.set({ id: 'u1', name: 'Ada' })
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada' })
		await db.close()
		expect(events.close.calls).toEqual([[]])
	})

	it('returns a zero-step plan and still invokes the driver when deployed matches declared', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		const deployed: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [
					{ name: 'id', storage: 'text', optional: false, nullable: false },
					{ name: 'name', storage: 'text', optional: false, nullable: false },
				],
				indexes: [],
			},
		]
		const plan = await db.migrate(deployed)
		expect(plan.steps).toEqual([])
		expect(events.migrate.calls).toEqual([[plan]])
	})

	it('rejects an unsafe required-column migration before opening or stamping the driver', async () => {
		const driver = createInMemoryDriver()
		const deployed: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
				indexes: [],
			},
		]
		await driver.open(deployed)
		await driver.write('users', 'u1', { id: 'u1' })
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 2,
		})
		await expect(db.migrate(deployed)).rejects.toMatchObject({
			code: 'MIGRATION',
			context: { table: 'users', column: 'name' },
		})
		expect(db.status).toBe('idle')
		expect(await driver.read('users', 'u1')).toEqual({ id: 'u1' })
		expect(await driver.metadata?.()).toBeUndefined()
	})
})

// ── version reconciliation (open()) ──────────────────────────────────────────
//
// When `version` is set and the driver implements BOTH `metadata` and `stamp`, `open()`
// reconciles the driver's persisted `DriverMetadata` against the declared version INSIDE the
// same lazy-connect chain, AFTER the `open` event (`.claude/rules/patterns.md`
// § Stateful emitters — emit after the transition).

describe('version reconciliation (open())', () => {
	it('stamps { version, declared schema } on a fresh memory driver without a migrate event', async () => {
		const driver = createInMemoryDriver()
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		await db.open()
		expect(events.migrate.count).toBe(0)
		const metadata = await driver.metadata?.()
		expect(metadata?.version).toBe(1)
		expect(metadata?.schema.map((table) => table.name)).toEqual(['users'])
	})

	it('applies a column.remove plan, strips rows, and re-stamps when reopening at a higher version', async () => {
		const driver = createInMemoryDriver()
		const legacySchema: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [
					{ name: 'id', storage: 'text', optional: false, nullable: false },
					{ name: 'name', storage: 'text', optional: false, nullable: false },
					{ name: 'legacy', storage: 'text', optional: false, nullable: false },
				],
				indexes: [],
			},
		]
		await driver.open(legacySchema)
		await driver.write('users', 'u1', { id: 'u1', name: 'Ada', legacy: 'x' })
		await driver.stamp?.({ version: 1, schema: legacySchema })

		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 2,
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		await db.open()
		expect(events.migrate.count).toBe(1)
		expect(events.migrate.calls[0]?.[0]?.steps).toEqual([
			{ operation: 'column.remove', table: 'users', column: 'legacy' },
		])
		expect(await driver.read('users', 'u1')).toEqual({ id: 'u1', name: 'Ada' })
		const metadata = await driver.metadata?.()
		expect(metadata?.version).toBe(2)
	})

	it('rejects MIGRATION on open() when the stored version is newer than declared', async () => {
		const driver = createInMemoryDriver()
		await driver.open([])
		await driver.stamp?.({ version: 5, schema: [] })
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		await expect(db.open()).rejects.toMatchObject({ code: 'MIGRATION' })
	})

	it('rejects MIGRATION on open() when the stored schema drifts at the declared version', async () => {
		const driver = createInMemoryDriver()
		const stored: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
				indexes: [],
			},
		]
		await driver.open(stored)
		await driver.stamp?.({ version: 1, schema: stored })
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		await expect(db.open()).rejects.toMatchObject({ code: 'MIGRATION' })
	})

	it('accepts table, column, and index-list reordering during same-version reconciliation', async () => {
		const driver = createInMemoryDriver()
		const stored: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [
					{ name: 'name', storage: 'text', optional: false, nullable: false },
					{ name: 'id', storage: 'text', optional: false, nullable: false },
				],
				indexes: [],
			},
		]
		await driver.open(stored)
		await driver.stamp?.({ version: 1, schema: stored })
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		await expect(db.open()).resolves.toBeUndefined()
	})

	it('rejects MIGRATION on open() when the stored version is older, the plan is non-empty, and the driver lacks migrate', async () => {
		const legacySchema: readonly TableSchema[] = [
			{
				name: 'users',
				primary: 'id',
				columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
				indexes: [],
			},
		]
		const { driver } = createReconciliationDriver({
			metadata: true,
			stamp: true,
			initial: { version: 1, schema: legacySchema },
		})
		await driver.open?.(legacySchema)
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 2,
		})
		await expect(db.open()).rejects.toMatchObject({ code: 'MIGRATION' })
	})

	it('skips reconciliation and metadata/stamp hooks when version is unset', async () => {
		const { driver, metadataCalls, stampCalls } = createReconciliationDriver({
			metadata: true,
			stamp: true,
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		await db.open()
		expect(metadataCalls).toEqual([])
		expect(stampCalls).toEqual([])
	})

	it('skips every reconciliation hook, migration, and event when version is set with only metadata', async () => {
		const { driver, metadataCalls, stampCalls, migrateCalls } = createReconciliationDriver({
			metadata: true,
			stamp: false,
			migrate: true,
			initial: { version: 0, schema: [] },
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		await expect(db.open()).resolves.toBeUndefined()
		expect(metadataCalls).toEqual([])
		expect(stampCalls).toEqual([])
		expect(migrateCalls).toEqual([])
		expect(events.migrate.count).toBe(0)
	})

	it('skips every reconciliation hook, migration, and event when version is set with only stamp', async () => {
		const { driver, metadataCalls, stampCalls, migrateCalls } = createReconciliationDriver({
			metadata: false,
			stamp: true,
			migrate: true,
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		const events = createRecorders<DatabaseEventMap, MigrateEvent>(db.emitter, MIGRATE_EVENTS)
		await expect(db.open()).resolves.toBeUndefined()
		expect(metadataCalls).toEqual([])
		expect(stampCalls).toEqual([])
		expect(migrateCalls).toEqual([])
		expect(events.migrate.count).toBe(0)
	})

	it('succeeds silently on open() when version is set and the driver lacks metadata and stamp', async () => {
		const memory = createInMemoryDriver()
		const driver = createInMemoryAdapter(memory)
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
			version: 1,
		})
		await expect(db.open()).resolves.toBeUndefined()
		expect(db.status).toBe('open')
	})
})

describe('Database — journal scope on a driver without transaction', () => {
	it('reads K prior rows, restores K on rejection, and never scans', async () => {
		const { recorder, db, users } = createRecordedUsers()
		const rows = buildUserRows(1000)
		await users.set(rows)
		const touched = rows.slice(0, 10)
		const reason = new Error('scope failed')
		const { calls } = await recorder.measure(() =>
			db
				.transaction(async (transaction) => {
					await transaction.table('users').set(touched.map((row) => ({ ...row, name: 'Changed' })))
					throw reason
				})
				.catch((error: unknown) => error),
		)
		expect(tallyCalls(calls, 'read')).toEqual({ calls: 1, keys: 10, rows: 10 })
		// One write for the scope's batch, one for the restore.
		expect(tallyCalls(calls, 'write')).toEqual({ calls: 2, keys: 20, rows: 0 })
		expect(tallyCalls(calls, 'scan').calls).toBe(0)
		expect(tallyCalls(calls, 'keys').calls).toBe(0)
		expect(await users.get(touched.map((row) => row.id))).toEqual(touched)
	})

	it('deletes on rejection each key the scope inserted', async () => {
		const { recorder, db, users } = createRecordedUsers()
		await users.set(buildUserRows(2))
		const { calls } = await recorder.measure(() =>
			db
				.transaction(async (transaction) => {
					await transaction.table('users').add([
						{ id: 'n1', name: 'New', age: 1 },
						{ id: 'n2', name: 'New', age: 2 },
					])
					await transaction.table('users').remove('u0')
					throw new Error('scope failed')
				})
				.catch((error: unknown) => error),
		)
		expect(tallyCalls(calls, 'delete')).toEqual({ calls: 2, keys: 3, rows: 0 })
		expect(await users.keys()).toEqual(['u0', 'u1'])
		expect(await users.get('u0')).toEqual({ id: 'u0', name: 'User 0', age: 0 })
	})

	it('journals a cleared table alone and restores it on rejection', async () => {
		const recorder = new StorageRecorder(createInMemoryDriver())
		const db = createDatabase({
			driver: recorder.driver,
			tables: {
				users: { id: stringShape(), name: stringShape() },
				posts: { id: stringShape(), title: stringShape() },
			},
		})
		await db.table('users').set([
			{ id: 'u1', name: 'Ada' },
			{ id: 'u2', name: 'Grace' },
		])
		await db.table('posts').set({ id: 'p1', title: 'Intro' })
		const { calls } = await recorder.measure(() =>
			db
				.transaction(async (transaction) => {
					await transaction.table('users').clear()
					await transaction.table('users').set({ id: 'u3', name: 'Alan' })
					throw new Error('scope failed')
				})
				.catch((error: unknown) => error),
		)
		expect(tallyCalls(calls, 'keys').calls).toBe(1)
		expect(tallyCalls(calls, 'scan').calls).toBe(0)
		// The users capture reads its two rows; a write to the cleared table reads no prior row.
		expect(tallyCalls(calls, 'read')).toEqual({ calls: 1, keys: 2, rows: 2 })
		expect(await db.table('users').keys()).toEqual(['u1', 'u2'])
		expect(await db.table('posts').keys()).toEqual(['p1'])
	})

	it('records nothing for a failed first-touch read, so a later write records its prior row', async () => {
		const memory = createInMemoryDriver()
		const failing = new DatabaseSwitch(true)
		const failure = new Error('transient read failure')
		const driver = interceptStorage(memory, {
			async read(table, keys) {
				if (failing.active) {
					failing.disable()
					throw failure
				}
				return memory.read(table, keys)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		await users.set({ id: 'u1', name: 'Ada' })
		failing.enable()
		const reason = new Error('scope failed')
		const outcomes = Promise.withResolvers<readonly string[]>()
		await expect(
			db.transaction(async (transaction) => {
				const scoped = transaction.table('users')
				const first = await scoped.set({ id: 'u1', name: 'First' }).then(
					() => 'written',
					(error: unknown) => (error === failure ? 'read failed' : 'unexpected'),
				)
				const second = await scoped.set({ id: 'u1', name: 'Second' }).then(
					() => 'written',
					() => 'refused',
				)
				outcomes.resolve([first, second])
				throw reason
			}),
		).rejects.toBe(reason)
		expect(await outcomes.promise).toEqual(['read failed', 'written'])
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada' })
	})

	it('records nothing for a failed clear capture, so a retried clear and a later write restore', async () => {
		const memory = createInMemoryDriver()
		const failing = new DatabaseSwitch()
		const failure = new Error('transient capture failure')
		const driver = interceptStorage(memory, {
			async read(table, keys) {
				if (failing.active) {
					failing.disable()
					throw failure
				}
				return memory.read(table, keys)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		await users.set([
			{ id: 'u1', name: 'Ada' },
			{ id: 'u2', name: 'Grace' },
		])
		const reason = new Error('scope failed')
		const outcomes = Promise.withResolvers<readonly string[]>()
		await expect(
			db.transaction(async (transaction) => {
				const scoped = transaction.table('users')
				failing.enable()
				const first = await scoped.clear().then(
					() => 'cleared',
					(error: unknown) => (error === failure ? 'capture failed' : 'unexpected'),
				)
				const retried = await scoped.clear().then(
					() => 'cleared',
					() => 'refused',
				)
				const written = await scoped.set({ id: 'u3', name: 'Alan' }).then(
					() => 'written',
					() => 'refused',
				)
				outcomes.resolve([first, retried, written])
				throw reason
			}),
		).rejects.toBe(reason)
		expect(await outcomes.promise).toEqual(['capture failed', 'cleared', 'written'])
		expect(await users.get(['u1', 'u2', 'u3'])).toEqual([
			{ id: 'u1', name: 'Ada' },
			{ id: 'u2', name: 'Grace' },
			undefined,
		])
	})

	it('keeps every write of a scope that fulfills, recording no restore', async () => {
		const { recorder, db, users } = createRecordedUsers()
		await users.set(buildUserRows(3))
		const { calls } = await recorder.measure(() =>
			db.transaction(async (transaction) => {
				await transaction.table('users').update(['u0', 'u1'], { name: 'Kept' })
			}),
		)
		expect(tallyCalls(calls, 'write')).toEqual({ calls: 1, keys: 2, rows: 0 })
		expect((await users.get(['u0', 'u1', 'u2'])).map((row) => row?.name)).toEqual([
			'Kept',
			'Kept',
			'User 2',
		])
	})
})

describe('Database — contract cache', () => {
	it('gives an imported view of a same-named table its own stable contract', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape({ min: 1 }) } },
		})
		const strict = db.import({ users: { id: stringShape(), name: stringShape({ min: 5 }) } })
		const loose = db.table('users')
		const tight = strict.table('users')
		expect(db.table('users').contract).toBe(loose.contract)
		expect(strict.table('users').contract).toBe(tight.contract)
		expect(tight.contract).not.toBe(loose.contract)
		await expect(loose.set({ id: 'u1', name: '' })).rejects.toMatchObject({ code: 'VALIDATION' })
		await expect(tight.set({ id: 'u1', name: 'Ada' })).rejects.toMatchObject({ code: 'VALIDATION' })
		await loose.set({ id: 'u1', name: 'Ada' })
		await tight.set({ id: 'u2', name: 'Grace' })
		expect(await loose.keys()).toEqual(['u1', 'u2'])
	})

	it('compiles each table contract once and shares it with every transaction', async () => {
		const { db } = userDatabase()
		const contract = db.table('users').contract
		expect(db.table('users').contract).toBe(contract)
		const scoped = await db.transaction(async (transaction) => transaction.table('users').contract)
		expect(scoped).toBe(contract)
	})
})

describe('Database — the query door in every view', () => {
	it('admits a read through the columns of a transaction table and of an imported view', async () => {
		const recorder = new StorageRecorder(createInMemoryDriver())
		const db = createDatabase({
			driver: recorder.driver,
			tables: { users: { id: stringShape(), age: integerShape() } },
		})
		const posts = db.import(
			{ posts: { slug: stringShape(), title: stringShape() } },
			{ posts: 'slug' },
		)
		await db.table('users').set({ id: 'u1', age: 36 })
		const refused: QueryInput = {
			conditions: [{ column: 'age', operator: 'equals', values: ['36'], connector: 'and' }],
		}
		const { value, calls } = await recorder.measure(() =>
			db
				.transaction((scope) => scope.table('users').records(refused))
				.catch((caught: unknown) => caught),
		)
		expect(value).toMatchObject({ code: 'VALIDATION', context: { table: 'users', column: 'age' } })
		expect(calls).toEqual([])
		const imported = await recorder.measure(() =>
			posts
				.table('posts')
				.count({
					conditions: [{ column: 'age', operator: 'present', values: [], connector: 'and' }],
				})
				.catch((caught: unknown) => caught),
		)
		expect(imported.calls).toEqual([])
		expect(imported.value).toMatchObject({ code: 'VALIDATION', context: { table: 'posts' } })
		await posts.table('posts').set({ slug: 'hello', title: 'Hello' })
		expect(
			await posts.table('posts').records({
				conditions: [{ column: 'title', operator: 'starts', values: ['He'], connector: 'and' }],
			}),
		).toEqual([{ slug: 'hello', title: 'Hello' }])
		expect(
			await db.transaction((scope) =>
				scope.table('users').count({
					conditions: [{ column: 'age', operator: 'equals', values: [36], connector: 'and' }],
				}),
			),
		).toBe(1)
	})
})

describe('function column', () => {
	it.each([
		['a top-level', functionShape(), 'function'],
		['a nested', optionalShape(nullableShape(functionShape())), 'function'],
		['an interface', interfaceShape({ get: functionShape() }), 'interface'],
		['a nested interface', optionalShape(interfaceShape({ get: functionShape() })), 'interface'],
		['an undefined', undefinedShape(), 'undefined'],
	])('refuses %s column when the database is created', async (_label, shape, category) => {
		const error = await captureFailure(async () => {
			await Promise.resolve(
				createDatabase({
					driver: createInMemoryDriver(),
					tables: { jobs: { id: stringShape(), run: shape } },
				}),
			)
		})
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.message).toContain(`Column 'run' declares the '${category}' category`)
		expect(error.context).toMatchObject({ column: 'run', category })
	})
})

describe('function nested in a json column', () => {
	const methods: ReadonlyArray<'add' | 'set'> = ['add', 'set']
	it.each(methods)('refuses it at the write through %s', async (method) => {
		const db: DatabaseInterface = createDatabase({
			driver: createInMemoryDriver(),
			tables: { jobs: { id: stringShape(), meta: jsonShape() } },
		})
		const jobs = db.table('jobs')
		const error = await captureFailure(async () => {
			await jobs[method]({ id: 'j1', meta: { run: () => 1 } })
		})
		expect(isDatabaseError(error) ? error.code : undefined).toBe('VALIDATION')
		expect(error instanceof Error ? error.message : '').toContain(
			'meta: type; expected json; received object',
		)
		expect(await jobs.keys()).toEqual([])
	})
})

describe('batch()', () => {
	it('commits multi-table set, add, remove, and clear atomically and emits transaction then commit', async () => {
		const recorder = new StorageRecorder(createInMemoryDriver())
		const db = createDatabase({
			driver: recorder.driver,
			tables: {
				users: { id: optionalShape(stringShape()), name: stringShape(), age: integerShape() },
				logs: { id: stringShape(), text: stringShape() },
			},
			generator: () => 'gen-1',
		})
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		await db.table('logs').set({ id: 'old', text: 'stale' })
		await db.table('users').set({ id: 'drop', name: 'Drop', age: 20 })
		const { value, calls } = await recorder.measure(() =>
			db.batch([
				{ operation: 'set', table: 'users', rows: [{ name: 'Ada', age: 36 }] },
				{ operation: 'add', table: 'users', rows: [{ id: 'u2', name: 'Bo', age: 41 }] },
				{ operation: 'remove', table: 'users', keys: ['drop', 'missing', 'drop'] },
				{ operation: 'clear', table: 'logs' },
				{ operation: 'add', table: 'logs', rows: [{ id: 'l1', text: 'fresh' }] },
			]),
		)
		expect(value).toEqual([[], [], [true, false, false], [], []])
		expect(await db.table('users').keys()).toEqual(['gen-1', 'u2'])
		expect(await db.table('logs').keys()).toEqual(['l1'])
		expect(calls).toEqual([{ member: 'batch', keys: 6, rows: 0, scoped: false }])
		expect([events.transaction.count, events.commit.count, events.rollback.count]).toEqual([
			1, 1, 0,
		])
	})

	it('returns [] with zero calls and zero events for an empty list', async () => {
		const recorder = new StorageRecorder(createInMemoryDriver())
		const db = createDatabase({
			driver: recorder.driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		const { value, calls } = await recorder.measure(() => db.batch([]))
		expect(value).toEqual([])
		expect(calls).toEqual([])
		expect(events.transaction.count).toBe(0)
	})

	it('validates schema, unknown tables, lone surrogates, CLOSED, and ABORTED before touching the driver', async () => {
		const recorder = new StorageRecorder(createInMemoryDriver())
		const db = createDatabase({
			driver: recorder.driver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const badRow = await recorder
			.measure(() =>
				db.batch([{ operation: 'set', table: 'users', rows: [{ id: 'u1', name: '\ud800' }] }]),
			)
			.catch((error: unknown) => error)
		expect(badRow).toMatchObject({ code: 'VALIDATION', context: { table: 'users', index: 0 } })
		const controller = new AbortController()
		controller.abort('stop')
		await expect(
			db.batch([{ operation: 'clear', table: 'users' }], { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'ABORTED' })
		const badTable = await captureFailure(async () =>
			Reflect.apply(db.batch, db, [[{ operation: 'clear', table: 'unknown' }]]),
		)
		expect(badTable).toMatchObject({ code: 'NOT_FOUND', context: { table: 'unknown', index: 0 } })
		expect(recorder.calls).toEqual([])
		await db.close()
		await expect(db.batch([{ operation: 'clear', table: 'users' }])).rejects.toMatchObject({
			code: 'CLOSED',
		})
	})

	it('rolls back every earlier table change on mid-batch CONFLICT and emits rollback', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: {
				users: { id: stringShape(), name: stringShape() },
				logs: { id: stringShape(), text: stringShape() },
			},
		})
		await db.table('users').set({ id: 'u1', name: 'Ada' })
		await db.table('logs').set({ id: 'keep', text: 'original' })
		const events = createRecorders<DatabaseEventMap, DatabaseEvent>(db.emitter, DATABASE_EVENTS)
		await expect(
			db.batch([
				{ operation: 'clear', table: 'logs' },
				{ operation: 'add', table: 'users', rows: [{ id: 'u2', name: 'New' }] },
				{ operation: 'add', table: 'users', rows: [{ id: 'u1', name: 'Dup' }] },
			]),
		).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(await db.table('logs').get('keep')).toEqual({ id: 'keep', text: 'original' })
		expect(await db.table('users').keys()).toEqual(['u1'])
		expect([events.transaction.count, events.commit.count, events.rollback.count]).toEqual([
			1, 0, 1,
		])
	})

	it('falls back to driver.transaction and refuses CONFORMANCE when driver has neither batch nor transaction', async () => {
		const inner = createInMemoryDriver()
		const txDriver = createInMemoryAdapter(inner, {
			transaction: async <R>(scope: (storage: typeof inner) => Promise<R>): Promise<R> => {
				const journal = new StorageJournal(inner)
				try {
					return await scope(
						Object.assign({}, inner, {
							read: journal.read.bind(journal),
							write: journal.write.bind(journal),
							insert: journal.insert.bind(journal),
							delete: journal.delete.bind(journal),
							keys: journal.keys.bind(journal),
							scan: journal.scan.bind(journal),
							clear: journal.clear.bind(journal),
						}),
					)
				} catch (error) {
					await journal.restore()
					throw error
				}
			},
		})
		const txDb = createDatabase({
			driver: txDriver,
			tables: {
				users: { id: stringShape(), name: stringShape() },
				logs: { id: stringShape(), text: stringShape() },
			},
		})
		expect(
			await txDb.batch([
				{ operation: 'set', table: 'users', rows: [{ id: 'u1', name: 'Ada' }] },
				{ operation: 'remove', table: 'users', keys: ['missing', 'u1'] },
			]),
		).toEqual([[], [false, true]])
		expect(await txDb.table('users').keys()).toEqual([])

		const bareDriver = {
			open: inner.open.bind(inner),
			close: inner.close.bind(inner),
			read: inner.read.bind(inner),
			write: inner.write.bind(inner),
			insert: inner.insert.bind(inner),
			delete: inner.delete.bind(inner),
			keys: inner.keys.bind(inner),
			scan: inner.scan.bind(inner),
			clear: inner.clear.bind(inner),
		}
		const bareDb = createDatabase({
			driver: bareDriver,
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		await expect(bareDb.batch([{ operation: 'clear', table: 'users' }])).rejects.toMatchObject({
			code: 'CONFORMANCE',
		})
	})
})
