import {
	ACTIVE,
	NONE,
	META_SCHEMA,
	META_ROWS,
	NULL_SCHEMA,
	NULL_ROWS,
	REFINE_SCHEMA,
} from '../../../setupServer.js'
import type { SQLiteDriver } from '../../../setupServer.js'
import type {
	AggregateOperation,
	ColumnSchema,
	Condition,
	DatabaseEventMap,
	QueryInput,
	DriverMetadata,
	MigrationStep,
	TableSchema,
	StorageInterface,
} from '@src/core'
import {
	applyQuery,
	captureFailure,
	computeAggregate,
	conformDriver,
	planRead,
	readPlannedAggregate,
	createDatabase,
	createInMemoryDriver,
	isDatabaseError,
	planMigration,
	StorageJournal,
	tallyCalls,
} from '@src/core'
import {
	compileQuerySQL,
	createSQLiteDriver,
	planSQLiteQuery,
	schemaToIndexes,
	schemaToTable,
} from '@src/server'
import {
	booleanShape,
	integerShape,
	nullableShape,
	optionalShape,
	rawShape,
	shapeShape,
	stringShape,
} from '@orkestrel/contract'
import { createSQLiteDatabase, isSQLiteError } from '@orkestrel/sqlite'
import {
	captureError,
	collect,
	createRecorder,
	createRecorders,
	requireValue,
	waitForDelay,
} from '@orkestrel/test'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
	createDoorTable,
	ILL_FORMED_RESULT,
	readIllFormedText,
	buildCondition,
	buildUserRows,
	DatabaseFixture,
	createRecordedUsers,
	createUnclonableMetadata,
	collectHead,
	EMPTY_STORAGE_CASES,
	EMPTY_TABLE_CASES,
} from '../../../setup.js'
import {
	ADOPTED_SCHEMA,
	SQLITE_SCHEMA as SCHEMA,
	USERS_SQL,
	POSTS_SQL,
	rejectPhysicalOpen,
	computeSQLiteAggregate,
	collectEngineRows,
	collectSQLiteIds,
	collectExpectedIds,
	collectSQLiteRecords,
	createForeignKeyFixture,
	createExplainDatabase,
	createFallbackPagingDatabase,
	createMatrixTables,
	createNestedTables,
	holdWriteLock,
	NESTED_CLASSES,
	nestedReads,
	INDEX_LIST_SQL,
	driverSchema,
	plantTripwire,
	readStatistics,
	buildDriverRow,
	buildDriverRows,
	corruptIndexPage,
	matrixSchema,
	createPagingDatabase,
	EXPLAIN_SCHEMA,
	explainRead,
	isMatrixAdmitted,
	matrixReads,
	pagingRows,
	pinnedRead,
	readChangeCounter,
	replaceTransactionFailure,
	tempDatabasePath,
} from '../../../setupServer.js'

// The SQLite driver's DriverInterface primitives over a real SQLite database
// (`:memory:` and temp files, no mocks — `.claude/rules/tests.md`
// § Test contract): the shared conformance
// battery, keyed CRUD, codec round-trips, the CLOSED gate, native aggregate,
// batches, migrate atomicity, metadata/stamp persistence, a native transaction
// through both the driver directly and the core `Database.transaction`, stream
// laziness, and trusted-parity spot checks against the core engine.

// The shared driver-conformance battery over this backend. `conformDriver` (`@src/core`) owns the
// schema, the required-primitive checks, and the presence-gated optional-hook coverage (migrate /
// stream / transaction); each backend suite registers its own case.
describe('driver conformance — SQLiteDriver', () => {
	it('conforms to DriverInterface', async () => {
		await expect(
			conformDriver(() => createSQLiteDriver({ path: ':memory:' })),
		).resolves.toBeUndefined()
	})
})

// The shared driver-conformance schema — `users` (one of each codec-relevant
// column type) + a non-`id` primary `posts` table — see `driverSchema` in
// setupServer (`.claude/rules/tests.md` § Shared test infrastructure). The
// SQLite battery additionally builds a
// composite `['age', 'name']` index on `users`.
describe('SQLiteDriver', () => {
	const driver = new DatabaseFixture<SQLiteDriver>()

	beforeEach(async () => {
		driver.hold(createSQLiteDriver({ path: ':memory:' }))
		await driver.value.open(SCHEMA)
	})

	afterEach(async () => {
		await driver.value.close()
		driver.clear()
	})

	describe('open', () => {
		it('refuses a raw store value on disk while memory preserves host values', async () => {
			const temp = tempDatabasePath()
			for (const backend of [createSQLiteDriver({ path: temp.path })]) {
				const database = createDatabase({
					driver: backend,
					tables: { calls: { id: stringShape(), arguments: rawShape({}) } },
				})
				try {
					const store = database.table('calls')
					const row = { id: 'call', arguments: { at: new Date(0) } }
					await expect(store.set(row)).rejects.toMatchObject({ code: 'VALIDATION' })
					expect(await store.get('call')).toBeUndefined()
				} finally {
					await database.close()
				}
			}
			temp.cleanup()
			const memory = createDatabase({
				driver: createInMemoryDriver(),
				tables: { calls: { id: stringShape(), arguments: rawShape({}) } },
			})
			try {
				const row = { id: 'call', arguments: { at: new Date(0) } }
				await memory.table('calls').set(row)
				expect(await memory.table('calls').get('call')).toEqual(row)
			} finally {
				await memory.close()
			}
		})
		it('refuses a non-JSON column value without persisting an unreadable row', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			try {
				await target.open(SCHEMA)
				await expect(
					target.write('users', 'invalid', { id: 'invalid', meta: { at: new Date(0) } }),
				).rejects.toMatchObject({ code: 'VALIDATION' })
				expect(await target.read('users', 'invalid')).toBeUndefined()
				await target.close()
				await target.open(SCHEMA)
				expect(await target.read('users', 'invalid')).toBeUndefined()
			} finally {
				await target.close()
				temp.cleanup()
			}
		})
		it('round-trips a shape-valued column through a real table', async () => {
			const database = createDatabase({
				driver: createSQLiteDriver({ path: ':memory:' }),
				tables: { definitions: { id: stringShape(), definition: shapeShape() } },
			})
			try {
				await database.open()
				const definitions = database.table('definitions')
				const row = { id: 'profile', definition: stringShape() }
				await definitions.set(row)
				expect(await definitions.get('profile')).toEqual(row)
			} finally {
				await database.close()
			}
		})
		it('supports an explicit Database migration before the lazy open lifecycle', async () => {
			const database = createDatabase({
				driver: createSQLiteDriver({ path: ':memory:' }),
				tables: { users: { id: stringShape(), name: stringShape() } },
			})
			const plan = await database.migrate([])
			expect(plan.steps).toEqual([
				{
					operation: 'table.add',
					table: {
						name: 'users',
						primary: 'id',
						columns: [
							{ name: 'id', storage: 'text', optional: false, nullable: false },
							{ name: 'name', storage: 'text', optional: false, nullable: false },
						],
						indexes: [],
					},
				},
			])
			await database.table('users').set({ id: 'u1', name: 'Ada' })
			expect(await database.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
			await database.close()
		})

		it('shares imported schema, raises on a nonconforming row, and preserves primary identity across reopen', async () => {
			const temp = tempDatabasePath()
			const firstDriver = createSQLiteDriver({ path: temp.path })
			const first = createDatabase({
				driver: firstDriver,
				tables: { users: { id: stringShape(), name: stringShape({ min: 1 }) } },
				version: 1,
			})
			const logs = first.import({ logs: { id: stringShape(), message: stringShape() } })
			const users = first.table('users')
			try {
				await first.open()
				await firstDriver.write('users', 'a', { id: 'a', name: '' })
				await firstDriver.write('users', 'b', { id: 'b', name: 'Valid' })
				await logs.table('logs').set({ id: 'l1', message: 'started' })
				await expect(users.records({ limit: 1 })).rejects.toMatchObject({
					code: 'DRIVER',
					context: { table: 'users', key: 'a' },
				})
				await expect(collect(users.scan({ limit: 1 }))).rejects.toMatchObject({ code: 'DRIVER' })
				expect(await users.records({ offset: 1 })).toEqual([{ id: 'b', name: 'Valid' }])
				expect(await users.count()).toBe(2)
				const diagnostic = await users
					.set({ id: 'payload-secret', name: '' })
					.catch((caught: unknown) => caught)
				expect(JSON.stringify(diagnostic)).not.toContain('payload-secret')
				await expect(users.update('b', { id: 'moved' })).rejects.toMatchObject({
					code: 'VALIDATION',
				})
				expect(await users.update('b', { id: 'b', name: 'Updated' })).toBe(true)
				await first.close()

				const reopenedDriver = createSQLiteDriver({ path: temp.path })
				try {
					const reopened = createDatabase({
						driver: reopenedDriver,
						tables: { users: { id: stringShape(), name: stringShape({ min: 1 }) } },
						version: 1,
					})
					const reopenedLogs = reopened.import({
						logs: { id: stringShape(), message: stringShape() },
					})
					await reopened.open()
					expect(await reopened.table('users').get('b')).toEqual({ id: 'b', name: 'Updated' })
					expect(await reopenedLogs.table('logs').get('l1')).toEqual({
						id: 'l1',
						message: 'started',
					})
				} finally {
					await reopenedDriver.close()
				}
			} finally {
				await firstDriver.close()
				temp.cleanup()
			}
		})

		it('creates a table and its declared indexes', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
		})

		it('rejects a persisted column whose SQLite affinity differs from the declaration', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			const opened = createSQLiteDriver({ path: temp.path })
			try {
				native.connect()
				native.execute(
					'CREATE TABLE "users" (' +
						'"id" TEXT NOT NULL, "name" TEXT NOT NULL, "age" TEXT NOT NULL, ' +
						'"active" INTEGER NOT NULL, "meta" TEXT, PRIMARY KEY ("id"))',
				)
				native.close()
				const error = await opened.open(SCHEMA).catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
				expect(isDatabaseError(error) ? error.context?.aspect : undefined).toBe('column')
			} finally {
				native.close()
				await opened.close()
				temp.cleanup()
			}
		})

		it('rejects an undeclared trigger on a persisted table', async () => {
			const temp = tempDatabasePath()
			const first = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			const reopened = createSQLiteDriver({ path: temp.path })
			try {
				await first.open(SCHEMA)
				await first.close()
				native.connect()
				native.execute(
					'CREATE TRIGGER "users_guard" BEFORE INSERT ON "users" ' +
						"BEGIN SELECT RAISE(ABORT, 'guarded'); END",
				)
				native.close()
				const error = await reopened.open(SCHEMA).catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
				expect(isDatabaseError(error) ? error.context?.aspect : undefined).toBe('trigger')
			} finally {
				native.close()
				await first.close()
				await reopened.close()
				temp.cleanup()
			}
		})

		it('rejects a declared index name whose physical columns differ', async () => {
			const temp = tempDatabasePath()
			const first = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			const reopened = createSQLiteDriver({ path: temp.path })
			try {
				await first.open(SCHEMA)
				await first.close()
				native.connect()
				native.execute('DROP INDEX "idx_5_users_4_name"')
				native.execute('CREATE INDEX "idx_5_users_4_name" ON "users" ("age")')
				native.close()
				const error = await reopened.open(SCHEMA).catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
				expect(isDatabaseError(error) ? error.context?.aspect : undefined).toBe('index')
			} finally {
				native.close()
				await first.close()
				await reopened.close()
				temp.cleanup()
			}
		})

		it('recreates a missing declared index atomically during open', async () => {
			const temp = tempDatabasePath()
			const first = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			const reopened = createSQLiteDriver({ path: temp.path })
			try {
				await first.open(SCHEMA)
				await first.close()
				native.connect()
				native.execute('DROP INDEX "idx_5_users_4_name"')
				native.close()
				await reopened.open(SCHEMA)
				await reopened.close()
				native.connect()
				const index = native
					.prepare('SELECT "name" FROM "sqlite_schema" WHERE "type" = ? AND "name" = ?')
					.get(['index', 'idx_5_users_4_name'])
				expect(index?.name).toBe('idx_5_users_4_name')
			} finally {
				native.close()
				await first.close()
				await reopened.close()
				temp.cleanup()
			}
		})

		it('rejects a physical table with a missing column', async () => {
			const [error, after] = await rejectPhysicalOpen([
				'CREATE TABLE "users" (' +
					'"id" TEXT NOT NULL, "name" TEXT NOT NULL, "age" INTEGER NOT NULL, ' +
					'"active" INTEGER NOT NULL, PRIMARY KEY ("id"))',
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.aspect : undefined).toBe('columns')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).not.toContain('meta')
			expect(isDatabaseError(after) ? after.code : 'not-database').toBe('CLOSED')
		})

		it('rejects a physical table with an extra column', async () => {
			const [error] = await rejectPhysicalOpen([
				USERS_SQL.replace(', PRIMARY KEY ("id"))', ', "legacy" TEXT, PRIMARY KEY ("id"))'),
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toContain('legacy')
		})

		it('rejects physical required/nullability drift', async () => {
			const [error] = await rejectPhysicalOpen([
				USERS_SQL.replace('"name" TEXT NOT NULL', '"name" TEXT'),
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.column : undefined).toBe('name')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toMatchObject({
				notnull: 0,
			})
		})

		it('rejects a wrong or compound physical primary key', async () => {
			const [wrong] = await rejectPhysicalOpen([
				USERS_SQL.replace('PRIMARY KEY ("id")', 'PRIMARY KEY ("age")'),
			])
			const [compound] = await rejectPhysicalOpen([
				USERS_SQL.replace('PRIMARY KEY ("id")', 'PRIMARY KEY ("id", "name")'),
			])
			expect(isDatabaseError(wrong) ? wrong.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(compound) ? compound.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(compound) ? compound.context?.column : undefined).toBe('name')
		})

		it('rejects a hidden/generated declared column', async () => {
			const generated: readonly TableSchema[] = [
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
			const [error] = await rejectPhysicalOpen(
				[
					'CREATE TABLE "users" (' +
						'"id" TEXT NOT NULL, "name" TEXT NOT NULL GENERATED ALWAYS AS ("id") VIRTUAL, ' +
						'PRIMARY KEY ("id"))',
				],
				generated,
			)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.column : undefined).toBe('name')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toMatchObject({
				hidden: 2,
			})
		})

		it('rejects a view occupying a declared table name', async () => {
			const [error] = await rejectPhysicalOpen([
				'CREATE VIEW "users" AS SELECT ' +
					'\'u1\' AS "id", \'Ada\' AS "name", 36 AS "age", 1 AS "active", NULL AS "meta"',
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.aspect : undefined).toBe('object')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toBe('view')
		})

		it('rejects an undeclared extra unique index', async () => {
			const [error] = await rejectPhysicalOpen([
				USERS_SQL,
				'CREATE UNIQUE INDEX "users_unique_age" ON "users" ("age")',
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toBe('users_unique_age')
		})

		it('rejects a deterministic declared index when its physical form is partial', async () => {
			const [error] = await rejectPhysicalOpen([
				USERS_SQL,
				'CREATE INDEX "idx_5_users_4_name" ON "users" ("name") WHERE "name" <> \'\'',
				'CREATE INDEX "idx_5_users_3_age_4_name" ON "users" ("age", "name")',
			])
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.index : undefined).toBe('idx_5_users_4_name')
			expect(isDatabaseError(error) ? error.context?.actual : undefined).toMatchObject({
				partial: 1,
			})
		})

		it('tolerates an extra nonunique legacy index and an extra table', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			const target = createSQLiteDriver({ path: temp.path })
			try {
				native.connect()
				native.execute(USERS_SQL)
				native.execute(POSTS_SQL)
				native.execute('CREATE INDEX "users_legacy_age" ON "users" ("age")')
				native.execute('CREATE TABLE "legacy" ("id" TEXT PRIMARY KEY)')
				native.close()
				await target.open(SCHEMA)
				expect(await target.keys('users')).toEqual([])
				native.connect()
				expect(
					native
						.prepare('SELECT "name" FROM "sqlite_schema" WHERE "type" = ? AND "name" = ?')
						.get(['table', 'legacy'])?.name,
				).toBe('legacy')
			} finally {
				native.close()
				await target.close()
				temp.cleanup()
			}
		})

		it('rolls back all early table/index creation when a later table mismatches', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			const target = createSQLiteDriver({ path: temp.path })
			const deployed: readonly TableSchema[] = [
				{
					name: 'missing',
					primary: 'id',
					columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
					indexes: [],
				},
				{
					name: 'logs',
					primary: 'id',
					columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
					indexes: [['id']],
				},
				{
					name: 'broken',
					primary: 'id',
					columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
					indexes: [],
				},
			]
			try {
				native.connect()
				native.execute('CREATE TABLE "logs" ("id" TEXT NOT NULL, PRIMARY KEY ("id"))')
				native.execute('CREATE TABLE "broken" ("id" INTEGER NOT NULL, PRIMARY KEY ("id"))')
				native.close()
				const error = await target.open(deployed).catch((caught: unknown) => caught)
				const after = await target.keys('logs').catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
				expect(isDatabaseError(after) ? after.code : 'not-database').toBe('CLOSED')
				native.connect()
				const objects = native
					.prepare('SELECT "name" FROM "sqlite_schema" WHERE "name" IN (?, ?, ?) ORDER BY "name"')
					.all(['missing', 'idx_4_logs_2_id', '_metadata'])
					.map((row) => row.name)
				expect(objects).toEqual([])
			} finally {
				native.close()
				await target.close()
				temp.cleanup()
			}
		})

		it('reopens without error and readies the tables (CREATE TABLE IF NOT EXISTS)', async () => {
			await driver.value.open(SCHEMA)
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await driver.value.keys('posts')).toEqual([])
		})

		it('opens the persisted deployed schema without pre-creating a newer declaration', async () => {
			const temp = tempDatabasePath()
			const users = SCHEMA.filter((table) => table.name === 'users')
			const first = createSQLiteDriver({ path: temp.path })
			await first.open(users)
			await first.stamp?.({ version: 1, schema: users })
			await first.close()

			const reopened = createSQLiteDriver({ path: temp.path })
			await reopened.open(SCHEMA)
			const error = await reopened.keys('posts').catch((caught: unknown) => caught)
			const metadata = await reopened.metadata?.()
			await reopened.close()

			const database = createSQLiteDatabase({ path: temp.path })
			database.connect()
			const physical = database
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
				.get(['posts'])
			database.close()
			temp.cleanup()

			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('NOT_FOUND')
			expect(metadata).toEqual({ version: 1, schema: users })
			expect(physical).toBeUndefined()
		})

		it('fails closed when persisted metadata names a missing table and retries after repair', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			const users = SCHEMA.find((table) => table.name === 'users')
			if (users === undefined) throw new Error('Expected users schema')
			try {
				await target.open(SCHEMA)
				await target.write('posts', 'intro', { slug: 'intro', title: 'Preserved' })
				await target.stamp?.({ version: 1, schema: SCHEMA })
				await target.close()

				native.connect()
				native.execute('DROP TABLE "users"')
				native.close()

				const error = await target.open(SCHEMA).catch((caught: unknown) => caught)
				expect(error).toMatchObject({
					code: 'DRIVER',
					message: 'Stored SQLite table is missing',
					context: { table: 'users', aspect: 'missing' },
				})
				await expect(target.keys('posts')).rejects.toMatchObject({ code: 'CLOSED' })

				native.connect()
				const absent = native
					.prepare('SELECT "name" FROM "sqlite_schema" WHERE "type" = ? AND "name" = ?')
					.get(['table', 'users'])
				const preserved = native
					.prepare('SELECT "title" FROM "posts" WHERE "slug" = ?')
					.get(['intro'])
				expect(absent).toBeUndefined()
				expect(preserved?.title).toBe('Preserved')
				native.execute(schemaToTable(users))
				for (const sql of schemaToIndexes(users)) native.execute(sql)
				native.close()

				await target.open(SCHEMA)
				expect(await target.read('posts', 'intro')).toEqual({
					slug: 'intro',
					title: 'Preserved',
				})
				await target.write('users', 'u1', {
					id: 'u1',
					name: 'Repaired',
					age: 1,
					active: true,
				})
				expect(await target.keys('users')).toEqual(['u1'])
			} finally {
				native.close()
				await target.close()
				temp.cleanup()
			}
		})

		it('reports the first missing table in persisted declaration order before creating either', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			try {
				await target.open(SCHEMA)
				await target.stamp?.({ version: 1, schema: SCHEMA })
				await target.close()
				native.connect()
				native.execute('DROP TABLE "users"')
				native.execute('DROP TABLE "posts"')
				native.close()

				await expect(target.open(SCHEMA)).rejects.toMatchObject({
					code: 'DRIVER',
					message: 'Stored SQLite table is missing',
					context: { table: 'users', aspect: 'missing' },
				})
				native.connect()
				const recreated = native
					.prepare('SELECT "name" FROM "sqlite_schema" WHERE "type" = ? AND "name" IN (?, ?)')
					.all(['table', 'users', 'posts'])
				expect(recreated).toEqual([])
			} finally {
				native.close()
				await target.close()
				temp.cleanup()
			}
		})

		it('closes and clears its schema when persisted-schema setup fails', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			native.connect()
			native.execute(
				'CREATE TABLE "_metadata" ("id" INTEGER, "version" INTEGER, "schema" TEXT, PRIMARY KEY ("id"))',
			)
			native
				.prepare('INSERT INTO "_metadata" ("id", "version", "schema") VALUES (1, ?, ?)')
				.execute([
					1,
					JSON.stringify([
						{
							name: 'broken',
							primary: 'missing',
							columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
							indexes: [],
						},
					]),
				])
			native.close()

			const broken = createSQLiteDriver({ path: temp.path })
			const opened = await broken.open(SCHEMA).catch((caught: unknown) => caught)
			const after = await broken.keys('users').catch((caught: unknown) => caught)
			await broken.close()
			temp.cleanup()

			expect(isDatabaseError(opened) ? opened.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(after) ? after.code : 'not-database').toBe('CLOSED')
		})

		it('enables native foreign-key enforcement when references is true', async () => {
			const fixture = await createForeignKeyFixture(true)
			try {
				await expect(
					fixture.driver.write('children', 'child', { id: 'child', parent: 'missing' }),
				).rejects.toMatchObject({ code: 'CONFLICT' })
			} finally {
				await fixture.driver.close()
				fixture.cleanup()
			}
		})

		it('disables native foreign-key enforcement when references is false', async () => {
			const fixture = await createForeignKeyFixture(false)
			try {
				await fixture.driver.write('children', 'child', { id: 'child', parent: 'missing' })
				expect(await fixture.driver.read('children', 'child')).toEqual({
					id: 'child',
					parent: 'missing',
				})
			} finally {
				await fixture.driver.close()
				fixture.cleanup()
			}
		})

		it('preserves the upstream foreign-key default when references is omitted', async () => {
			const fixture = await createForeignKeyFixture(undefined)
			try {
				await expect(
					fixture.driver.write('children', 'child', { id: 'child', parent: 'missing' }),
				).rejects.toMatchObject({ code: 'CONFLICT' })
			} finally {
				await fixture.driver.close()
				fixture.cleanup()
			}
		})
	})

	describe('keyed CRUD', () => {
		it('maps a row read failure that no message can render to DRIVER with its exact cause', async () => {
			const reason: object = Object.create(null)
			const error = await driver.value
				.write('users', 'u1', {
					id: 'u1',
					get name(): string {
						throw reason
					},
					age: 36,
					active: true,
				})
				.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.cause : undefined).toBe(reason)
			expect(await driver.value.read('users', 'u1')).toBeUndefined()
		})

		it('binds the supplied storage key over a mismatched custom primary value', async () => {
			await driver.value.write('posts', 'written', { slug: 'caller', title: 'Write' })
			await driver.value.insert('posts', 'inserted', { slug: 'caller', title: 'Insert' })
			expect(await driver.value.read('posts', 'written')).toEqual({
				slug: 'written',
				title: 'Write',
			})
			expect(await driver.value.read('posts', 'inserted')).toEqual({
				slug: 'inserted',
				title: 'Insert',
			})
		})

		it('writes (upsert) and reads a row back', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: false })
			await driver.value.write('users', 'u1', {
				id: 'u1',
				name: 'Ada Lovelace',
				age: 37,
				active: true,
			})
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada Lovelace',
				age: 37,
				active: true,
			})
		})

		it('inserts one row atomically when the same key is submitted concurrently', async () => {
			const outcomes = await Promise.all([
				driver.value.insert('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true }).then(
					() => 'fulfilled',
					(error: unknown) => (isDatabaseError(error) ? error.code : 'unexpected'),
				),
				driver.value
					.insert('users', 'u1', { id: 'u1', name: 'Grace', age: 40, active: false })
					.then(
						() => 'fulfilled',
						(error: unknown) => (isDatabaseError(error) ? error.code : 'unexpected'),
					),
			])
			expect([...outcomes].sort()).toEqual(['CONFLICT', 'fulfilled'])
			expect(await driver.value.keys('users')).toEqual(['u1'])
			expect(['Ada', 'Grace']).toContain((await driver.value.read('users', 'u1'))?.name)
		})

		it('returns undefined reading a missing key', async () => {
			expect(await driver.value.read('users', 'nope')).toBeUndefined()
		})

		it('reports whether a delete removed a row through changes', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			expect(await driver.value.delete('users', 'u1')).toBe(true)
			expect(await driver.value.delete('users', 'u1')).toBe(false)
			expect(await driver.value.read('users', 'u1')).toBeUndefined()
		})

		it('checks abort immediately before synchronous write/delete commit points', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const controller = new AbortController()
			controller.abort('stop')
			await expect(
				driver.value.write(
					'users',
					'u2',
					{ id: 'u2', name: 'Bo', age: 22, active: false },
					{ signal: controller.signal },
				),
			).rejects.toMatchObject({ code: 'ABORTED' })
			await expect(
				driver.value.insert(
					'users',
					'u2',
					{ id: 'u2', name: 'Bo', age: 22, active: false },
					{ signal: controller.signal },
				),
			).rejects.toMatchObject({ code: 'ABORTED' })
			await expect(
				driver.value.delete('users', 'u1', { signal: controller.signal }),
			).rejects.toMatchObject({ code: 'ABORTED' })
			expect(await driver.value.keys('users')).toEqual(['u1'])
		})

		it('keeps an already-committed result when an abort arrives late', async () => {
			const controller = new AbortController()
			await driver.value.write(
				'users',
				'u1',
				{ id: 'u1', name: 'Ada', age: 36, active: true },
				{ signal: controller.signal },
			)
			controller.abort('too late')
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
		})

		it('lists keys in order and clears the table', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await driver.value.write('users', 'u2', { id: 'u2', name: 'Bo', age: 22, active: false })
			expect(await driver.value.keys('users')).toEqual(['u1', 'u2'])
			await driver.value.clear('users')
			expect(await driver.value.keys('users')).toEqual([])
		})

		it('keys a table by its non-id primary column', async () => {
			await driver.value.write('posts', 'intro', { slug: 'intro', title: 'Intro' })
			expect(await driver.value.keys('posts')).toEqual(['intro'])
			expect(await driver.value.read('posts', 'intro')).toEqual({ slug: 'intro', title: 'Intro' })
		})
	})

	describe('codec round-trips', () => {
		it('round-trips a boolean column through 1 / 0', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'On', age: 1, active: true })
			await driver.value.write('users', 'u2', { id: 'u2', name: 'Off', age: 2, active: false })
			expect((await driver.value.read('users', 'u1'))?.active).toBe(true)
			expect((await driver.value.read('users', 'u2'))?.active).toBe(false)
		})

		it('round-trips a nested object through a json column', async () => {
			const meta = { tags: ['a', 'b'], info: { score: 9, ok: true } }
			await driver.value.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
				meta,
			})
			expect((await driver.value.read('users', 'u1'))?.meta).toEqual(meta)
		})
	})

	describe('closed gate', () => {
		it('throws CLOSED before open', async () => {
			const closed = createSQLiteDriver({ path: ':memory:' })
			await expect(closed.read('users', 'u1')).rejects.toMatchObject({ code: 'CLOSED' })
		})

		it('throws CLOSED after close', async () => {
			await driver.value.close()
			await expect(driver.value.read('users', 'u1')).rejects.toMatchObject({ code: 'CLOSED' })
		})
	})

	describe('native aggregate', () => {
		beforeEach(async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await driver.value.write('users', 'u2', { id: 'u2', name: 'Alan', age: 41, active: false })
			await driver.value.write('users', 'u3', { id: 'u3', name: 'Edsger', age: 50, active: true })
			await driver.value.write('users', 'u4', { id: 'u4', name: 'Grace', age: 22, active: false })
		})

		it('counts all matched rows with COUNT(*) — including over no conditions', async () => {
			expect(await computeSQLiteAggregate(driver.value, 'count', 'age', {})).toBe(4)
			expect(await computeSQLiteAggregate(driver.value, 'count', 'age', ACTIVE)).toBe(2)
		})

		it('rejects invalid direct records and aggregate paging while accepting zero', async () => {
			const records = driver.value.records
			if (records === undefined) throw new Error('SQLiteDriver is missing its native records hook')
			await expect(records.call(driver.value, 'users', { limit: -1 })).rejects.toMatchObject({
				code: 'VALIDATION',
				context: { field: 'limit', value: -1 },
			})
			await expect(
				driver.value.aggregate?.('users', 'count', 'age', { offset: Number.POSITIVE_INFINITY }),
			).rejects.toMatchObject({
				code: 'VALIDATION',
				context: { field: 'offset', value: 'Infinity' },
			})
			expect(await records.call(driver.value, 'users', { limit: 0 })).toEqual([])
			expect(await driver.value.aggregate?.('users', 'count', 'age', { limit: 0 })).toBe(4)
		})

		it('sums, averages, and takes the min/max of a numeric column', async () => {
			expect(await computeSQLiteAggregate(driver.value, 'sum', 'age', {})).toBe(149)
			expect(await computeSQLiteAggregate(driver.value, 'average', 'age', ACTIVE)).toBe(43)
			expect(await computeSQLiteAggregate(driver.value, 'minimum', 'age', {})).toBe(22)
			expect(await computeSQLiteAggregate(driver.value, 'maximum', 'age', ACTIVE)).toBe(50)
		})

		it('returns count 0 and undefined numeric aggregates over zero matched rows', async () => {
			expect(await computeSQLiteAggregate(driver.value, 'count', 'age', NONE)).toBe(0)
			expect(await computeSQLiteAggregate(driver.value, 'sum', 'age', NONE)).toBeUndefined()
		})

		it('matches the core for optional-nullable null and numeric aggregate cells', async () => {
			const schema: readonly TableSchema[] = [
				{
					name: 'values',
					primary: 'id',
					columns: [
						{ name: 'id', storage: 'text', optional: false, nullable: false },
						{ name: 'value', storage: 'integer', optional: true, nullable: true },
					],
					indexes: [],
				},
			]
			const memory = createInMemoryDriver()
			const target = createSQLiteDriver({ path: ':memory:' })
			try {
				await memory.open(schema)
				await target.open(schema)
				for (const row of [
					{ id: 'null', value: null },
					{ id: 'ten', value: 10 },
				]) {
					await memory.write('values', row.id, row)
					await target.write('values', row.id, row)
				}
				const rows = await collect(memory.scan('values'))
				const operations: readonly AggregateOperation[] = ['sum', 'average', 'minimum', 'maximum']
				for (const operation of operations) {
					const expected = computeAggregate(rows, operation, 'value')
					const actual = await readPlannedAggregate(
						target,
						'values',
						{},
						{ operation, column: 'value' },
					)
					expect(
						target.plan?.('values', { aggregate: { operation, column: 'value' } })?.residual,
					).toEqual({ aggregate: { operation, column: 'value' } })
					expect(actual).toBe(expected)
					expect(actual).toBe(10)
				}
			} finally {
				await memory.close()
				await target.close()
			}
		})

		it('computes sum and average with the engine arithmetic, which differs from the core at the precision edge', async () => {
			const schema: readonly TableSchema[] = [
				{
					name: 'integers',
					primary: 'id',
					columns: [
						{ name: 'id', storage: 'text', optional: false, nullable: false },
						{ name: 'value', storage: 'integer', optional: false, nullable: false },
					],
					indexes: [],
				},
				{
					name: 'reals',
					primary: 'id',
					columns: [
						{ name: 'id', storage: 'text', optional: false, nullable: false },
						{ name: 'value', storage: 'real', optional: false, nullable: false },
					],
					indexes: [],
				},
			]
			const temp = tempDatabasePath()
			const memory = createInMemoryDriver()
			const target = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			try {
				await memory.open(schema)
				await target.open(schema)
				const cases = [
					{
						table: 'integers',
						rows: [
							{ id: 'a', value: Number.MAX_SAFE_INTEGER },
							{ id: 'c', value: -Number.MAX_SAFE_INTEGER },
							{ id: 'b', value: 2 },
						],
						expected: 1,
						raw: 2,
					},
					{
						table: 'reals',
						rows: [
							{ id: 'a', value: 2 ** 53 },
							{ id: 'c', value: -(2 ** 53) },
							{ id: 'b', value: 1 },
						],
						expected: 0,
						raw: 1,
					},
				]
				for (const entry of cases) {
					for (const row of entry.rows) {
						await memory.write(entry.table, row.id, row)
						await target.write(entry.table, row.id, row)
					}
					const rows = await collect(memory.scan(entry.table))
					const operations: readonly AggregateOperation[] = ['sum', 'average']
					for (const operation of operations) {
						const core = computeAggregate(rows, operation, 'value')
						const actual = await target.aggregate?.(entry.table, operation, 'value', {})
						expect(core).toBe(
							operation === 'average' ? entry.expected / entry.rows.length : entry.expected,
						)
						expect(actual).toBe(operation === 'average' ? entry.raw / entry.rows.length : entry.raw)
					}
				}
				native.connect()
				for (const entry of cases) {
					const raw = native
						.prepare(`SELECT SUM("value") AS "value" FROM "${entry.table}"`)
						.get()?.value
					expect(raw).toBe(entry.raw)
				}
			} finally {
				native.close()
				await memory.close()
				await target.close()
				temp.cleanup()
			}
		})

		it('keeps optional-only and nullable-only minimum/maximum exact', async () => {
			const schema: readonly TableSchema[] = [
				{
					name: 'values',
					primary: 'id',
					columns: [
						{ name: 'id', storage: 'text', optional: false, nullable: false },
						{ name: 'optional', storage: 'integer', optional: true, nullable: false },
						{ name: 'nullable', storage: 'integer', optional: false, nullable: true },
					],
					indexes: [],
				},
			]
			const target = createSQLiteDriver({ path: ':memory:' })
			try {
				await target.open(schema)
				await target.write('values', 'empty', { id: 'empty', nullable: null })
				await target.write('values', 'ten', { id: 'ten', optional: 10, nullable: 10 })
				const operations: readonly AggregateOperation[] = ['minimum', 'maximum']
				for (const operation of operations) {
					expect(await target.aggregate?.('values', operation, 'optional', {})).toBe(10)
					expect(await target.aggregate?.('values', operation, 'nullable', {})).toBe(10)
				}
			} finally {
				await target.close()
			}
		})
	})

	describe('a settled scope', () => {
		it('refuses CONFLICT ahead of a malformed page on every scoped read member', async () => {
			const captured = Promise.withResolvers<StorageInterface>()
			await driver.value.transaction?.(async (storage) => {
				captured.resolve(storage)
			})
			const storage = await captured.promise
			const page = { limit: -1 }
			await expect(requireValue(storage.records)('users', page)).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			await expect(
				requireValue(storage.aggregate)('users', 'count', 'id', page),
			).rejects.toMatchObject({ code: 'CONFLICT' })
			expect(captureError(() => requireValue(storage.stream)('users', page))).toMatchObject({
				code: 'CONFLICT',
			})
			expect(captureError(() => requireValue(storage.plan)('users', page))).toMatchObject({
				code: 'CONFLICT',
			})
		})

		it('validates the page first on the root path, which has no scope', async () => {
			const page = { limit: -1 }
			await expect(driver.value.records?.('users', page)).rejects.toMatchObject({
				code: 'VALIDATION',
			})
		})
	})

	describe('the duplicate mark', () => {
		it('marks a primary-key CONFLICT duplicate at the root and in a scope, and leaves NOT NULL and scope CONFLICT errors unmarked', async () => {
			const storage = driver.value
			await storage.insert('users', 'u1', buildDriverRow('u1'))
			const duplicate = await captureFailure(() =>
				storage.insert('users', 'u1', buildDriverRow('u1')),
			)
			const missing = await captureFailure(() =>
				storage.insert('users', 'u2', { id: 'u2', age: 1, active: true }),
			)
			const transact = requireValue(storage.transaction).bind(storage)
			const scope = await transact(async (scoped) => ({
				duplicate: await captureFailure(() => scoped.insert('users', 'u1', buildDriverRow('u1'))),
				root: await captureFailure(() => storage.insert('users', 'u3', buildDriverRow('u3'))),
				scoped,
			}))
			const settled = await captureFailure(() =>
				scope.scoped.insert('users', 'u4', buildDriverRow('u4')),
			)
			expect([duplicate, scope.duplicate]).toMatchObject([
				{ code: 'CONFLICT', context: { duplicate: true, cause: { context: { errcode: 1555 } } } },
				{ code: 'CONFLICT', context: { duplicate: true, cause: { context: { errcode: 1555 } } } },
			])
			expect([missing, scope.root, settled]).toMatchObject([
				{
					code: 'CONFLICT',
					context: { code: 'CONSTRAINT', cause: { context: { errcode: 1299 } } },
				},
				{ code: 'CONFLICT', message: 'A transaction is active on this driver' },
				{ code: 'CONFLICT', message: 'Transaction scope has settled' },
			])
			expect(
				[missing, scope.root, settled].map((error) =>
					isDatabaseError(error) ? Object.hasOwn(error.context ?? {}, 'duplicate') : 'not-database',
				),
			).toEqual([false, false, false])
			expect(await storage.keys('users')).toEqual(['u1'])
		})

		it('marks a unique-index CONFLICT duplicate', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			try {
				await target.open(SCHEMA)
				await target.insert('users', 'u1', buildDriverRow('ada'))
				native.connect()
				native.execute('CREATE UNIQUE INDEX "unique_name" ON "users" ("name")')
				const error = await captureFailure(() =>
					target.insert('users', 'u2', { ...buildDriverRow('ada'), id: 'u2' }),
				)
				expect(error).toMatchObject({
					code: 'CONFLICT',
					context: { duplicate: true, cause: { context: { errcode: 2067 } } },
				})
				expect(await target.keys('users')).toEqual(['u1'])
			} finally {
				native.close()
				await target.close()
				temp.cleanup()
			}
		})
	})

	describe('batches', () => {
		it('reads a key list with one statement, in its order, with undefined for each miss', async () => {
			await driver.value.write(
				'users',
				['u1', 'u2'],
				[
					{ id: 'u1', name: 'Ada', age: 36, active: true },
					{ id: 'u2', name: 'Grace', age: 45, active: false },
				],
			)
			expect(await driver.value.read('users', ['u2', 'missing', 'u1'])).toEqual([
				{ id: 'u2', name: 'Grace', age: 45, active: false },
				undefined,
				{ id: 'u1', name: 'Ada', age: 36, active: true },
			])
			expect(await driver.value.read('users', [])).toEqual([])
		})

		it('inserts no listed row when the final member conflicts', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await expect(
				driver.value.insert(
					'users',
					['u2', 'u3', 'u1'],
					[
						{ id: 'u2', name: 'Grace', age: 45, active: false },
						{ id: 'u3', name: 'Alan', age: 41, active: true },
						{ id: 'u1', name: 'Again', age: 1, active: false },
					],
				),
			).rejects.toMatchObject({ code: 'CONFLICT' })
			expect(await driver.value.keys('users')).toEqual(['u1'])
		})

		it('rolls a conflicting batch back to its savepoint and keeps the scope open', async () => {
			const conflict = await driver.value.transaction?.(async (storage) => {
				await storage.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
				return storage
					.insert(
						'users',
						['u2', 'u1'],
						[
							{ id: 'u2', name: 'Grace', age: 45, active: false },
							{ id: 'u1', name: 'Again', age: 1, active: false },
						],
					)
					.then(
						() => 'fulfilled',
						(error: unknown) => (isDatabaseError(error) ? error.code : 'unexpected'),
					)
			})
			expect(conflict).toBe('CONFLICT')
			expect(await driver.value.keys('users')).toEqual(['u1'])
		})

		it('deletes a key list with one statement, reporting each stored key once', async () => {
			await driver.value.write(
				'users',
				['u1', 'u2'],
				[
					{ id: 'u1', name: 'Ada', age: 36, active: true },
					{ id: 'u2', name: 'Grace', age: 45, active: false },
				],
			)
			expect(await driver.value.delete('users', ['u1', 'missing', 'u1'])).toEqual([
				true,
				false,
				false,
			])
			expect(await driver.value.keys('users')).toEqual(['u2'])
		})

		it('commits a batch once, read through the file change counter under a rollback journal', async () => {
			const temp = tempDatabasePath()
			const counted = createSQLiteDriver({ path: temp.path, pragmas: { journal_mode: 'DELETE' } })
			try {
				await counted.open(SCHEMA)
				await counted.write('users', 'u0', { id: 'u0', name: 'Seed', age: 1, active: true })
				const before = readChangeCounter(temp.path)
				await counted.write(
					'users',
					['u1', 'u2', 'u3', 'u4'],
					[
						{ id: 'u1', name: 'Ada', age: 36, active: true },
						{ id: 'u2', name: 'Grace', age: 45, active: false },
						{ id: 'u3', name: 'Alan', age: 41, active: true },
						{ id: 'u4', name: 'Dora', age: 2, active: false },
					],
				)
				const batch = readChangeCounter(temp.path) - before
				await counted.write('users', 'u5', { id: 'u5', name: 'Edsger', age: 3, active: true })
				await counted.write('users', 'u6', { id: 'u6', name: 'Barbara', age: 4, active: true })
				// The control: each lone write is its own commit, so the counter moves once per write.
				expect(readChangeCounter(temp.path) - before - batch).toBe(2)
				expect(batch).toBe(1)
			} finally {
				await counted.close()
				temp.cleanup()
			}
		})
	})

	describe('persistence across reopen (temp file)', () => {
		it('survives a close and reopen on the same file', async () => {
			const temp = tempDatabasePath()
			const onDisk = createSQLiteDriver({ path: temp.path })
			await onDisk.open(SCHEMA)
			await onDisk.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await onDisk.write('posts', 'intro', { slug: 'intro', title: 'Intro' })
			await onDisk.close()

			const reopened = createSQLiteDriver({ path: temp.path })
			await reopened.open(SCHEMA)
			expect(await reopened.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await reopened.read('posts', 'intro')).toEqual({ slug: 'intro', title: 'Intro' })
			await reopened.close()
			temp.cleanup()
		})

		it('preserves exact derived index names across a persistent reopen', async () => {
			const temp = tempDatabasePath()
			const first = createSQLiteDriver({ path: temp.path })
			await first.open(SCHEMA)
			await first.close()

			const reopened = createSQLiteDriver({ path: temp.path })
			await reopened.open(SCHEMA)
			await reopened.close()

			const database = createSQLiteDatabase({ path: temp.path })
			database.connect()
			const indexes = database
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name LIKE 'idx_%' ORDER BY name",
				)
				.all(['users'])
			database.close()
			temp.cleanup()

			expect(indexes.map((row) => row.name)).toEqual([
				'idx_5_users_3_age_4_name',
				'idx_5_users_4_name',
			])
		})

		it('reconciles persisted table removal atomically and leaves a same-version reopen unstamped', async () => {
			const temp = tempDatabasePath()
			const users = { id: stringShape(), name: stringShape() }
			const audit = { id: stringShape(), message: stringShape() }
			const v1 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'tables',
				tables: { users, audit },
				version: 1,
			})
			await v1.table('users').set({ id: 'u1', name: 'Ada' })
			await v1.table('audit').set({ id: 'a1', message: 'created' })
			await v1.close()

			const v2 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'tables',
				tables: { users },
				version: 2,
			})
			await v2.open()
			const preserved = await v2.table('users').get('u1')
			await v2.close()

			const native = createSQLiteDatabase({ path: temp.path })
			native.connect()
			const removed = native
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
				.get(['audit'])
			const stored = native
				.prepare('SELECT "version" FROM "_metadata" WHERE "id" = 1')
				.get()?.version
			native.execute(
				'CREATE TRIGGER "block_metadata_insert" BEFORE INSERT ON "_metadata" ' +
					"BEGIN SELECT RAISE(ABORT, 'metadata rewritten'); END",
			)
			native.close()

			const again = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'tables',
				tables: { users },
				version: 2,
			})
			await again.open()
			const reopened = await again.table('users').get('u1')
			await again.close()
			temp.cleanup()

			expect(preserved).toEqual({ id: 'u1', name: 'Ada' })
			expect(removed).toBeUndefined()
			expect(stored).toBe(2)
			expect(reopened).toEqual({ id: 'u1', name: 'Ada' })
		})

		it('reconciles a persisted table addition and stamps the expanded schema', async () => {
			const temp = tempDatabasePath()
			const users = { id: stringShape(), name: stringShape() }
			const posts = { id: stringShape(), title: stringShape() }
			const v1 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'addition',
				tables: { users },
				version: 1,
			})
			await v1.table('users').set({ id: 'u1', name: 'Ada' })
			await v1.close()

			const v2 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'addition',
				tables: { users, posts },
				version: 2,
			})
			await v2.open()
			await v2.table('posts').set({ id: 'p1', title: 'First' })
			const preserved = await v2.table('users').get('u1')
			const added = await v2.table('posts').get('p1')
			await v2.close()

			const native = createSQLiteDatabase({ path: temp.path })
			native.connect()
			const physical = native
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
				.get(['posts'])
			const stored = native
				.prepare('SELECT "version" FROM "_metadata" WHERE "id" = 1')
				.get()?.version
			native.close()
			temp.cleanup()

			expect(preserved).toEqual({ id: 'u1', name: 'Ada' })
			expect(added).toEqual({ id: 'p1', title: 'First' })
			expect(physical?.name).toBe('posts')
			expect(stored).toBe(2)
		})
	})

	describe('table.add over a physical table outside the stored schema (temp file)', () => {
		it('refuses a table.add whose required column is nullable in the physical table', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			const opened = createSQLiteDriver({ path: temp.path })
			try {
				native.connect()
				native.execute(
					'CREATE TABLE "logs" ("id" TEXT NOT NULL, "value" INTEGER, PRIMARY KEY ("id"))',
				)
				native.execute(`INSERT INTO "logs" ("id", "value") VALUES ('l1', NULL)`)
				native.close()
				await opened.open(SCHEMA)
				await opened.stamp?.({ version: 1, schema: SCHEMA })
				const step: MigrationStep = { operation: 'table.add', table: ADOPTED_SCHEMA }
				await expect(
					opened.migrate?.({
						plan: { from: 1, to: 2, steps: [step] },
						metadata: { version: 2, schema: [...SCHEMA, ADOPTED_SCHEMA] },
					}),
				).rejects.toMatchObject({
					code: 'DRIVER',
					message: 'SQLite column does not match its declaration',
					context: { table: 'logs', aspect: 'column', column: 'value' },
				})
				expect((await opened.metadata?.())?.version).toBe(1)
			} finally {
				native.close()
				await opened.close()
				temp.cleanup()
			}
		})

		it('creates the table and its indexes for a table.add over a missing table', async () => {
			const temp = tempDatabasePath()
			const opened = createSQLiteDriver({ path: temp.path })
			try {
				await opened.open(SCHEMA)
				const step: MigrationStep = { operation: 'table.add', table: ADOPTED_SCHEMA }
				await opened.migrate?.({ plan: { from: 0, to: 1, steps: [step] } })
				await opened.write('logs', 'l1', { id: 'l1', value: 5 })
				expect(await opened.read('logs', 'l1')).toEqual({ id: 'l1', value: 5 })
			} finally {
				await opened.close()
				temp.cleanup()
			}
		})

		it('adopts a physical table that matches the table.add declaration and adds its missing index', async () => {
			const temp = tempDatabasePath()
			const native = createSQLiteDatabase({ path: temp.path })
			const opened = createSQLiteDriver({ path: temp.path })
			try {
				native.connect()
				native.execute(schemaToTable(ADOPTED_SCHEMA))
				native.execute(`INSERT INTO "logs" ("id", "value") VALUES ('l1', 5)`)
				native.close()
				await opened.open(SCHEMA)
				const step: MigrationStep = { operation: 'table.add', table: ADOPTED_SCHEMA }
				await opened.migrate?.({ plan: { from: 0, to: 1, steps: [step] } })
				expect(await opened.read('logs', 'l1')).toEqual({ id: 'l1', value: 5 })
				native.connect()
				const indexes = native.prepare('SELECT "name" FROM pragma_index_list(?)').all(['logs'])
				expect(indexes.map((index) => index.name)).toContain('idx_4_logs_5_value')
			} finally {
				native.close()
				await opened.close()
				temp.cleanup()
			}
		})
	})

	describe('migrate', () => {
		// `age` participates in the SCHEMA's composite `['age', 'name']` index, and
		// SQLite's `ALTER TABLE … DROP COLUMN` refuses to drop an indexed column
		// (a real engine constraint, not a driver defect) — these steps drop
		// `active`, which carries no index, to exercise DROP COLUMN cleanly.
		it('applies a column.remove step that strips the real SQLite column from stored rows', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const step: MigrationStep = { operation: 'column.remove', table: 'users', column: 'active' }
			const migrate = driver.value.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its native migrate hook')
			await migrate.call(driver.value, { plan: { from: 0, to: 1, steps: [step] } })
			const row = await driver.value.read('users', 'u1')
			expect(row).toEqual({ id: 'u1', name: 'Ada', age: 36 })
			expect(row && 'active' in row).toBe(false)
		})

		it('applies a plan atomically inside one native transaction — a mid-plan failure throws MIGRATION and rolls back', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const goodStep: MigrationStep = {
				operation: 'column.remove',
				table: 'users',
				column: 'active',
			}
			const badStep: MigrationStep = { operation: 'table.remove', table: 'ghost' }
			const migrate = driver.value.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its native migrate hook')
			const prior = { version: 1, schema: SCHEMA }
			await driver.value.stamp?.(prior)
			const error = await migrate
				.call(driver.value, {
					plan: { from: 1, to: 2, steps: [goodStep, badStep] },
					metadata: { version: 2, schema: SCHEMA },
				})
				.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('MIGRATION')
			// The whole native transaction rolled back — the earlier goodStep never landed.
			const row = await driver.value.read('users', 'u1')
			expect(row).toEqual({ id: 'u1', name: 'Ada', age: 36, active: true })
			expect(await driver.value.metadata?.()).toEqual(prior)
			await driver.value.write('users', 'u2', { id: 'u2', name: 'Grace', age: 40, active: false })
			expect(await driver.value.keys('users')).toEqual(['u1', 'u2'])
		})

		it('throws MIGRATION for a step referencing an unknown table', async () => {
			const migrate = driver.value.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its native migrate hook')
			const error = await migrate
				.call(driver.value, {
					plan: {
						from: 0,
						to: 1,
						steps: [{ operation: 'table.remove', table: 'ghost' }],
					},
				})
				.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('MIGRATION')
		})

		it('accepts reorder-only migration metadata', async () => {
			const reordered = [...SCHEMA].reverse().map((table) => ({
				...table,
				columns: [...table.columns].reverse(),
				indexes: [...table.indexes].reverse(),
			}))
			await driver.value.migrate?.({
				plan: { from: 1, to: 2, steps: [] },
				metadata: { version: 2, schema: reordered },
			})
			expect(await driver.value.metadata?.()).toEqual({ version: 2, schema: reordered })
		})

		it('rejects an unsafe required column before rows, schema, and metadata change', async () => {
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await driver.value.stamp?.({ version: 1, schema: SCHEMA })
			await expect(
				driver.value.migrate?.({
					plan: {
						from: 1,
						to: 2,
						steps: [
							{
								operation: 'column.add',
								table: 'users',
								column: {
									name: 'required',
									storage: 'text',
									optional: false,
									nullable: false,
								},
							},
						],
					},
				}),
			).rejects.toMatchObject({
				code: 'MIGRATION',
				context: { table: 'users', column: 'required' },
			})
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await driver.value.metadata?.()).toEqual({ version: 1, schema: SCHEMA })

			const users = SCHEMA.find((table) => table.name === 'users')
			if (users === undefined) throw new Error('Expected users schema')
			const optionalColumn: ColumnSchema = {
				name: 'optional',
				storage: 'text',
				optional: true,
				nullable: false,
			}
			const safe: readonly TableSchema[] = SCHEMA.map((table) =>
				table.name === 'users'
					? {
							...users,
							columns: [...users.columns, optionalColumn],
						}
					: table,
			)
			await expect(
				driver.value.migrate?.({
					plan: planMigration(SCHEMA, safe, 1, 2),
					metadata: { version: 2, schema: safe },
				}),
			).resolves.toBeUndefined()
		})

		it('owns migration metadata before DDL and rejects hostile metadata before mutation', async () => {
			const migrate = driver.value.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its native migrate hook')
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const deployed = SCHEMA.map((table) =>
				table.name === 'users'
					? { ...table, columns: table.columns.filter((column) => column.name !== 'active') }
					: table,
			)
			const metadata = { version: 2, schema: [...deployed] }
			const pending = migrate.call(driver.value, {
				plan: {
					from: 1,
					to: 2,
					steps: [{ operation: 'column.remove', table: 'users', column: 'active' }],
				},
				metadata,
			})
			metadata.schema.length = 0
			await pending
			expect(await driver.value.metadata?.()).toEqual({ version: 2, schema: deployed })
			expect(await driver.value.read('users', 'u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })

			const reason = new Error('hostile migration metadata')
			const error = await migrate
				.call(driver.value, {
					plan: {
						from: 2,
						to: 3,
						steps: [{ operation: 'table.remove', table: 'posts' }],
					},
					get metadata(): DriverMetadata {
						throw reason
					},
				})
				.catch((caught: unknown) => caught)
			if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
			expect(error.code).toBe('VALIDATION')
			expect(error).not.toBe(reason)
			expect(await driver.value.keys('posts')).toEqual([])
		})
	})

	describe('metadata / stamp across reopen (temp file)', () => {
		it('owns stamp ingress and returns persisted, distinct, deeply frozen copy-outs', async () => {
			const temp = tempDatabasePath()
			const onDisk = createSQLiteDriver({ path: temp.path })
			const reopened = createSQLiteDriver({ path: temp.path })
			try {
				await onDisk.open(SCHEMA)
				expect(await onDisk.metadata?.()).toBeUndefined()
				const stamped = { version: 3, schema: [...SCHEMA] }
				const pending = onDisk.stamp?.(stamped)
				if (pending === undefined) throw new Error('SQLiteDriver is missing its stamp hook')
				stamped.schema.length = 0
				await pending
				const first = await onDisk.metadata?.()
				const second = await onDisk.metadata?.()
				if (first === undefined || second === undefined) {
					throw new Error('SQLiteDriver did not return persisted metadata')
				}
				expect(first).toEqual({ version: 3, schema: SCHEMA })
				expect(first).not.toBe(second)
				expect(first.schema).not.toBe(second.schema)
				expect(Object.isFrozen(first)).toBe(true)
				expect(Object.isFrozen(first.schema)).toBe(true)
				for (const table of first.schema) {
					expect(Object.isFrozen(table)).toBe(true)
					expect(Object.isFrozen(table.columns)).toBe(true)
					expect(Object.isFrozen(table.indexes)).toBe(true)
				}
				await onDisk.close()

				await reopened.open(SCHEMA)
				expect(await reopened.metadata?.()).toEqual({ version: 3, schema: SCHEMA })
			} finally {
				await onDisk.close()
				await reopened.close()
				temp.cleanup()
			}
		})

		it.each([
			{ label: 'invalid JSON text', version: 1, schema: '{' },
			{ label: 'valid non-array JSON', version: 1, schema: JSON.stringify({ malformed: true }) },
			{
				label: 'structurally invalid schema array',
				version: 1,
				schema: JSON.stringify([
					{
						name: 'users',
						primary: 'missing',
						columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
						indexes: [],
					},
				]),
			},
			{ label: 'invalid version storage', version: 'invalid', schema: JSON.stringify(SCHEMA) },
		])('rejects $label without publication or persisted mutation', async ({ version, schema }) => {
			const temp = tempDatabasePath()
			const onDisk = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			const reopened = createSQLiteDriver({ path: temp.path })
			try {
				await onDisk.open(SCHEMA)
				await onDisk.write('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
				})
				await onDisk.close()
				native.connect()
				native
					.prepare(
						'INSERT OR REPLACE INTO "_metadata" ("id", "version", "schema") VALUES (1, ?, ?)',
					)
					.execute([version, schema])
				const before = native
					.prepare('SELECT "version", "schema" FROM "_metadata" WHERE "id" = 1')
					.get()
				native.close()

				const opened = await reopened.open(SCHEMA).catch((caught: unknown) => caught)
				const after = await reopened.keys('users').catch((caught: unknown) => caught)
				if (!isDatabaseError(opened)) throw new Error('Expected a DatabaseError')
				expect(opened.code).toBe('DRIVER')
				expect(opened.context?.table).toBe('_metadata')
				expect(opened.context?.aspect).toBe('metadata')
				expect(opened.context).not.toHaveProperty('actual')
				expect(isDatabaseError(after) ? after.code : 'not-database').toBe('CLOSED')

				native.connect()
				const persisted = native
					.prepare('SELECT "version", "schema" FROM "_metadata" WHERE "id" = 1')
					.get()
				const row = native.prepare('SELECT "name" FROM "users" WHERE "id" = ?').get(['u1'])
				expect(persisted).toEqual(before)
				expect(row?.name).toBe('Ada')
			} finally {
				native.close()
				await onDisk.close()
				await reopened.close()
				temp.cleanup()
			}
		})

		it('keeps an absent metadata row distinct from malformed metadata', async () => {
			const fresh = createSQLiteDriver({ path: ':memory:' })
			await fresh.open(SCHEMA)
			expect(await fresh.metadata?.()).toBeUndefined()
			await fresh.close()
		})

		it('maps hostile stamp metadata to VALIDATION without leaking the caller error', async () => {
			const reason = new Error('hostile metadata getter')
			const stamp = driver.value.stamp
			if (stamp === undefined) throw new Error('SQLiteDriver is missing its stamp hook')
			const error = await stamp
				.call(driver.value, {
					get version(): number {
						throw reason
					},
					schema: SCHEMA,
				})
				.catch((caught: unknown) => caught)
			if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
			expect(error.code).toBe('VALIDATION')
			expect(error).not.toBe(reason)
			expect(error.context?.path).toBe('metadata')
		})

		it('checks the closed lifecycle before traversing hostile stamp or migrate metadata', async () => {
			const closed = createSQLiteDriver({ path: ':memory:' })
			const reason = new Error('hostile metadata getter')
			const metadata = createUnclonableMetadata(reason, SCHEMA)
			const stamp = closed.stamp
			if (stamp === undefined) throw new Error('SQLiteDriver is missing its stamp hook')
			const stamped = await stamp.call(closed, metadata).catch((caught: unknown) => caught)
			if (!isDatabaseError(stamped)) throw new Error('Expected a DatabaseError')
			expect(stamped.code).toBe('CLOSED')
			const migrate = closed.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its migrate hook')
			const migrated = await migrate
				.call(closed, {
					plan: { from: 0, to: 1, steps: [] },
					get metadata(): DriverMetadata {
						throw reason
					},
				})
				.catch((caught: unknown) => caught)
			if (!isDatabaseError(migrated)) throw new Error('Expected a DatabaseError')
			expect(migrated.code).toBe('CLOSED')
		})
	})

	describe('native transaction', () => {
		it('terminalizes root scan and stream continuations resumed inside a transaction', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			await driver.value.write('users', 'a', { id: 'a', name: 'Ada', age: 36, active: true })
			await driver.value.write('users', 'b', { id: 'b', name: 'Bo', age: 22, active: false })
			await driver.value.write('users', 'c', { id: 'c', name: 'Cy', age: 40, active: true })
			const streamSource = driver.value.stream?.('users', {})
			if (streamSource === undefined) throw new Error('Expected stream capability')
			const scan = driver.value.scan('users')[Symbol.asyncIterator]()
			const stream = streamSource[Symbol.asyncIterator]()
			expect((await scan.next()).done).toBe(false)
			expect((await stream.next()).done).toBe(false)

			await transact.call(driver.value, async (transaction) => {
				for (const iterator of [scan, stream]) {
					await expect(iterator.next()).rejects.toMatchObject({
						code: 'CONFLICT',
						message: 'A transaction is active on this driver',
					})
					await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
				}
				await transaction.write('users', 'd', {
					id: 'd',
					name: 'Di',
					age: 23,
					active: true,
				})
				expect((await transaction.read('users', 'd'))?.name).toBe('Di')
			})

			expect((await driver.value.read('users', 'd'))?.name).toBe('Di')
			await driver.value.write('users', 'e', { id: 'e', name: 'Eve', age: 55, active: true })
			expect((await driver.value.read('users', 'e'))?.name).toBe('Eve')
		})

		it('skips reporting rollback when a wrapper replaces the post-native rejection', async () => {
			const native = createSQLiteDriver({ path: ':memory:' })
			const replacement = new Error('post-rollback wrapper failure')
			const scope = new Error('scope failed')
			const database = createDatabase({
				driver: replaceTransactionFailure(native, replacement),
				tables: {
					users: {
						id: stringShape(),
						name: stringShape(),
						age: integerShape(),
						active: booleanShape(),
					},
				},
			})
			const events = createRecorders<DatabaseEventMap, 'rollback'>(database.emitter, ['rollback'])
			const error = await database
				.transaction(async (transaction) => {
					await transaction.table('users').set({ id: 'u1', name: 'Ada', age: 36, active: true })
					throw scope
				})
				.catch((caught: unknown) => caught)
			expect(error).toMatchObject({
				code: 'DRIVER',
				context: { transaction: scope, cause: replacement },
			})
			expect(events.rollback.count).toBe(0)
			expect(await database.table('users').get('u1')).toBeUndefined()
			await database.close()
		})

		it('persists writes made during the scope on commit and restores prior state on rollback', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await transact.call(driver.value, async (transaction) => {
				await transaction.write('users', 'u2', {
					id: 'u2',
					name: 'Grace',
					age: 40,
					active: true,
				})
				expect((await transaction.read('users', 'u2'))?.name).toBe('Grace')
			})
			expect(await driver.value.keys('users')).toEqual(['u1', 'u2'])
			const reason = new Error('rollback')
			await expect(
				transact.call(driver.value, async (transaction) => {
					await transaction.write('users', 'u3', {
						id: 'u3',
						name: 'Marie',
						age: 50,
						active: true,
					})
					throw reason
				}),
			).rejects.toBe(reason)
			expect(await driver.value.keys('users')).toEqual(['u1', 'u2'])
		})

		it('rejects parent operations and nesting while active, then invalidates the capability', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			const stamp = driver.value.stamp
			if (stamp === undefined) throw new Error('SQLiteDriver is missing its stamp hook')
			const migrate = driver.value.migrate
			if (migrate === undefined) throw new Error('SQLiteDriver is missing its migrate hook')
			const reason = new Error('hostile metadata getter')
			const hostile = createUnclonableMetadata(reason, SCHEMA)
			const captured = Promise.withResolvers<{
				readonly transaction: StorageInterface
				readonly iterator: AsyncIterator<unknown>
			}>()
			await transact.call(driver.value, async (transaction) => {
				await transaction.write('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
				})
				await expect(driver.value.keys('users')).rejects.toMatchObject({ code: 'CONFLICT' })
				await expect(stamp.call(driver.value, hostile)).rejects.toMatchObject({ code: 'CONFLICT' })
				await expect(
					migrate.call(driver.value, {
						plan: { from: 0, to: 1, steps: [] },
						get metadata(): DriverMetadata {
							throw reason
						},
					}),
				).rejects.toMatchObject({ code: 'CONFLICT' })
				await expect(
					transact.call(driver.value, async () => {
						throw new Error('nested scope ran')
					}),
				).rejects.toMatchObject({ code: 'CONFLICT' })
				const iterator = transaction.scan('users')[Symbol.asyncIterator]()
				expect((await iterator.next()).done).toBe(false)
				captured.resolve({ transaction, iterator })
			})
			const stale = await captured.promise
			await expect(stale.transaction.keys('users')).rejects.toMatchObject({ code: 'CONFLICT' })
			await expect(stale.iterator.next()).rejects.toMatchObject({ code: 'CONFLICT' })
			const scopedStamp = stale.transaction.stamp
			if (scopedStamp === undefined) throw new Error('SQLite capability is missing its stamp hook')
			await expect(scopedStamp(hostile)).rejects.toMatchObject({ code: 'CONFLICT' })
			const scopedMigrate = stale.transaction.migrate
			if (scopedMigrate === undefined)
				throw new Error('SQLite capability is missing its migrate hook')
			await expect(
				scopedMigrate({
					plan: { from: 0, to: 1, steps: [] },
					get metadata(): DriverMetadata {
						throw reason
					},
				}),
			).rejects.toMatchObject({ code: 'CONFLICT' })
		})

		it('owns scoped stamp ingress before the transaction continues', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			await transact.call(driver.value, async (transaction) => {
				const stamp = transaction.stamp
				if (stamp === undefined) throw new Error('SQLite capability is missing its stamp hook')
				const metadata = { version: 4, schema: [...SCHEMA] }
				const pending = stamp(metadata)
				metadata.schema.length = 0
				await pending
				const read = transaction.metadata
				if (read === undefined) throw new Error('SQLite capability is missing its metadata hook')
				const stored = await read()
				if (stored === undefined) throw new Error('SQLite capability did not persist metadata')
				expect(stored).toEqual({ version: 4, schema: SCHEMA })
				expect(Object.isFrozen(stored)).toBe(true)
				expect(Object.isFrozen(stored.schema)).toBe(true)
			})
			expect(await driver.value.metadata?.()).toEqual({ version: 4, schema: SCHEMA })
		})

		it('runs a real native transaction through Database.transaction (commit + rollback)', async () => {
			// A dedicated driver + database (not the shared fixture `driver`): letting
			// `Database` own `open()` derives the schema from `tables`, which would
			// otherwise clash with the fixture's own already-open SCHEMA.
			const users = {
				id: stringShape(),
				name: stringShape(),
				age: integerShape(),
				active: booleanShape(),
			}
			const database = createDatabase({
				driver: createSQLiteDriver({ path: ':memory:' }),
				name: 'app',
				tables: { users },
			})
			const table = database.table('users')
			await table.set({ id: 'u1', name: 'Ada', age: 36, active: true })

			await database.transaction(async (transaction) => {
				await transaction.table('users').set({
					id: 'u2',
					name: 'Grace',
					age: 40,
					active: true,
				})
			})
			expect([...(await table.keys())].sort()).toEqual(['u1', 'u2'])

			const thrown = new Error('boom')
			await expect(
				database.transaction(async (transaction) => {
					await transaction.table('users').set({
						id: 'u3',
						name: 'Marie',
						age: 50,
						active: true,
					})
					throw thrown
				}),
			).rejects.toBe(thrown)
			expect([...(await table.keys())].sort()).toEqual(['u1', 'u2'])
			await database.close()
		})
	})

	describe('migrate joined into an enclosing native transaction', () => {
		// The regression: `migrate` must NOT open its own native transaction when the
		// caller already has one open (Database's versioned reconcile / #apply path) —
		// node:sqlite rejects a nested `BEGIN`.
		it('runs scoped migrate directly inside the outer native transaction (no nested BEGIN)', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const step: MigrationStep = { operation: 'column.remove', table: 'users', column: 'active' }
			await transact.call(driver.value, async (transaction) => {
				const migrate = transaction.migrate
				if (migrate === undefined) {
					throw new Error('SQLite transaction capability is missing its migrate hook')
				}
				await migrate({ plan: { from: 0, to: 1, steps: [step] } })
			})

			const row = await driver.value.read('users', 'u1')
			expect(row).toEqual({ id: 'u1', name: 'Ada', age: 36 })
			expect(row && 'active' in row).toBe(false)
		})

		it('commits scoped schema and metadata together', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			await driver.value.stamp?.({ version: 1, schema: SCHEMA })
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const deployed = SCHEMA.map((table) =>
				table.name === 'users'
					? { ...table, columns: table.columns.filter((column) => column.name !== 'active') }
					: table,
			)
			await transact.call(driver.value, async (transaction) => {
				const migrate = transaction.migrate
				if (migrate === undefined) {
					throw new Error('SQLite transaction capability is missing its migrate hook')
				}
				const metadata = { version: 2, schema: [...deployed] }
				const pending = migrate({
					plan: {
						from: 1,
						to: 2,
						steps: [{ operation: 'column.remove', table: 'users', column: 'active' }],
					},
					metadata,
				})
				metadata.schema.length = 0
				await pending
			})
			expect(await driver.value.metadata?.()).toEqual({ version: 2, schema: deployed })
			expect(await driver.value.read('users', 'u1')).toEqual({ id: 'u1', name: 'Ada', age: 36 })
		})

		it('rolls scoped schema and metadata back when the outer scope rejects', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			const prior = { version: 1, schema: SCHEMA }
			await driver.value.stamp?.(prior)
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			const reason = new Error('reject scope')
			const declared = SCHEMA.map((table) =>
				table.name === 'users'
					? { ...table, columns: table.columns.filter((column) => column.name !== 'active') }
					: table,
			)
			await expect(
				transact.call(driver.value, async (transaction) => {
					const migrate = transaction.migrate
					if (migrate === undefined) {
						throw new Error('SQLite transaction capability is missing its migrate hook')
					}
					await migrate({
						plan: {
							from: 1,
							to: 2,
							steps: [{ operation: 'column.remove', table: 'users', column: 'active' }],
						},
						metadata: { version: 2, schema: declared },
					})
					throw reason
				}),
			).rejects.toBe(reason)
			expect(await driver.value.metadata?.()).toEqual(prior)
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
		})

		it('contains a caught scoped migration failure before the outer transaction commits', async () => {
			const transact = driver.value.transaction
			if (transact === undefined) throw new Error('SQLiteDriver is missing its transaction hook')
			const prior = { version: 1, schema: SCHEMA }
			await driver.value.stamp?.(prior)
			await driver.value.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await transact.call(driver.value, async (transaction) => {
				const migrate = transaction.migrate
				if (migrate === undefined) {
					throw new Error('SQLite transaction capability is missing its migrate hook')
				}
				const error = await migrate({
					plan: {
						from: 1,
						to: 2,
						steps: [
							{ operation: 'column.remove', table: 'users', column: 'active' },
							{ operation: 'table.remove', table: 'ghost' },
						],
					},
					metadata: { version: 2, schema: [] },
				}).catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('MIGRATION')
				await transaction.insert('users', 'u2', {
					id: 'u2',
					name: 'Grace',
					age: 40,
					active: false,
				})
			})
			expect(await driver.value.metadata?.()).toEqual(prior)
			expect(await driver.value.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await driver.value.keys('users')).toEqual(['u1', 'u2'])
		})

		it('preserves data across versioned reconcile on a real reopen with a dropped column', async () => {
			const temp = tempDatabasePath()
			const v1Users = {
				id: stringShape(),
				name: stringShape(),
				age: integerShape(),
				active: booleanShape(),
			}
			const v1 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'versioned',
				tables: { users: v1Users },
				version: 1,
			})
			const v1Table = v1.table('users')
			await v1Table.set({ id: 'u1', name: 'Ada', age: 36, active: true })
			await v1.close()

			const v2Users = { id: stringShape(), name: stringShape(), age: integerShape() }
			const v2 = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'versioned',
				tables: { users: v2Users },
				version: 2,
			})
			const v2Table = v2.table('users')
			await v2.open()
			const row = await v2Table.get('u1')
			expect(row).toEqual({ id: 'u1', name: 'Ada', age: 36 })
			expect(row && 'active' in row).toBe(false)
			await v2.close()

			// A second reopen at the same declared version is a no-op reconcile.
			const v2Again = createDatabase({
				driver: createSQLiteDriver({ path: temp.path }),
				name: 'versioned',
				tables: { users: v2Users },
				version: 2,
			})
			await v2Again.open()
			const rowAgain = await v2Again.table('users').get('u1')
			expect(rowAgain).toEqual({ id: 'u1', name: 'Ada', age: 36 })
			await v2Again.close()

			temp.cleanup()
		})
	})

	describe('stream laziness', () => {
		it('rejects invalid direct paging and accepts a zero limit', async () => {
			await driver.value.write('users', 'a', { id: 'a', name: 'Ada', age: 36, active: true })
			expect(() => driver.value.stream?.('users', { offset: -1 })).toThrow(
				'Query offset must be a nonnegative integer',
			)
			const empty = driver.value.stream?.('users', { limit: 0 })
			if (empty === undefined) throw new Error('Expected stream capability')
			expect(await collect(empty)).toEqual([])
		})

		it('yields only the consumed rows on early break from a stream and leaves the driver usable', async () => {
			for (const id of ['a', 'b', 'c', 'd', 'e']) {
				await driver.value.write('users', id, { id, name: id, age: 10, active: true })
			}
			const stream = requireValue(driver.value.stream).bind(driver.value)
			const collected = (await collectHead(stream('users', {}), 1)).map((row) => String(row.id))
			expect(collected).toEqual(['a'])
			// The driver is still fully usable after the early break — no leaked lock/state.
			await driver.value.write('users', 'z', { id: 'z', name: 'Z', age: 99, active: true })
			expect(await driver.value.read('users', 'z')).toEqual({
				id: 'z',
				name: 'Z',
				age: 99,
				active: true,
			})
		})

		it('maps a dropped-table prepare fault to DRIVER with its SQLite cause', async () => {
			const temp = tempDatabasePath()
			const onDisk = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			try {
				await onDisk.open(SCHEMA)
				native.connect()
				native.execute('DROP TABLE "users"')
				const stream = onDisk.stream?.('users', {})
				if (stream === undefined) throw new Error('Expected stream capability')
				const error = await collect(stream).catch((caught: unknown) => caught)
				if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
				expect(error.code).toBe('DRIVER')
				expect(isSQLiteError(error.context?.cause)).toBe(true)
			} finally {
				native.close()
				await onDisk.close()
				temp.cleanup()
			}
		})

		it('raises DRIVER for malformed stored JSON and remains closable', async () => {
			const temp = tempDatabasePath()
			const onDisk = createSQLiteDriver({ path: temp.path })
			const native = createSQLiteDatabase({ path: temp.path })
			try {
				await onDisk.open(SCHEMA)
				await onDisk.write('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
					meta: { valid: true },
				})
				native.connect()
				native.prepare('UPDATE "users" SET "meta" = ? WHERE "id" = ?').execute(['{bad', 'u1'])
				const stream = onDisk.stream?.('users', {})
				if (stream === undefined) throw new Error('Expected stream capability')
				await expect(collect(stream)).rejects.toMatchObject({
					code: 'DRIVER',
					context: { table: 'users', key: 'u1', column: 'meta' },
				})
			} finally {
				native.close()
				await onDisk.close()
				temp.cleanup()
			}
		})
	})

	describe('trusted-query parity vs the core engine', () => {
		// Seed the memory driver (the reference engine) and the SQLite driver with
		// identical rows, then compare native SQLite reads against the engine's
		// applyQuery / computeAggregate over an equivalent scan.

		const ROWS = META_ROWS

		const memory = createInMemoryDriver()
		const sqlite = new DatabaseFixture<SQLiteDriver>()

		beforeEach(async () => {
			await memory.open(META_SCHEMA)
			sqlite.hold(createSQLiteDriver({ path: ':memory:' }))
			await sqlite.value.open(META_SCHEMA)
			for (const row of ROWS) {
				await memory.write('users', row.id, row)
				await sqlite.value.write('users', row.id, row)
			}
		})

		afterEach(async () => {
			await sqlite.value.close()
			sqlite.clear()
		})

		it('matches the engine over a nested (json_extract) equals condition', async () => {
			const input: QueryInput = {
				conditions: [buildCondition(['meta', 'score'], 'above', [4])],
			}
			const expected = (await collectEngineRows(memory, input)).map((row) => row.id)
			const native =
				sqlite.value.records === undefined ? [] : await sqlite.value.records('users', input)
			expect(native.map((row) => row.id).sort()).toEqual([...expected].sort())
		})

		it('matches the engine over an order + page mix', async () => {
			const input: QueryInput = {
				order: [{ column: 'age', direction: 'descending' }],
				limit: 2,
				offset: 1,
			}
			const expected = (await collectEngineRows(memory, input)).map((row) => row.id)
			const native =
				sqlite.value.records === undefined ? [] : await sqlite.value.records('users', input)
			expect(native.map((row) => row.id)).toEqual(expected)
		})

		it('matches the engine aggregate (average) over a filtered set', async () => {
			const input: QueryInput = {
				conditions: [buildCondition('active', 'equals', [true])],
			}
			const expectedRows = await collectEngineRows(memory, input)
			const expected = computeAggregate(expectedRows, 'average', 'age')
			const native =
				sqlite.value.aggregate === undefined
					? undefined
					: await sqlite.value.aggregate('users', 'average', 'age', input)
			expect(native).toBe(expected)
		})
	})

	describe('null-column trusted-query parity (three-valued-logic fix)', () => {
		// The regression this covers: SQL's three-valued NULL logic diverges from
		// the core engine's total order (undefined < null < boolean < number <
		// string — `compareValues`), where a missing/NULL column MATCHES `below` /
		// `to` / a scalar `not` / `none`. A NULLABLE flat `rank` column (some rows
		// omit it entirely, so SQLite stores NULL) plus a nested `meta.note` path
		// (some rows a present JSON `null`, some absent entirely) exercise every
		// rewritten operator against the shared engine oracle (`applyQuery` /
		// `computeAggregate` over the memory driver's scan).

		// u1: rank present, meta.note present-null. u2: rank ABSENT (SQL NULL),
		// meta.note present-null. u3: rank present, meta.note ABSENT (key missing).
		// u4: rank ABSENT, meta ABSENT entirely (both column-null and path-absent).

		const memory = createInMemoryDriver()
		const sqlite = new DatabaseFixture<SQLiteDriver>()

		beforeEach(async () => {
			await memory.open(NULL_SCHEMA)
			sqlite.hold(createSQLiteDriver({ path: ':memory:' }))
			await sqlite.value.open(NULL_SCHEMA)
			for (const row of NULL_ROWS) {
				await memory.write('users', row.id, row)
				await sqlite.value.write('users', row.id, row)
			}
		})

		afterEach(async () => {
			await sqlite.value.close()
			sqlite.clear()
		})

		it('round-trips absence and explicit null independently for optional-nullable columns', async () => {
			await sqlite.value.write('users', 'absent', { id: 'absent' })
			await sqlite.value.write('users', 'null', { id: 'null', rank: null, meta: null })
			expect(await sqlite.value.read('users', 'absent')).toEqual({ id: 'absent' })
			expect(await sqlite.value.read('users', 'null')).toEqual({
				id: 'null',
				rank: null,
				meta: null,
			})
		})

		it('matches the engine for below on a nullable flat column (absent column ranks below every scalar)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'below', [15])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches the engine for to on a nullable flat column', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'to', [10])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches the engine for a scalar not on a nullable flat column (absent column also matches)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'not', [10])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches every row for a null-operand not on a flat column (the engine oracle)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'not', [null])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(['u1', 'u2', 'u3', 'u4'])
		})

		it('matches the engine for none on a nullable flat column (absent column also matches)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'none', [10, 20])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches only present-JSON-null and never an absent path for a nested equals(null)', async () => {
			const input: QueryInput = {
				conditions: [buildCondition(['meta', 'note'], 'equals', [null])],
			}
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(['u1', 'u2'])
		})

		it('matches an absent path or a present scalar while excluding present-null for a nested not(null)', async () => {
			const input: QueryInput = { conditions: [buildCondition(['meta', 'note'], 'not', [null])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches the engine for a nested below (absent path and present-null both rank below a scalar)', async () => {
			const input: QueryInput = { conditions: [buildCondition(['meta', 'tag'], 'below', ['b'])] }
			expect(await collectSQLiteIds(sqlite.value, input)).toEqual(
				await collectExpectedIds(memory, input),
			)
		})

		it('matches the engine count over a below-filtered nullable column', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'below', [15])] }
			const expected = (await collectEngineRows(memory, input)).length
			const native =
				sqlite.value.aggregate === undefined
					? undefined
					: await sqlite.value.aggregate('users', 'count', 'rank', input)
			expect(native).toBe(expected)
		})

		it('matches the engine aggregate sum over a below-filtered nullable rank column', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'below', [25])] }
			const expectedRows = await collectEngineRows(memory, input)
			const expected = computeAggregate(expectedRows, 'sum', 'rank')
			const native =
				sqlite.value.aggregate === undefined
					? undefined
					: await sqlite.value.aggregate('users', 'sum', 'rank', input)
			expect(native).toBe(expected)
		})
	})

	describe('optional-nullable absent/present parity', () => {
		it('agrees across direct records/aggregate/stream and public table/query paths', async () => {
			const exact = createSQLiteDriver({ path: ':memory:' })
			const database = createDatabase({
				driver: exact,
				tables: {
					entries: {
						id: stringShape(),
						note: optionalShape(nullableShape(stringShape())),
					},
				},
			})
			const entries = database.table('entries')
			try {
				await entries.set({ id: 'absent' })
				await entries.set({ id: 'null', note: null })
				await entries.set({ id: 'value', note: 'ready' })
				const absent = buildCondition('note', 'absent', [])
				const present = buildCondition('note', 'present', [])

				const cases: ReadonlyArray<{
					readonly condition: Condition
					readonly count: number
				}> = [
					{ condition: absent, count: 2 },
					{ condition: present, count: 1 },
				]
				for (const { condition, count } of cases) {
					const input: QueryInput = { conditions: [condition] }
					expect(await collectSQLiteRecords(exact, 'entries', input)).toHaveLength(count)
					expect(await exact.aggregate?.('entries', 'count', 'note', input)).toBe(count)
					const direct = exact.stream?.('entries', input)
					if (direct === undefined) throw new Error('Expected stream capability')
					expect(await collect(direct)).toHaveLength(count)
					expect(await entries.records(input)).toHaveLength(count)
					expect(await entries.count(input)).toBe(count)
					expect(await collect(entries.scan(input))).toHaveLength(count)
					const query = entries.query().condition(condition)
					expect(await query.collect()).toHaveLength(count)
					expect(await query.count()).toBe(count)
					expect(await collect(query.stream())).toHaveLength(count)
				}
			} finally {
				await database.close()
			}
		})
	})

	describe('exact ↔ refine gating (the audit fix)', () => {
		// A input whose compiled SQL is NOT provably identical to the engine
		// (like/glob, a null-operand equals/not, an empty any/none, starts case-
		// sensitivity) must go through a full-scan + core-engine refine, never the
		// old always-native path — these are the audit's concrete counter-examples.

		const refineDriver = new DatabaseFixture<SQLiteDriver>()

		beforeEach(async () => {
			refineDriver.hold(createSQLiteDriver({ path: ':memory:' }))
			await refineDriver.value.open(REFINE_SCHEMA)
			await refineDriver.value.write('users', 'u1', { id: 'u1', name: 'Ada', rank: 10 })
			await refineDriver.value.write('users', 'u2', { id: 'u2', name: 'ada', rank: 20 })
		})

		afterEach(async () => {
			await refineDriver.value.close()
			refineDriver.clear()
		})

		it("refines starts('ada') to case-SENSITIVE matching — 'Ada' never matches", async () => {
			const input: QueryInput = { conditions: [buildCondition('name', 'starts', ['ada'])] }
			const rows = await collectSQLiteRecords(refineDriver.value, 'users', input)
			expect(rows.map((row) => row.id)).toEqual(['u2'])
		})

		it("matches every row of a text column for starts('') and ends('')", async () => {
			const startsAll: QueryInput = { conditions: [buildCondition('name', 'starts', [''])] }
			const endsAll: QueryInput = { conditions: [buildCondition('name', 'ends', [''])] }
			expect(
				(await collectSQLiteRecords(refineDriver.value, 'users', startsAll))
					.map((row) => row.id)
					.sort(),
			).toEqual(['u1', 'u2'])
			expect(
				(await collectSQLiteRecords(refineDriver.value, 'users', endsAll))
					.map((row) => row.id)
					.sort(),
			).toEqual(['u1', 'u2'])
		})

		it('refines none([null, 20]) to the engine: a row with rank=10 MATCHES (a null operand is never exact)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'none', [null, 20])] }
			const rows = await collectSQLiteRecords(refineDriver.value, 'users', input)
			expect(rows.map((row) => row.id)).toEqual(['u1'])
		})

		it('refines empty lists: any([]) matches nothing and none([]) matches everything', async () => {
			const anyEmpty: QueryInput = { conditions: [buildCondition('rank', 'any', [])] }
			const noneEmpty: QueryInput = { conditions: [buildCondition('rank', 'none', [])] }
			expect(await collectSQLiteRecords(refineDriver.value, 'users', anyEmpty)).toEqual([])
			expect(
				(await collectSQLiteRecords(refineDriver.value, 'users', noneEmpty))
					.map((row) => row.id)
					.sort(),
			).toEqual(['u1', 'u2'])
		})

		it('refines above(null) to the engine (a null operand is never exact for range operators)', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'above', [null])] }
			const rows = await collectSQLiteRecords(refineDriver.value, 'users', input)
			// The engine's compareValues ranks every value above `null`'s rank-1 spot
			// except undefined — both rows have a scalar rank, so both match.
			expect(rows.map((row) => row.id).sort()).toEqual(['u1', 'u2'])
		})

		it('refines non-ASCII like and bracketed glob to the engine result (never the SQL-native one)', async () => {
			await refineDriver.value.write('users', 'u3', { id: 'u3', name: 'ÀDA', rank: 30 })
			const likeQueryInput: QueryInput = { conditions: [buildCondition('name', 'like', ['%da%'])] }
			const globQueryInput: QueryInput = {
				conditions: [buildCondition('name', 'glob', ['[Aa]da'])],
			}
			const likeRows = await collectSQLiteRecords(refineDriver.value, 'users', likeQueryInput)
			const globRows = await collectSQLiteRecords(refineDriver.value, 'users', globQueryInput)
			// The engine's matchesLikePattern/matchesGlobPattern are case-fold/literal per the shared
			// matchesWildcardPattern — assert against the actual engine result rather than a
			// SQL-native guess (the whole point of this test: refine, not native).
			const all = [
				{ id: 'u1', name: 'Ada' },
				{ id: 'u2', name: 'ada' },
				{ id: 'u3', name: 'ÀDA' },
			]
			const { matchesLikePattern, matchesGlobPattern } = await import('@src/core')
			expect(likeRows.map((row) => row.id).sort()).toEqual(
				all.filter((row) => matchesLikePattern(row.name, '%da%')).map((row) => row.id),
			)
			expect(globRows.map((row) => row.id).sort()).toEqual(
				all.filter((row) => matchesGlobPattern(row.name, '[Aa]da')).map((row) => row.id),
			)
		})

		it('equals with an object operand on a json column refines with equalsValue semantics', async () => {
			const jsonSchema: readonly TableSchema[] = [
				{
					name: 'users',
					primary: 'id',
					columns: [
						{ name: 'id', storage: 'text', optional: false, nullable: false },
						{ name: 'meta', storage: 'json', optional: false, nullable: true },
					],
					indexes: [],
				},
			]
			const jsonDriver = createSQLiteDriver({ path: ':memory:' })
			await jsonDriver.open(jsonSchema)
			await jsonDriver.write('users', 'u1', { id: 'u1', meta: { a: 1, b: [2, 3] } })
			await jsonDriver.write('users', 'u2', { id: 'u2', meta: { a: 1, b: [2, 4] } })
			const input: QueryInput = {
				conditions: [buildCondition('meta', 'equals', [{ a: 1, b: [2, 3] }])],
			}
			const rows = await collectSQLiteRecords(jsonDriver, 'users', input)
			expect(rows.map((row) => row.id)).toEqual(['u1'])
			await jsonDriver.close()
		})

		it('returns empty for between with reversed bounds on both the native and the refine path', async () => {
			const input: QueryInput = { conditions: [buildCondition('rank', 'between', [20, 10])] }
			expect(await collectSQLiteRecords(refineDriver.value, 'users', input)).toEqual([])
			// A null-operand condition forces refine for the whole input through the
			// same reversed-bounds semantics.
			const forcedRefine: QueryInput = {
				conditions: [
					buildCondition('rank', 'between', [20, 10]),
					buildCondition('rank', 'equals', [null]),
				],
			}
			expect(await collectSQLiteRecords(refineDriver.value, 'users', forcedRefine)).toEqual([])
		})

		it('refines aggregate identically to records when conditions are inexact', async () => {
			const input: QueryInput = { conditions: [buildCondition('name', 'like', ['%da%'])] }
			const rows = await collectSQLiteRecords(refineDriver.value, 'users', input)
			const sum =
				refineDriver.value.aggregate === undefined
					? undefined
					: await refineDriver.value.aggregate('users', 'sum', 'rank', input)
			expect(sum).toBe(computeAggregate(rows, 'sum', 'rank'))
		})

		it('plans residual for aggregate sum over a text column and answers through the core', async () => {
			const rows = await collectSQLiteRecords(refineDriver.value, 'users', {})
			const expected = computeAggregate(rows, 'sum', 'name')
			const aggregate = { operation: 'sum' as const, column: 'name' }
			expect(refineDriver.value.plan?.('users', { aggregate })).toEqual({
				native: {},
				residual: { aggregate },
			})
			const native = await readPlannedAggregate(refineDriver.value, 'users', {}, aggregate)
			expect(native).toBe(expected)
			expect(native).toBeUndefined() // parseNumber('Ada' / 'ada') is undefined — no numeric cells
		})

		it('ignores order on stream (per DriverInterface) and refines a non-exact condition lazily', async () => {
			const input: QueryInput = { conditions: [buildCondition('name', 'like', ['%da%'])] }
			const stream = requireValue(refineDriver.value.stream).bind(refineDriver.value)
			const collected = (await collect(stream('users', input))).map((row) => String(row.id))
			expect(collected.sort()).toEqual(['u1', 'u2'])
		})
	})

	describe('reserved _metadata table guard', () => {
		it('throws a VALIDATION DatabaseError when a declared table is named _metadata', async () => {
			const guarded = createSQLiteDriver({ path: ':memory:' })
			const badSchema: readonly TableSchema[] = [
				{
					name: '_metadata',
					primary: 'id',
					columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
					indexes: [],
				},
			]
			const error = await guarded.open(badSchema).catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
		})
	})

	describe('options (path, readonly, pragmas)', () => {
		it('accepts the path option', async () => {
			const configured = createSQLiteDriver({ path: ':memory:' })
			await configured.open(SCHEMA)
			await configured.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			expect(await configured.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await configured.close()
		})

		it('applies ordered pragmas on open without throwing', async () => {
			const temp = tempDatabasePath()
			const pragmaDriver = createSQLiteDriver({ path: temp.path, pragmas: { journal_mode: 'WAL' } })
			await expect(pragmaDriver.open(SCHEMA)).resolves.toBeUndefined()
			await pragmaDriver.close()
			temp.cleanup()
		})

		it('rejects a write on a readonly driver as a typed DRIVER DatabaseError', async () => {
			const temp = tempDatabasePath()
			const writable = createSQLiteDriver({ path: temp.path })
			await writable.open(SCHEMA)
			await writable.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true })
			await writable.close()

			const readonlyDriver = createSQLiteDriver({ path: temp.path, readonly: true })
			await readonlyDriver.open(SCHEMA)
			expect(await readonlyDriver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const error = await readonlyDriver
				.write('users', 'u2', { id: 'u2', name: 'Grace', age: 40, active: true })
				.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			await readonlyDriver.close()
			temp.cleanup()
		})
	})

	describe('native-first paging readings', () => {
		const temp = tempDatabasePath()
		const fixture = createPagingDatabase(temp.path)
		const lines = fixture.database.table('lines')
		const book = buildCondition('book', 'equals', ['b1'])
		const like = buildCondition('text', 'like', ['line 01%'])
		const parents = buildCondition('parent', 'any', ['p0', 'p3', 'p6'])

		beforeAll(async () => {
			await lines.set(pagingRows())
			// Each tripwire sits on the row immediately past one read's bound. line-0030 follows the
			// position and ascending text pages (20 to 29). line-0057 is the first parent index entry of
			// p7, the value after p6 that the any read lists last; its text holds the tripwire, so its
			// parent still matches a widened list, and the blob sorts first in a descending text order.
			// That shifts the descending text page to 1480 to 1471, which line-1470 follows.
			// line-1400 sits between the listed keys 1399 and 1401, and no paging reading matches
			// line-1999's book.
			plantTripwire(temp.path, 'lines', 'line-0030', 'parent')
			plantTripwire(temp.path, 'lines', 'line-1470', 'parent')
			plantTripwire(temp.path, 'lines', 'line-1400', 'parent')
			plantTripwire(temp.path, 'lines', 'line-0057', 'text')
			plantTripwire(temp.path, 'lines', 'line-1999', 'book')
		})

		afterAll(async () => {
			await fixture.database.close()
			temp.cleanup()
		})

		it('decodes no row outside the match, so an internal fallback over scan raises', async () => {
			const fallback = createFallbackPagingDatabase(temp.path)
			try {
				await expect(fallback.table('lines').records({ conditions: [like] })).rejects.toMatchObject(
					{
						code: 'DRIVER',
						context: { table: 'lines', key: 'line-0030', column: 'parent' },
					},
				)
			} finally {
				await fallback.close()
			}
			expect(await lines.records({ conditions: [like] })).toHaveLength(100)
		})

		it('streams no row outside the match, so a streaming fallback raises', async () => {
			const fallback = createFallbackPagingDatabase(temp.path)
			try {
				await expect(
					Array.fromAsync(fallback.table('lines').scan({ conditions: [like] })),
				).rejects.toMatchObject({ code: 'DRIVER', context: { key: 'line-0030', column: 'parent' } })
			} finally {
				await fallback.close()
			}
			expect(await Array.fromAsync(lines.scan({ conditions: [like] }))).toHaveLength(100)
		})

		it('computes sum, average, minimum, and maximum in the engine, so an aggregate fallback raises', async () => {
			const expected = { sum: 1124250, average: 749.5, minimum: 0, maximum: 1499 }
			const fallback = createFallbackPagingDatabase(temp.path)
			try {
				for (const operation of ['sum', 'average', 'minimum', 'maximum'] as const) {
					await expect(
						fallback.table('lines').aggregate(operation, 'position', { conditions: [book] }),
					).rejects.toMatchObject({
						code: 'DRIVER',
						context: { key: 'line-0030', column: 'parent' },
					})
					expect(await lines.aggregate(operation, 'position', { conditions: [book] })).toBe(
						expected[operation],
					)
				}
			} finally {
				await fallback.close()
			}
		})

		it('orders and pages in SQL, so a fallback that pages the filtered rows in the core raises', async () => {
			const input = {
				conditions: [book],
				order: [{ column: 'position', direction: 'ascending' as const }],
				limit: 10,
				offset: 20,
			}
			expect(fixture.recorder.driver.plan?.('lines', input)).toEqual({
				native: input,
				residual: {},
			})
			const partial = createFallbackPagingDatabase(temp.path, true)
			try {
				await expect(partial.table('lines').records(input)).rejects.toMatchObject({
					code: 'DRIVER',
					context: { key: 'line-0030', column: 'parent' },
				})
			} finally {
				await partial.close()
			}
			expect(await lines.records(input)).toHaveLength(10)
		})

		it('reads one page of an integer order from the driver with no scan', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				lines.records({
					conditions: [book],
					order: [{ column: 'position', direction: 'ascending' }],
					limit: 10,
					offset: 20,
				}),
			)
			expect(value.map((row) => row.position)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
			expect(tallyCalls(calls, 'records')).toMatchObject({ calls: 1, rows: 10 })
			expect(tallyCalls(calls, 'scan')).toMatchObject({ calls: 0, rows: 0 })
		})

		it('reads one page of a descending text order from the driver with no scan', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				lines.records({
					conditions: [book],
					order: [{ column: 'text', direction: 'descending' }],
					limit: 10,
					offset: 20,
				}),
			)
			expect(value.map((row) => row.position)).toEqual([
				1480, 1479, 1478, 1477, 1476, 1475, 1474, 1473, 1472, 1471,
			])
			expect(tallyCalls(calls, 'records')).toMatchObject({ calls: 1, rows: 10 })
			expect(tallyCalls(calls, 'scan')).toMatchObject({ calls: 0, rows: 0 })
		})

		it('counts in one aggregate call that returns no row', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				lines.count({ conditions: [book] }),
			)
			expect(value).toBe(1500)
			expect(tallyCalls(calls, 'aggregate')).toMatchObject({ calls: 1, rows: 0 })
			expect(tallyCalls(calls, 'records')).toMatchObject({ calls: 0, rows: 0 })
			expect(tallyCalls(calls, 'scan')).toMatchObject({ calls: 0, rows: 0 })
		})

		it('reads the rows a like matches from the driver with no scan', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				lines.records({ conditions: [like] }),
			)
			expect(value).toHaveLength(100)
			expect(fixture.recorder.driver.plan?.('lines', { conditions: [like] })?.residual).toEqual({})
			expect(tallyCalls(calls, 'records')).toMatchObject({ calls: 1, rows: 100 })
			expect(tallyCalls(calls, 'scan')).toMatchObject({ calls: 0, rows: 0 })
		})

		it('plans a one-clause any on an optional key column with an empty residual', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				lines.records({ conditions: [parents] }),
			)
			const expected = pagingRows().filter(
				(row) => row.parent === 'p0' || row.parent === 'p3' || row.parent === 'p6',
			)
			expect(value.map((row) => row.id)).toEqual(expected.map((row) => row.id))
			expect(fixture.recorder.driver.plan?.('lines', { conditions: [parents] })?.residual).toEqual(
				{},
			)
			expect(tallyCalls(calls, 'records')).toMatchObject({ calls: 1, rows: expected.length })
			expect(tallyCalls(calls, 'scan')).toMatchObject({ calls: 0, rows: 0 })
		})

		it('reads a key list without decoding an unlisted row, and raises on a listed tripwire', async () => {
			const keys = ['line-1398', 'line-1399', 'line-1401']
			const { value, calls } = await fixture.recorder.measure(() => lines.get(keys))
			expect(value.map((row) => row?.id)).toEqual(keys)
			expect(tallyCalls(calls, 'read')).toMatchObject({ calls: 1, rows: 3 })
			await expect(lines.get([...keys, 'line-1400'])).rejects.toMatchObject({
				code: 'DRIVER',
				context: { key: 'line-1400', column: 'parent' },
			})
		})

		it('repeats each reading inside a transaction', async () => {
			const { value, calls } = await fixture.recorder.measure(() =>
				fixture.database.transaction(async (transaction) => {
					const scoped = transaction.table('lines')
					const page = await scoped.records({
						conditions: [book],
						order: [{ column: 'text', direction: 'ascending' }],
						limit: 10,
						offset: 20,
					})
					const count = await scoped.count({ conditions: [book] })
					const matched = await scoped.records({ conditions: [like] })
					const related = await scoped.records({ conditions: [parents] })
					return { page: page.length, count, matched: matched.length, related: related.length }
				}),
			)
			expect(value).toEqual({ page: 10, count: 1500, matched: 100, related: 42 })
			const scoped = calls.filter((call) => call.scoped)
			expect(tallyCalls(scoped, 'records')).toMatchObject({ calls: 3, rows: 152 })
			expect(tallyCalls(scoped, 'aggregate')).toMatchObject({ calls: 1, rows: 0 })
			expect(tallyCalls(scoped, 'scan')).toMatchObject({ calls: 0, rows: 0 })
			expect(tallyCalls(scoped, 'stream')).toMatchObject({ calls: 0, rows: 0 })
		})
	})

	describe('explain QUERY PLAN of the native plan', () => {
		it.for([
			{ label: 'without', statistics: false, expectedStat: 0 },
			{ label: 'with', statistics: true, expectedStat: 1 },
		])(
			'searches an index for starts, an indexed any, and a pinned primary-key any $label sqlite_stat1',
			({ statistics, expectedStat }) => {
				const database = createExplainDatabase(statistics)
				try {
					const stat = database
						.prepare('SELECT count(*) AS "count" FROM "sqlite_schema" WHERE "name" = ?')
						.get(['sqlite_stat1'])
					expect(stat?.count).toBe(expectedStat)
					expect(
						explainRead(database, {
							conditions: [buildCondition('text', 'starts', ['line 01'])],
						}),
					).toContain('SEARCH lines USING INDEX idx_5_lines_4_text (text>? AND text<?)')
					expect(
						explainRead(database, {
							conditions: [buildCondition('parent', 'any', ['p0', 'p3'])],
						}),
					).toContain('SEARCH lines USING INDEX idx_5_lines_6_parent (parent=?)')
					for (const count of [2, 50, 2000]) {
						for (const ordered of [false, true]) {
							expect(explainRead(database, pinnedRead(count, ordered))).toMatch(
								/^SEARCH lines USING INDEX sqlite_autoindex_lines_1 \(id=\?\)/,
							)
						}
					}
				} finally {
					database.close()
				}
			},
		)

		it('searches a required column index from both ends for from / to, and keeps a null arm for an optional column', () => {
			const database = createExplainDatabase()
			try {
				expect(
					explainRead(database, {
						conditions: [
							buildCondition('position', 'from', [100]),
							buildCondition('position', 'to', [200]),
						],
					}),
				).toContain('SEARCH lines USING INDEX idx_5_lines_8_position (position>? AND position<?)')
				expect(
					explainRead(database, {
						conditions: [
							buildCondition('parent', 'from', ['p1']),
							buildCondition('parent', 'to', ['p3']),
						],
					}),
				).toContain('INDEX 2 | SEARCH lines USING INDEX idx_5_lines_6_parent (parent=?)')
			} finally {
				database.close()
			}
		})

		it('returns the rows the core engine returns for the pinned read', () => {
			const database = createExplainDatabase()
			try {
				const rows = database.prepare('SELECT * FROM "lines"').all()
				for (const ordered of [false, true]) {
					const input = pinnedRead(50, ordered)
					const compiled = compileQuerySQL(
						planSQLiteQuery(input, EXPLAIN_SCHEMA).native,
						EXPLAIN_SCHEMA,
					)
					const native = database
						.prepare('SELECT * FROM "lines" ' + compiled.sql)
						.all(compiled.parameters)
						.map((row) => row.id)
					const engine = applyQuery(rows, input).map((row) => row.id)
					expect(native).toEqual(engine)
					expect(native.length).toBeGreaterThan(0)
				}
			} finally {
				database.close()
			}
		})
	})

	describe('operator, storage, and flag matrix against the core engine', () => {
		const matrixCases = (['text', 'integer', 'real', 'boolean'] as const).flatMap((storage) =>
			[
				{ optional: false, nullable: false },
				{ optional: true, nullable: false },
				{ optional: false, nullable: true },
				{ optional: true, nullable: true },
			].map((flag) => ({ storage, ...flag })),
		)
		it.for(matrixCases)(
			'answers every read like the core on $storage (optional $optional, nullable $nullable)',
			async ({ storage, optional, nullable }) => {
				const { sqlite, memory } = await createMatrixTables(storage, optional, nullable)
				try {
					const schema = matrixSchema(storage, optional, nullable)
					const reads = matrixReads(storage)
					// The door refuses a nullish operand the column's flags do not admit, on both engines.
					for (const input of reads.filter((read) => !isMatrixAdmitted(read, optional, nullable))) {
						for (const database of [sqlite, memory]) {
							await expect(database.table('cells').records(input)).rejects.toMatchObject({
								code: 'VALIDATION',
								context: { table: 'cells', column: 'value' },
							})
						}
					}
					for (const input of reads.filter((read) => isMatrixAdmitted(read, optional, nullable))) {
						expect({ input, residual: planSQLiteQuery(input, schema).residual }).toEqual({
							input,
							residual: {},
						})
						const actual = await sqlite.table('cells').records(input)
						const expected = await memory.table('cells').records(input)
						expect({ input, rows: actual }).toEqual({ input, rows: expected })
					}
					const numeric = storage === 'integer' || storage === 'real'
					const operations = numeric ? (['sum', 'average', 'minimum', 'maximum'] as const) : []
					for (const operation of operations) {
						expect(await sqlite.table('cells').aggregate(operation, 'value')).toBe(
							await memory.table('cells').aggregate(operation, 'value'),
						)
					}
				} finally {
					await sqlite.close()
					await memory.close()
				}
			},
		)
	})

	describe('the pragma allowlist', () => {
		it('refuses every name outside the allowlist, each sidestep of a name check included', () => {
			for (const name of [
				'case_sensitive_like',
				'CASE_SENSITIVE_LIKE',
				'main.case_sensitive_like',
				'"case_sensitive_like"',
				' case_sensitive_like',
				'case_sensitive_like ',
				'JOURNAL_MODE',
			]) {
				expect(() => createSQLiteDriver({ path: ':memory:', pragmas: { [name]: 'ON' } })).toThrow(
					expect.objectContaining({ code: 'VALIDATION', context: { pragma: name } }),
				)
			}
		})

		it('refuses encoding, which changes text order against the core', () => {
			expect(() =>
				createSQLiteDriver({ path: ':memory:', pragmas: { encoding: 'UTF-16le' } }),
			).toThrow(expect.objectContaining({ code: 'VALIDATION', context: { pragma: 'encoding' } }))
		})

		it('refuses the column-name pragmas, which change the names a row decodes by', () => {
			expect(() =>
				createSQLiteDriver({
					path: ':memory:',
					pragmas: { full_column_names: 'ON', short_column_names: 'OFF' },
				}),
			).toThrow(
				expect.objectContaining({ code: 'VALIDATION', context: { pragma: 'full_column_names' } }),
			)
		})

		it('refuses a value that is not a finite number or a bare keyword', () => {
			for (const value of [
				'WAL; PRAGMA case_sensitive_like = ON',
				'WAL ',
				"'WAL'",
				'',
				Number.NaN,
			]) {
				expect(() =>
					createSQLiteDriver({ path: ':memory:', pragmas: { journal_mode: value } }),
				).toThrow(expect.objectContaining({ code: 'VALIDATION' }))
			}
		})

		it('refuses a number outside a 32-bit signed integer, which an integer pragma misreads', () => {
			for (const value of [2147483648, -2147483649, 1.5, 1e21]) {
				expect(() =>
					createSQLiteDriver({ path: ':memory:', pragmas: { cache_size: value } }),
				).toThrow(
					expect.objectContaining({
						code: 'VALIDATION',
						context: { pragma: 'cache_size', value: String(value) },
					}),
				)
			}
		})

		it('admits an allowlisted name with a keyword or a finite number', () => {
			expect(() =>
				createSQLiteDriver({
					path: ':memory:',
					pragmas: { journal_mode: 'WAL', synchronous: 1, cache_size: -2000, temp_store: 'MEMORY' },
				}),
			).not.toThrow()
		})
	})

	describe('empty lists', () => {
		it.for(EMPTY_STORAGE_CASES)(
			'answers an empty $member list and touches no row',
			async ({ run, expected }) => {
				const { recorder, db } = createRecordedUsers(createSQLiteDriver({ path: ':memory:' }))
				try {
					await db.open()
					const { value, calls } = await recorder.measure(() => run(recorder.driver))
					expect(value).toEqual(expected)
					expect(calls.filter((call) => call.keys > 0 || call.rows > 0)).toEqual([])
				} finally {
					await db.close()
				}
			},
		)

		it.for(EMPTY_STORAGE_CASES)(
			'answers an empty $member list through the journal and restores nothing',
			async ({ run, expected }) => {
				const { recorder, db } = createRecordedUsers(createSQLiteDriver({ path: ':memory:' }))
				try {
					await db.open()
					const journal = new StorageJournal(recorder.driver)
					const { value, calls } = await recorder.measure(async () => {
						const answer = await run(journal)
						await journal.restore()
						return answer
					})
					expect(value).toEqual(expected)
					expect(calls.filter((call) => call.keys > 0 || call.rows > 0)).toEqual([])
				} finally {
					await db.close()
				}
			},
		)

		it.for(EMPTY_TABLE_CASES)(
			'answers Table $member of an empty list and touches no row',
			async ({ run, expected }) => {
				const { recorder, db, users } = createRecordedUsers(
					createSQLiteDriver({ path: ':memory:' }),
				)
				try {
					await db.open()
					const { value, calls } = await recorder.measure(() => run(users))
					expect(value).toEqual(expected)
					expect(calls.filter((call) => call.keys > 0 || call.rows > 0)).toEqual([])
				} finally {
					await db.close()
				}
			},
		)
	})

	describe('begin IMMEDIATE across two drivers on one file', () => {
		it('refuses a scope at BEGIN with a retryable DRIVER and no wait, serves a read, and runs it after the holder settles', async () => {
			const temp = tempDatabasePath()
			const holder = createSQLiteDriver({ path: temp.path })
			const waiter = createSQLiteDriver({ path: temp.path })
			const release = Promise.withResolvers<void>()
			try {
				await holder.open(SCHEMA)
				await waiter.open(SCHEMA)
				await holder.write('users', 'u0', buildDriverRow('u0'))
				const held = holder.transaction?.(async (storage) => {
					await storage.write('users', 'u1', buildDriverRow('u1'))
					await release.promise
				})
				const entered = createRecorder()
				const refused = await waiter
					.transaction?.(async (storage) => {
						entered.handler()
						await storage.write('users', 'u2', buildDriverRow('u2'))
					})
					.catch((caught: unknown) => caught)
				expect(refused).toMatchObject({ code: 'DRIVER', context: { retryable: true } })
				expect(entered.count).toBe(0)
				expect(waiter.pragma('busy_timeout')).toBe(0)
				expect(await waiter.read('users', 'u0')).toEqual(buildDriverRow('u0'))
				expect(await waiter.read('users', 'u1')).toBeUndefined()
				release.resolve()
				await held
				await waiter.transaction?.(async (storage) =>
					storage.write('users', 'u2', buildDriverRow('u2')),
				)
				expect(await waiter.keys('users')).toEqual(['u0', 'u1', 'u2'])
			} finally {
				release.resolve()
				await waitForDelay()
				await holder.close()
				await waiter.close()
				temp.cleanup()
			}
		})

		it('refuses a batch while another driver holds a scope, writing no row', async () => {
			const temp = tempDatabasePath()
			const holder = createSQLiteDriver({ path: temp.path })
			const waiter = createSQLiteDriver({ path: temp.path })
			const release = Promise.withResolvers<void>()
			try {
				await holder.open(SCHEMA)
				await waiter.open(SCHEMA)
				const held = holder.transaction?.(async (storage) => {
					await storage.write('users', 'u1', buildDriverRow('u1'))
					await release.promise
				})
				await expect(
					waiter.write('users', ['u2', 'u3'], [buildDriverRow('u2'), buildDriverRow('u3')]),
				).rejects.toMatchObject({ code: 'DRIVER', context: { retryable: true } })
				release.resolve()
				await held
				expect(await waiter.keys('users')).toEqual(['u1'])
			} finally {
				release.resolve()
				await waitForDelay()
				await holder.close()
				await waiter.close()
				temp.cleanup()
			}
		})

		it('runs an open whose schema transaction reads before it writes after a worker-thread holder commits', async () => {
			const temp = tempDatabasePath()
			const first = createSQLiteDriver({ path: temp.path })
			const target = createSQLiteDriver({ path: temp.path, timeout: 5000 })
			try {
				await first.open(driverSchema({ indexes: [['name'], ['age']] }))
				await first.write('users', 'u0', buildDriverRow('u0'))
				await first.close()
				const { worker, committed } = await holdWriteLock(
					temp.path,
					'INSERT INTO "users" ("id", "name", "age", "active") VALUES (?, ?, ?, ?)',
					['w1', 'w1', 1, 1],
					50,
				)
				try {
					// The open reads its metadata and validates before it drops the age index.
					await target.open(driverSchema({ indexes: [['name']] }))
					await committed
					expect(await target.keys('users')).toEqual(['u0', 'w1'])
					const plain = createSQLiteDatabase({ path: temp.path })
					plain.connect()
					try {
						expect(
							plain
								.prepare(INDEX_LIST_SQL)
								.all(['users'])
								.map((row) => row.name),
						).toEqual(['idx_5_users_4_name', 'sqlite_autoindex_users_1'])
					} finally {
						plain.close()
					}
				} finally {
					await worker.terminate()
				}
			} finally {
				await target.close()
				temp.cleanup()
			}
		})

		it('waits out a holder on a worker thread under an explicit timeout, starting the scope after its commit', async () => {
			const temp = tempDatabasePath()
			const waiter = createSQLiteDriver({ path: temp.path, timeout: 5000 })
			try {
				await waiter.open(SCHEMA)
				await waiter.write('users', 'u0', buildDriverRow('u0'))
				const { worker, committed } = await holdWriteLock(
					temp.path,
					'INSERT INTO "users" ("id", "name", "age", "active") VALUES (?, ?, ?, ?)',
					['w1', 'w1', 1, 1],
					50,
				)
				try {
					const seen = await waiter.transaction?.(async (storage) => {
						const before = await storage.read('users', 'w1')
						await storage.write('users', 'u2', buildDriverRow('u2'))
						return before
					})
					expect(seen).toEqual(buildDriverRow('w1'))
					await committed
					expect(await waiter.keys('users')).toEqual(['u0', 'u2', 'w1'])
				} finally {
					await worker.terminate()
				}
			} finally {
				await waiter.close()
				temp.cleanup()
			}
		})
	})

	describe('the WAL default', () => {
		it('opens a writable file under WAL and issues nothing else', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			try {
				await target.open(SCHEMA)
				expect(target.pragma('journal_mode')).toBe('wal')
				expect(target.pragma('busy_timeout')).toBe(0)
				const plain = createSQLiteDatabase({ path: temp.path })
				plain.connect()
				try {
					expect(target.pragma('synchronous')).toBe(plain.pragma('synchronous'))
				} finally {
					plain.close()
				}
			} finally {
				await target.close()
				temp.cleanup()
			}
		})

		it('runs an application entry after the default, and an application journal_mode in its place', async () => {
			const temp = tempDatabasePath()
			const synced = createSQLiteDriver({ path: temp.path, pragmas: { synchronous: 'OFF' } })
			const journaled = createSQLiteDriver({ path: temp.path, pragmas: { journal_mode: 'DELETE' } })
			try {
				await synced.open(SCHEMA)
				expect([synced.pragma('journal_mode'), synced.pragma('synchronous')]).toEqual(['wal', 0])
				await synced.close()
				await journaled.open(SCHEMA)
				expect(journaled.pragma('journal_mode')).toBe('delete')
			} finally {
				await synced.close()
				await journaled.close()
				temp.cleanup()
			}
		})

		it('leaves the journal of a memory database and of a readonly open alone', async () => {
			const memory = createSQLiteDriver({ path: ':memory:' })
			const temp = tempDatabasePath()
			const writer = createSQLiteDriver({ path: temp.path, pragmas: { journal_mode: 'DELETE' } })
			const reader = createSQLiteDriver({ path: temp.path, readonly: true })
			try {
				await memory.open(SCHEMA)
				expect(memory.pragma('journal_mode')).toBe('memory')
				await writer.open(SCHEMA)
				await writer.close()
				await reader.open(SCHEMA)
				expect(reader.pragma('journal_mode')).toBe('delete')
			} finally {
				await memory.close()
				await reader.close()
				temp.cleanup()
			}
		})
	})

	describe('statistics at a writable open', () => {
		// 20000 rows over 40 names pass the default mask's analysis limit, which estimates the
		// name index at 401 rows per value where the unbounded mask reads the exact 500.
		it('analyzes a file grown from empty at its reopen without a row bound, and nothing at close', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path })
			try {
				await target.open(SCHEMA)
				await target.write('users', ...buildDriverRows(20000))
				await target.close()
				expect(readStatistics(temp.path, 'users')).toEqual({})
				await target.open(SCHEMA)
				expect(readStatistics(temp.path, 'users')).toEqual({
					idx_5_users_3_age_4_name: '20000 1 1',
					idx_5_users_4_name: '20000 500',
					sqlite_autoindex_users_1: '20000 1',
				})
			} finally {
				await target.close()
				temp.cleanup()
			}
		})

		it('refuses an open whose analysis finds a corrupt index, publishing no connection', async () => {
			const temp = tempDatabasePath()
			const seed = createSQLiteDriver({ path: temp.path })
			const target = createSQLiteDriver({ path: temp.path })
			try {
				await seed.open(SCHEMA)
				await seed.write('users', ...buildDriverRows(2000))
				await seed.close()
				expect(readStatistics(temp.path, 'users')).toEqual({})
				corruptIndexPage(temp.path, 'idx_5_users_4_name')
				await expect(target.open(SCHEMA)).rejects.toMatchObject({
					code: 'DRIVER',
					context: { cause: { code: 'UNKNOWN', context: { errcode: 11 } } },
				})
				await expect(target.read('users', 'u000001')).rejects.toMatchObject({ code: 'CLOSED' })
			} finally {
				await target.close()
				temp.cleanup()
			}
		})

		it('analyzes an index the open itself created', async () => {
			const temp = tempDatabasePath()
			const plain = createSQLiteDatabase({ path: temp.path })
			const target = createSQLiteDriver({ path: temp.path })
			try {
				plain.connect()
				plain.execute(USERS_SQL)
				plain.execute(POSTS_SQL)
				const insert = plain.prepare(
					'INSERT INTO "users" ("id", "name", "age", "active") VALUES (?, ?, ?, ?)',
				)
				for (const row of buildDriverRows(400)[1]) {
					insert.execute([String(row.id), String(row.name), Number(row.age), 1])
				}
				plain.close()
				await target.open(SCHEMA)
				expect(Object.keys(readStatistics(temp.path, 'users'))).toEqual([
					'idx_5_users_3_age_4_name',
					'idx_5_users_4_name',
					'sqlite_autoindex_users_1',
				])
			} finally {
				await target.close()
				temp.cleanup()
			}
		})
	})

	describe('pragma', () => {
		it('reads a setting the pragmas option wrote, and runs an action pragma', async () => {
			const temp = tempDatabasePath()
			const target = createSQLiteDriver({ path: temp.path, pragmas: { synchronous: 'FULL' } })
			try {
				await target.open(SCHEMA)
				expect(target.pragma('synchronous')).toBe(2)
				expect(target.pragma('optimize')).toBeUndefined()
			} finally {
				await target.close()
				temp.cleanup()
			}
		})

		it('refuses a malformed name with VALIDATION ahead of any SQL, open or closed', async () => {
			const target = createSQLiteDriver({ path: ':memory:' })
			const names = ['main.synchronous', 'synchronous; DROP TABLE users', ' synchronous', '1st', '']
			for (const name of names) {
				expect(captureError(() => target.pragma(name))).toMatchObject({
					code: 'VALIDATION',
					context: { pragma: JSON.stringify(name) },
				})
			}
			await target.open(SCHEMA)
			try {
				for (const name of names) {
					expect(captureError(() => target.pragma(name))).toMatchObject({ code: 'VALIDATION' })
				}
				expect(await target.keys('users')).toEqual([])
			} finally {
				await target.close()
			}
		})

		it('is a root member: a transaction refuses it, and its scope does not declare it', async () => {
			const scoped = await driver.value.transaction?.(async (storage) => {
				expect(captureError(() => driver.value.pragma('synchronous'))).toMatchObject({
					code: 'CONFLICT',
				})
				return 'pragma' in storage
			})
			expect(scoped).toBe(false)
		})
	})

	describe('the index reconcile at open', () => {
		it('drops a declared index the reopen no longer declares, keeping its rows, so a read on it scans', async () => {
			const temp = tempDatabasePath()
			const both = createSQLiteDriver({ path: temp.path })
			const one = createSQLiteDriver({ path: temp.path })
			const schema = driverSchema({ indexes: [['name'], ['age']] })
			try {
				await both.open(schema)
				await both.write('users', ['u1', 'u2'], [buildDriverRow('u1'), buildDriverRow('u2')])
				await both.close()
				await one.open(driverSchema({ indexes: [['name']] }))
				const plain = createSQLiteDatabase({ path: temp.path })
				plain.connect()
				try {
					expect(
						plain
							.prepare(INDEX_LIST_SQL)
							.all(['users'])
							.map((row) => row.name),
					).toEqual(['idx_5_users_4_name', 'sqlite_autoindex_users_1'])
					const plan = plain
						.prepare('EXPLAIN QUERY PLAN SELECT * FROM "users" WHERE "age" = ?')
						.all([1])
						.map((row) => String(row.detail))
					expect(plan).toEqual(['SCAN users'])
				} finally {
					plain.close()
				}
				expect(await one.read('users', ['u1', 'u2'])).toEqual([
					buildDriverRow('u1'),
					buildDriverRow('u2'),
				])
			} finally {
				await both.close()
				await one.close()
				temp.cleanup()
			}
		})

		it('drops a plain index another connection created, and a readonly open drops nothing', async () => {
			const temp = tempDatabasePath()
			const writer = createSQLiteDriver({ path: temp.path })
			const reader = createSQLiteDriver({ path: temp.path, readonly: true })
			try {
				await writer.open(SCHEMA)
				await writer.close()
				const plain = createSQLiteDatabase({ path: temp.path })
				plain.connect()
				try {
					plain.execute('CREATE INDEX "manual" ON "users" ("age")')
					await reader.open(SCHEMA)
					expect(
						plain
							.prepare(INDEX_LIST_SQL)
							.all(['users'])
							.map((row) => row.name),
					).toContain('manual')
					await reader.close()
					await writer.open(SCHEMA)
					expect(
						plain
							.prepare(INDEX_LIST_SQL)
							.all(['users'])
							.map((row) => row.name),
					).toEqual(['idx_5_users_3_age_4_name', 'idx_5_users_4_name', 'sqlite_autoindex_users_1'])
				} finally {
					plain.close()
				}
			} finally {
				await writer.close()
				await reader.close()
				temp.cleanup()
			}
		})
	})

	describe('an order on a column with both flags', () => {
		it.for(['text', 'integer'] as const)(
			'orders %s natively with the core rows, beside the primary key, a page, and a pinned key list',
			async (storage) => {
				const { sqlite, memory } = await createMatrixTables(storage, true, true)
				const schema = matrixSchema(storage, true, true)
				try {
					const listed = buildCondition('id', 'any', [
						'v1',
						'w2',
						'null',
						'absent',
						'v4',
						'missing',
					])
					for (const input of [
						{ order: [{ column: 'value', direction: 'descending' as const }] },
						{
							order: [
								{ column: 'value', direction: 'ascending' as const },
								{ column: 'id', direction: 'descending' as const },
							],
							limit: 4,
							offset: 1,
						},
						{
							conditions: [listed],
							order: [{ column: 'value', direction: 'descending' as const }],
							limit: 3,
							offset: 1,
						},
					]) {
						expect(planSQLiteQuery(input, schema)).toEqual({ native: input, residual: {} })
						const actual = await sqlite.table('cells').records(input)
						expect({ input, rows: actual }).toEqual({
							input,
							rows: await memory.table('cells').records(input),
						})
						expect(actual.length).toBeGreaterThan(0)
					}
				} finally {
					await sqlite.close()
					await memory.close()
				}
			},
		)
	})

	describe('nested-path prefilters against the core engine', () => {
		const prefilterCases = (['equals', 'not', 'any', 'none'] as const).flatMap((operator) =>
			NESTED_CLASSES.map((scalar) => ({ operator, scalar })),
		)
		it.for(prefilterCases)(
			'prefilters $operator over $scalar operands with a superset the core rechecks',
			async ({ operator, scalar }) => {
				const { driver: target, sqlite, memory } = await createNestedTables()
				try {
					for (const input of nestedReads(operator, scalar)) {
						const plan = planRead(target, 'docs', input)
						expect({ input, plan }).toEqual({
							input,
							plan: { native: input, residual: input },
						})
						const expected = await memory.table('docs').records(input)
						const prefiltered = (await target.records?.('docs', plan.native)) ?? []
						const missing = expected.filter(
							(row) => !prefiltered.some((kept) => kept.id === row.id),
						)
						expect({ input, missing }).toEqual({ input, missing: [] })
						expect({ input, rows: await sqlite.table('docs').records(input) }).toEqual({
							input,
							rows: expected,
						})
					}
				} finally {
					await sqlite.close()
					await memory.close()
				}
			},
		)
	})

	describe('nested keys a JSON path must quote', () => {
		it('reads a key holding a dot through records, stream, and aggregate like the core', async () => {
			const { driver: target, sqlite, memory } = await createNestedTables()
			try {
				const input = {
					conditions: [buildCondition(['meta', 'x.y'], 'above', [0])],
					order: [{ column: ['meta', 'x.y'], direction: 'descending' as const }],
				}
				const expected = await memory.table('docs').records(input)
				expect(expected.map((row) => row.id)).toEqual(['d26', 'd25'])
				expect(await target.records?.('docs', input)).toEqual(expected)
				expect(await collect(requireValue(target.stream).call(target, 'docs', input))).toEqual(
					expected,
				)
				expect(await target.aggregate?.('docs', 'sum', ['meta', 'x.y'], {})).toBe(
					await memory.table('docs').aggregate('sum', ['meta', 'x.y']),
				)
			} finally {
				await sqlite.close()
				await memory.close()
			}
		})

		it('reads a key holding U+0000 in the core, which no JSON path label can name', async () => {
			const { driver: target, sqlite, memory } = await createNestedTables()
			try {
				const input = { conditions: [buildCondition(['meta', 'a\u0000b'], 'equals', ['red'])] }
				expect(target.plan?.('docs', input)).toEqual({ native: {}, residual: input })
				const expected = await memory.table('docs').records(input)
				expect(expected.map((row) => row.id)).toEqual(['d27'])
				expect(await sqlite.table('docs').records(input)).toEqual(expected)
			} finally {
				await sqlite.close()
				await memory.close()
			}
		})
	})

	describe('an integer sum as TOTAL', () => {
		it('returns the engine float sum past 2^53, and undefined over an empty set', async () => {
			const target = createSQLiteDriver({ path: ':memory:' })
			const database = createDatabase({
				driver: target,
				tables: { totals: { id: stringShape(), amount: integerShape() } },
			})
			try {
				const totals = database.table('totals')
				const empty = { conditions: [buildCondition('id', 'equals', ['none'])] }
				expect(await totals.aggregate('sum', 'amount', empty)).toBeUndefined()
				await totals.set([
					{ id: 'a', amount: Number.MAX_SAFE_INTEGER },
					{ id: 'b', amount: Number.MAX_SAFE_INTEGER },
				])
				expect(
					target.plan?.('totals', { aggregate: { operation: 'sum', column: 'amount' } }),
				).toEqual({
					native: { aggregate: { operation: 'sum', column: 'amount' } },
					residual: {},
				})
				expect(await totals.aggregate('sum', 'amount')).toBe(18014398509481982)
				expect(await totals.aggregate('sum', 'amount', empty)).toBeUndefined()
			} finally {
				await database.close()
			}
		})
	})

	describe('sqlite locked', () => {
		it('raises DRIVER without retryable, carrying errcode 6, when a migrate drops an index a stream reads under', async () => {
			await driver.value.write('users', 'u1', buildDriverRow('u1'))
			const stream = requireValue(driver.value.stream).call(driver.value, 'users', {})
			const iterator = stream[Symbol.asyncIterator]()
			try {
				await iterator.next()
				const error = await driver.value
					.migrate?.({
						plan: {
							from: 1,
							to: 2,
							steps: [{ operation: 'index.remove', table: 'users', index: ['name'] }],
						},
					})
					.catch((caught: unknown) => caught)
				expect(error).toMatchObject({
					code: 'DRIVER',
					context: { cause: { context: { errcode: 6 } } },
				})
				expect(isDatabaseError(error) ? error.context?.retryable : 'not-database').toBeUndefined()
			} finally {
				await iterator.return?.()
			}
			expect(await driver.value.keys('users')).toEqual(['u1'])
		})
	})

	describe('the statement cache beside an open stream', () => {
		it('runs a same-text stream and records while a stream holds its own statement open', async () => {
			await driver.value.write(
				'users',
				['u1', 'u2', 'u3'],
				[buildDriverRow('u1'), buildDriverRow('u2'), buildDriverRow('u3')],
			)
			const stream = requireValue(driver.value.stream)
			const held = stream.call(driver.value, 'users', {})[Symbol.asyncIterator]()
			try {
				expect((await held.next()).value).toEqual(buildDriverRow('u1'))
				expect(
					(await collect(stream.call(driver.value, 'users', {}))).map((row) => row.id),
				).toEqual(['u1', 'u2', 'u3'])
				expect((await driver.value.records?.('users', {}))?.map((row) => row.id)).toEqual([
					'u1',
					'u2',
					'u3',
				])
				expect((await held.next()).value).toEqual(buildDriverRow('u2'))
				expect((await held.next()).value).toEqual(buildDriverRow('u3'))
				expect((await held.next()).done).toBe(true)
			} finally {
				await held.return?.()
			}
		})
	})

	describe('ill-formed text', () => {
		it('refuses a lone surrogate before the driver, and round-trips one in a json cell', async () => {
			const { recorder, table } = await createDoorTable(createSQLiteDriver({ path: ':memory:' }))
			try {
				expect(await readIllFormedText(table, recorder)).toMatchObject(ILL_FORMED_RESULT)
			} finally {
				await recorder.driver.close()
			}
		})
	})

	// Each public `Table` and cursor operation's driver calls on ten seeded users, read through the
	// exported `StorageRecorder` at the driver boundary. A case counts driver calls, not the SQL
	// statements beneath one: a list write runs one prepared statement per row in one transaction.
	// `plan` is answered in process. `K` is a three-key list with one absent key.
	describe('round trips per Table operation', () => {
		const recorded = new DatabaseFixture<ReturnType<typeof createRecordedUsers>>()
		const listed = ['u1', 'u2', 'missing']
		const later = { conditions: [buildCondition('id', 'above', ['u6'])] }
		const single = { id: 'n0', name: 'New 0', age: 0 }
		const added = [
			{ id: 'n1', name: 'New 1', age: 1 },
			{ id: 'n2', name: 'New 2', age: 2 },
			{ id: 'n3', name: 'New 3', age: 3 },
		]

		beforeEach(async () => {
			recorded.hold(createRecordedUsers(createSQLiteDriver({ path: ':memory:' })))
			await recorded.value.users.set(buildUserRows(10))
		})

		afterEach(async () => {
			await recorded.value.db.close()
			recorded.clear()
		})

		it('reads one key in one read', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.get('u1'))).toEqual({
				value: { id: 'u1', name: 'User 1', age: 1 },
				calls: [{ member: 'read', keys: 1, rows: 1, scoped: false }],
			})
		})

		it('reads K keys in one read', async () => {
			const { recorder, users } = recorded.value
			const { value, calls } = await recorder.measure(() => users.get(listed))
			expect({ value: value.map((row) => row?.id), calls }).toEqual({
				value: ['u1', 'u2', undefined],
				calls: [{ member: 'read', keys: 3, rows: 2, scoped: false }],
			})
		})

		it('resolves one key in one read', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.resolve('u1'))).calls).toEqual([
				{ member: 'read', keys: 1, rows: 1, scoped: false },
			])
		})

		it('resolves K keys in one read', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.resolve(['u1', 'u2', 'u3']))).calls).toEqual([
				{ member: 'read', keys: 3, rows: 3, scoped: false },
			])
		})

		it('checks one key in one read', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.has('u1'))).toEqual({
				value: true,
				calls: [{ member: 'read', keys: 1, rows: 1, scoped: false }],
			})
		})

		it('checks K keys in one read', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.has(listed))).toEqual({
				value: [true, true, false],
				calls: [{ member: 'read', keys: 3, rows: 2, scoped: false }],
			})
		})

		it('lists the keys in one keys call', async () => {
			const { recorder, users } = recorded.value
			const { value, calls } = await recorder.measure(() => users.keys())
			expect({ count: value.length, calls }).toEqual({
				count: 10,
				calls: [{ member: 'keys', keys: 0, rows: 0, scoped: false }],
			})
		})

		it('reads the matching rows in one records call', async () => {
			const { recorder, users } = recorded.value
			const { value, calls } = await recorder.measure(() => users.records(later))
			expect({ value: value.map((row) => row.id), calls }).toEqual({
				value: ['u7', 'u8', 'u9'],
				calls: [
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'records', keys: 0, rows: 3, scoped: false },
				],
			})
		})

		it('counts in one aggregate call', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.count(later))).toEqual({
				value: 3,
				calls: [
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'aggregate', keys: 0, rows: 0, scoped: false },
				],
			})
		})

		it('computes an aggregate in one aggregate call', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.aggregate('maximum', 'age', later))).toEqual({
				value: 9,
				calls: [
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'aggregate', keys: 0, rows: 0, scoped: false },
				],
			})
		})

		it('streams the matching rows in one stream call', async () => {
			const { recorder, users } = recorded.value
			const { value, calls } = await recorder.measure(() => collect(users.scan(later)))
			expect({ value: value.map((row) => row.id), calls }).toEqual({
				value: ['u7', 'u8', 'u9'],
				calls: [
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'stream', keys: 0, rows: 3, scoped: false },
				],
			})
		})

		it('sets one row in one write', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.set(single))).calls).toEqual([
				{ member: 'write', keys: 1, rows: 0, scoped: false },
			])
		})

		it('sets K rows in one write', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.set(added))).calls).toEqual([
				{ member: 'write', keys: 3, rows: 0, scoped: false },
			])
		})

		it('adds one row in one insert', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.add(single))).calls).toEqual([
				{ member: 'insert', keys: 1, rows: 0, scoped: false },
			])
		})

		it('adds K rows in one insert', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.add(added))).calls).toEqual([
				{ member: 'insert', keys: 3, rows: 0, scoped: false },
			])
		})

		it('updates one row in one read and one write', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.update('u1', { name: 'Renamed' }))).toEqual({
				value: true,
				calls: [
					{ member: 'read', keys: 1, rows: 1, scoped: false },
					{ member: 'write', keys: 1, rows: 0, scoped: false },
				],
			})
		})

		it('updates K keys in one read and one write of the present rows', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.update(listed, { name: 'Renamed' }))).toEqual({
				value: [true, true, false],
				calls: [
					{ member: 'read', keys: 3, rows: 2, scoped: false },
					{ member: 'write', keys: 2, rows: 0, scoped: false },
				],
			})
		})

		it('removes one row in one delete', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.remove('u1'))).toEqual({
				value: true,
				calls: [{ member: 'delete', keys: 1, rows: 0, scoped: false }],
			})
		})

		it('removes K keys in one delete', async () => {
			const { recorder, users } = recorded.value
			expect(await recorder.measure(() => users.remove(listed))).toEqual({
				value: false,
				calls: [{ member: 'delete', keys: 3, rows: 0, scoped: false }],
			})
		})

		it('clears the table in one clear call', async () => {
			const { recorder, users } = recorded.value
			expect((await recorder.measure(() => users.clear())).calls).toEqual([
				{ member: 'clear', keys: 0, rows: 0, scoped: false },
			])
		})

		it('collects and finds through a query in one records call each', async () => {
			const { recorder, users } = recorded.value
			const query = users.query().condition(buildCondition('id', 'above', ['u6']))
			const collected = await recorder.measure(() => query.collect())
			const found = await recorder.measure(() => query.find())
			expect([collected.calls, found.value?.id, found.calls]).toEqual([
				[
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'records', keys: 0, rows: 3, scoped: false },
				],
				'u7',
				[
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'records', keys: 0, rows: 1, scoped: false },
				],
			])
		})

		it('finds a predicate match with no order by streaming to the first accepted row', async () => {
			const { recorder, users } = recorded.value
			const found = await recorder.measure(() =>
				users
					.query()
					.filter((user) => user.age >= 4)
					.find(),
			)
			expect([found.value?.id, found.calls]).toEqual([
				'u4',
				[
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'stream', keys: 0, rows: 5, scoped: false },
				],
			])
		})

		it('finds a predicate match under a native order through a page of one', async () => {
			const { recorder, users } = recorded.value
			const found = await recorder.measure(() =>
				users
					.query()
					.filter((user) => user.age % 2 === 0)
					.order({ column: 'id', direction: 'descending' })
					.find(),
			)
			expect([found.value?.id, found.calls]).toEqual([
				'u8',
				[
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'stream', keys: 0, rows: 2, scoped: false },
				],
			])
		})

		it('counts, aggregates, and streams through a query in one call each', async () => {
			const { recorder, users } = recorded.value
			const query = users.query().condition(buildCondition('id', 'above', ['u6']))
			const counted = await recorder.measure(() => query.count())
			const summed = await recorder.measure(() => query.aggregate('sum', 'age'))
			const streamed = await recorder.measure(() => collect(query.stream()))
			expect([counted, summed, streamed.calls]).toEqual([
				{
					value: 3,
					calls: [
						{ member: 'plan', keys: 0, rows: 0, scoped: false },
						{ member: 'aggregate', keys: 0, rows: 0, scoped: false },
					],
				},
				{
					value: 24,
					calls: [
						{ member: 'plan', keys: 0, rows: 0, scoped: false },
						{ member: 'aggregate', keys: 0, rows: 0, scoped: false },
					],
				},
				[
					{ member: 'plan', keys: 0, rows: 0, scoped: false },
					{ member: 'stream', keys: 0, rows: 3, scoped: false },
				],
			])
		})

		it('opens a cursor in one keys call and one read of its first row', async () => {
			const { recorder, users } = recorded.value
			const { value, calls } = await recorder.measure(() => users.cursor())
			expect({ first: value.value?.id, calls }).toEqual({
				first: 'u0',
				calls: [
					{ member: 'keys', keys: 0, rows: 0, scoped: false },
					{ member: 'read', keys: 1, rows: 1, scoped: false },
				],
			})
		})

		it('steps a cursor in one read of the next row', async () => {
			const { recorder, users } = recorded.value
			const cursor = await users.cursor()
			const { calls } = await recorder.measure(() => cursor.next())
			expect({ current: cursor.value?.id, calls }).toEqual({
				current: 'u1',
				calls: [{ member: 'read', keys: 1, rows: 1, scoped: false }],
			})
		})

		it('updates through a cursor in one read, one write, and one read of the written row', async () => {
			const { recorder, users } = recorded.value
			const cursor = await users.cursor()
			const { calls } = await recorder.measure(() => cursor.update({ name: 'Renamed' }))
			expect({ current: cursor.value?.name, calls }).toEqual({
				current: 'Renamed',
				calls: [
					{ member: 'read', keys: 1, rows: 1, scoped: false },
					{ member: 'write', keys: 1, rows: 0, scoped: false },
					{ member: 'read', keys: 1, rows: 1, scoped: false },
				],
			})
		})

		it('shows the stored form after a cursor update, which the second read returns', async () => {
			const { users } = recorded.value
			const cursor = await users.cursor()
			await cursor.update({ age: -0 })
			const fetched = await users.get(cursor.value?.id ?? '')
			// SQLite stores −0 as 0, so the row the update wrote differs from the row a read returns.
			expect([Object.is(cursor.value?.age, 0), Object.is(fetched?.age, 0)]).toEqual([true, true])
		})

		it('removes through a cursor in one delete', async () => {
			const { recorder, users } = recorded.value
			const cursor = await users.cursor()
			const { calls } = await recorder.measure(() => cursor.remove())
			expect({ current: cursor.value, calls }).toEqual({
				current: undefined,
				calls: [{ member: 'delete', keys: 1, rows: 0, scoped: false }],
			})
		})
	})

	describe('batch', () => {
		it('commits multi-table writes atomically and rolls back all tables on CONFLICT', async () => {
			const db = createDatabase({
				driver: createSQLiteDriver({ path: ':memory:' }),
				tables: {
					users: { id: stringShape(), name: stringShape() },
					posts: { slug: stringShape(), title: stringShape() },
				},
				primary: { posts: 'slug' },
			})
			try {
				await db.batch([
					{ operation: 'set', table: 'users', rows: [{ id: 'u1', name: 'Ada' }] },
					{ operation: 'add', table: 'posts', rows: [{ slug: 'intro', title: 'Hello' }] },
				])
				expect(await db.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
				expect(await db.table('posts').get('intro')).toEqual({ slug: 'intro', title: 'Hello' })
				await expect(
					db.batch([
						{ operation: 'clear', table: 'posts' },
						{ operation: 'add', table: 'users', rows: [{ id: 'u1', name: 'Dup' }] },
					]),
				).rejects.toMatchObject({ code: 'CONFLICT' })
				expect(await db.table('posts').get('intro')).toEqual({ slug: 'intro', title: 'Hello' })
				expect(await db.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
			} finally {
				await db.close()
			}
		})
	})
})
