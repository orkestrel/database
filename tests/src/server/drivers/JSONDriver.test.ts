import type { DatabaseEventMap, TableSchema, StorageInterface } from '@src/core'
import {
	captureFailure,
	conformDriver,
	createDatabase,
	isDatabaseError,
	planMigration,
	StorageJournal,
} from '@src/core'
import { createJSONDriver, JSONDriver } from '@src/server'
import { isRecord, stringShape } from '@orkestrel/contract'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { collect, createRecorders } from '@orkestrel/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	createDoorTable,
	ILL_FORMED_RESULT,
	readIllFormedText,
	DatabaseFixture,
	DatabaseSwitch,
	DatabaseCounter,
	createHostileMetadata,
	createHostileMigration,
	createRecordedUsers,
	EMPTY_STORAGE_CASES,
	EMPTY_TABLE_CASES,
} from '../../../setup.js'
import type { JSONTestStorage } from '../../../setupServer.js'
import {
	JSON_SCHEMA as SCHEMA,
	replaceTransactionFailure,
	tempDatabasePath,
} from '../../../setupServer.js'

// The shared driver-conformance battery over this backend. `conformDriver` (`@src/core`) owns the
// schema, the required-primitive checks, and the presence-gated optional-hook coverage (migrate /
// stream / transaction); each backend suite registers its own case.
describe('driver conformance — JSONDriver', () => {
	it('conforms to DriverInterface', async () => {
		await expect(
			conformDriver(() => createJSONDriver(tempDatabasePath().path)),
		).resolves.toBeUndefined()
	})
})

// The JSON driver's DriverInterface primitives over a real temp file (no
// mocks — `.claude/rules/tests.md` § Test contract): open + keyed
// read/write/delete/keys/scan(KEY order)/clear, batches that apply every row or none in
// memory and in the file, persistence across a close / reopen, and fail-closed recovery on
// every existing invalid file. It is a decorator over InMemoryDriver, so key order is inherited;
// these assert the persistence layer the decorator adds.

// The shared driver-conformance schema (a text-primary `users` table + a non-`id`
// primary `posts` table, proving the key is recovered from each table's own primary
// column on load) — see `driverSchema` in setupServer
// (`.claude/rules/tests.md` § Shared test infrastructure). The JSON battery
// uses the default single `['name']` index on `users`.
const fixture = new DatabaseFixture<JSONTestStorage>()

describe('JSONDriver', () => {
	// A fresh temp path per test; the driver is opened on it. The path is reused across
	// reopen cases (a new driver on the same file) to prove persistence.
	beforeEach(async () => {
		const temp = tempDatabasePath()
		fixture.hold({ ...temp, driver: new JSONDriver(temp.path) })
		await fixture.value.driver.open(SCHEMA)
	})

	afterEach(async () => {
		await fixture.value.driver.close()
		fixture.value.cleanup()
		fixture.clear()
	})

	describe('keyed CRUD', () => {
		it('writes and reads a row back over a temp file', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
		})

		it('upserts an existing key', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: false,
			})
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada Lovelace',
				age: 37,
				active: true,
			})
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada Lovelace',
				age: 37,
				active: true,
			})
		})

		it('serializes simultaneous same-key inserts into one success and one conflict', async () => {
			const outcomes = await Promise.allSettled([
				fixture.value.driver.insert('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
				}),
				fixture.value.driver.insert('users', 'u1', {
					id: 'u1',
					name: 'Overwrite',
					age: 99,
					active: false,
				}),
			])
			expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
			expect(
				outcomes.filter(
					(outcome) =>
						outcome.status === 'rejected' &&
						isDatabaseError(outcome.reason) &&
						outcome.reason.code === 'CONFLICT',
				),
			).toHaveLength(1)
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.keys('users')).toEqual(['u1'])
			expect(await reopened.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await reopened.close()
		})

		it('returns undefined reading a missing key', async () => {
			expect(await fixture.value.driver.read('users', 'nope')).toBeUndefined()
		})

		it('reports whether a delete removed a row, and the row is gone', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await fixture.value.driver.delete('users', 'u1')).toBe(true)
			expect(await fixture.value.driver.delete('users', 'u1')).toBe(false)
			expect(await fixture.value.driver.read('users', 'u1')).toBeUndefined()
		})

		it('clears a table', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Bo',
				age: 22,
				active: false,
			})
			await fixture.value.driver.clear('users')
			expect(await fixture.value.driver.keys('users')).toEqual([])
		})

		it('keys a table by its non-id primary column', async () => {
			await fixture.value.driver.write('posts', 'intro', { slug: 'intro', title: 'Intro' })
			expect(await fixture.value.driver.keys('posts')).toEqual(['intro'])
			expect(await fixture.value.driver.read('posts', 'intro')).toEqual({
				slug: 'intro',
				title: 'Intro',
			})
		})

		it('round-trips a nested object through a json column', async () => {
			const meta = { tags: ['a', 'b'], info: { score: 9, ok: true } }
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
				meta,
			})
			expect((await fixture.value.driver.read('users', 'u1'))?.meta).toEqual(meta)
		})
	})

	describe('the duplicate mark', () => {
		it('marks a duplicate-key CONFLICT duplicate at the root and in a scope, and leaves scope CONFLICT errors unmarked', async () => {
			const driver = fixture.value.driver
			const row = { id: 'u1', name: 'Ada', age: 36, active: true }
			await driver.insert('users', 'u1', row)
			const duplicate = await captureFailure(() => driver.insert('users', 'u1', row))
			const scope = await driver.transaction(async (storage) => ({
				duplicate: await captureFailure(() => storage.insert('users', 'u1', row)),
				root: await captureFailure(() => driver.insert('users', 'u2', { ...row, id: 'u2' })),
				storage,
			}))
			const settled = await captureFailure(() =>
				scope.storage.insert('users', 'u3', { ...row, id: 'u3' }),
			)
			expect([duplicate, scope.duplicate]).toMatchObject([
				{ code: 'CONFLICT', context: { table: 'users', key: 'u1', duplicate: true } },
				{ code: 'CONFLICT', context: { table: 'users', key: 'u1', duplicate: true } },
			])
			expect([scope.root, settled]).toMatchObject([
				{ code: 'CONFLICT', message: 'A transaction is active on this driver' },
				{ code: 'CONFLICT', message: 'Transaction scope has settled' },
			])
			expect(
				[scope.root, settled].map((error) =>
					isDatabaseError(error) ? Object.hasOwn(error.context ?? {}, 'duplicate') : 'not-database',
				),
			).toEqual([false, false])
			expect(await driver.keys('users')).toEqual(['u1'])
		})
	})

	describe('one process per file', () => {
		it('resolves an add of one key on each of two instances over one file, and the file keeps the later row alone', async () => {
			const temp = tempDatabasePath()
			const tables = { users: { id: stringShape(), name: stringShape() } }
			const first = createDatabase({ driver: createJSONDriver(temp.path), tables })
			const second = createDatabase({ driver: createJSONDriver(temp.path), tables })
			try {
				await first.open()
				await second.open()
				await first.table('users').add({ id: 'u1', name: 'Ada' })
				await second.table('users').add({ id: 'u1', name: 'Grace' })
				const document: unknown = JSON.parse(await readFile(temp.path, 'utf-8'))
				expect(document).toEqual({ tables: { users: [{ id: 'u1', name: 'Grace' }] } })
				expect(await first.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
				expect(
					await captureFailure(() => first.table('users').add({ id: 'u1', name: 'Alan' })),
				).toMatchObject({
					code: 'CONFLICT',
					context: { table: 'users', key: 'u1', duplicate: true },
				})
			} finally {
				await first.close()
				await second.close()
				temp.cleanup()
			}
		})
	})

	describe('database integration', () => {
		it('shares imported schema, raises on a nonconforming row, and preserves primary identity across reopen', async () => {
			const database = createDatabase({
				driver: fixture.value.driver,
				tables: { users: { id: stringShape(), name: stringShape({ min: 1 }) } },
				version: 1,
			})
			const logs = database.import({
				logs: { id: stringShape(), message: stringShape() },
			})
			const users = database.table('users')
			await database.open()
			await fixture.value.driver.write('users', 'a', { id: 'a', name: '' })
			await fixture.value.driver.write('users', 'b', { id: 'b', name: 'Valid' })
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
			expect(await users.get('b')).toEqual({ id: 'b', name: 'Valid' })
			await database.close()

			const reopenedDriver = createJSONDriver(fixture.value.path)
			const reopened = createDatabase({
				driver: reopenedDriver,
				tables: { users: { id: stringShape(), name: stringShape({ min: 1 }) } },
				version: 1,
			})
			const reopenedLogs = reopened.import({
				logs: { id: stringShape(), message: stringShape() },
			})
			await reopened.open()
			expect(await reopened.table('users').get('b')).toEqual({ id: 'b', name: 'Valid' })
			expect(await reopenedLogs.table('logs').get('l1')).toEqual({
				id: 'l1',
				message: 'started',
			})
			await reopened.close()
		})
	})

	describe('key order (inherited from InMemoryDriver)', () => {
		it('lists keys in key order though inserted out of order', async () => {
			await fixture.value.driver.write('users', 'u3', {
				id: 'u3',
				name: 'Edsger',
				age: 50,
				active: true,
			})
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Bo',
				age: 22,
				active: false,
			})
			expect(await fixture.value.driver.keys('users')).toEqual(['u1', 'u2', 'u3'])
		})

		it('scans rows in key order though inserted out of order', async () => {
			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Bo',
				age: 22,
				active: false,
			})
			await fixture.value.driver.write('users', 'u3', {
				id: 'u3',
				name: 'Edsger',
				age: 50,
				active: true,
			})
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const scanned = []
			for await (const row of fixture.value.driver.scan('users')) scanned.push(row.id)
			expect(scanned).toEqual(['u1', 'u2', 'u3'])
		})
	})

	describe('persistence across reopen', () => {
		it('survives a close and reopen on the same file', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Bo',
				age: 22,
				active: false,
			})
			await fixture.value.driver.write('posts', 'intro', { slug: 'intro', title: 'Intro' })
			await fixture.value.driver.close()

			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const scanned = []
			for await (const row of reopened.scan('users')) scanned.push(row.id)
			expect(scanned).toEqual(['u1', 'u2'])
			expect(await reopened.read('posts', 'intro')).toEqual({ slug: 'intro', title: 'Intro' })
			await reopened.close()
		})

		it('opens empty on a fresh (missing) path', async () => {
			const fresh = tempDatabasePath()
			const empty = createJSONDriver(fresh.path)
			await empty.open(SCHEMA)
			expect(await empty.keys('users')).toEqual([])
			const scanned = []
			for await (const row of empty.scan('users')) scanned.push(row)
			expect(scanned).toEqual([])
			await empty.close()
			fresh.cleanup()
		})
	})

	describe('batches', () => {
		it('writes every listed row in one flush that a reopened driver reads', async () => {
			await fixture.value.driver.write(
				'users',
				['u1', 'u2'],
				[
					{ id: 'u1', name: 'Ada', age: 36, active: true },
					{ id: 'u2', name: 'Grace', age: 45, active: false },
				],
			)
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.read('users', ['u2', 'missing', 'u1'])).toEqual([
				{ id: 'u2', name: 'Grace', age: 45, active: false },
				undefined,
				{ id: 'u1', name: 'Ada', age: 36, active: true },
			])
			await reopened.close()
		})

		it('inserts no listed row, in memory or in the file, when the final member conflicts', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await expect(
				fixture.value.driver.insert(
					'users',
					['u2', 'u1'],
					[
						{ id: 'u2', name: 'Grace', age: 45, active: false },
						{ id: 'u1', name: 'Again', age: 1, active: false },
					],
				),
			).rejects.toMatchObject({ code: 'CONFLICT' })
			expect(await fixture.value.driver.keys('users')).toEqual(['u1'])
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.keys('users')).toEqual(['u1'])
			await reopened.close()
		})

		it('leaves the file in place for an empty write, insert, or delete list', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const before = await stat(fixture.value.path)
			await fixture.value.driver.write('users', [], [])
			await fixture.value.driver.insert('users', [], [])
			expect(await fixture.value.driver.delete('users', [])).toEqual([])
			const after = await stat(fixture.value.path)
			// Each flush renames a fresh temp file onto the path, so a flush replaces the inode.
			expect(after.ino).toBe(before.ino)
			expect(after.mtimeMs).toBe(before.mtimeMs)
		})

		it('deletes a key list from memory and the file, reporting each stored key once', async () => {
			await fixture.value.driver.write(
				'users',
				['u1', 'u2'],
				[
					{ id: 'u1', name: 'Ada', age: 36, active: true },
					{ id: 'u2', name: 'Grace', age: 45, active: false },
				],
			)
			expect(await fixture.value.driver.delete('users', ['u1', 'missing', 'u1'])).toEqual([
				true,
				false,
				false,
			])
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.keys('users')).toEqual(['u2'])
			await reopened.close()
		})
	})

	describe('durable recovery boundary', () => {
		it('treats only a proven missing path as a fresh store', async () => {
			const missing = tempDatabasePath()
			const recovered = createJSONDriver(missing.path)
			await recovered.open(SCHEMA)
			expect(await recovered.keys('users')).toEqual([])
			expect(await recovered.keys('posts')).toEqual([])
			await recovered.close()
			missing.cleanup()
		})

		it('wraps a non-ENOENT read failure without treating it as absence', async () => {
			const unreadable = tempDatabasePath()
			await mkdir(unreadable.path, { recursive: true })
			const recovered = createJSONDriver(unreadable.path)
			const error = await recovered.open(SCHEMA).catch((caught: unknown) => caught)
			expect(error).toMatchObject({
				code: 'DRIVER',
				message: 'Failed to read the JSON database file',
				context: { path: unreadable.path },
			})
			expect(isDatabaseError(error) ? error.context?.cause : undefined).toBeInstanceOf(Error)
			await expect(recovered.keys('users')).rejects.toMatchObject({ code: 'NOT_FOUND' })
			await recovered.close()
			unreadable.cleanup()
		})

		it.each(['', '   ', 'not json', '{"tables":'])(
			'rejects invalid JSON syntax without exposing the native parser for %j',
			async (contents) => {
				const corrupt = tempDatabasePath()
				await mkdir(dirname(corrupt.path), { recursive: true })
				await writeFile(corrupt.path, contents, 'utf-8')
				const before = await readFile(corrupt.path, 'utf-8')
				const entries = await readdir(dirname(corrupt.path))
				const recovered = createJSONDriver(corrupt.path)
				const error = await recovered.open(SCHEMA).catch((caught: unknown) => caught)
				expect(error).toMatchObject({
					code: 'DRIVER',
					message: 'Stored JSON database is invalid JSON',
					context: { path: corrupt.path, aspect: 'syntax' },
				})
				expect(isDatabaseError(error) ? error.context?.cause : undefined).toBeUndefined()
				expect(await readFile(corrupt.path, 'utf-8')).toBe(before)
				expect(await readdir(dirname(corrupt.path))).toEqual(entries)
				await expect(recovered.keys('users')).rejects.toMatchObject({ code: 'NOT_FOUND' })
				await recovered.close()
				corrupt.cleanup()
			},
		)

		it.each([
			null,
			[],
			42,
			{},
			{ unexpected: [] },
			{ tables: { users: [], posts: [] }, extra: true },
		])('rejects a non-exact outer document without rewriting it: %j', async (document) => {
			const corrupt = tempDatabasePath()
			await mkdir(dirname(corrupt.path), { recursive: true })
			const contents = JSON.stringify(document)
			await writeFile(corrupt.path, contents, 'utf-8')
			const recovered = createJSONDriver(corrupt.path)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({
				code: 'DRIVER',
				message: 'Stored JSON database document is invalid',
				context: { path: corrupt.path, aspect: 'document' },
			})
			expect(await readFile(corrupt.path, 'utf-8')).toBe(contents)
			await recovered.close()
			corrupt.cleanup()
		})

		it.each([null, [], 42])('rejects a non-record tables container: %j', async (tables) => {
			const corrupt = tempDatabasePath()
			await mkdir(dirname(corrupt.path), { recursive: true })
			await writeFile(corrupt.path, JSON.stringify({ tables }), 'utf-8')
			const recovered = createJSONDriver(corrupt.path)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({
				code: 'DRIVER',
				message: 'Stored JSON tables are invalid',
				context: { path: corrupt.path, aspect: 'tables' },
			})
			await recovered.close()
			corrupt.cleanup()
		})

		it('rejects missing and unknown table keys without publishing partial rows', async () => {
			const missing = tempDatabasePath()
			await mkdir(dirname(missing.path), { recursive: true })
			await writeFile(
				missing.path,
				JSON.stringify({ tables: { users: [{ id: 'u1', preserved: true }] } }),
				'utf-8',
			)
			const recovered = createJSONDriver(missing.path)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({
				code: 'DRIVER',
				message: 'Stored JSON table set is invalid',
				context: { path: missing.path, table: 'posts', aspect: 'missing' },
			})
			await expect(recovered.keys('users')).rejects.toMatchObject({ code: 'NOT_FOUND' })

			await writeFile(
				missing.path,
				JSON.stringify({ tables: { users: [], posts: [], private: [] } }),
				'utf-8',
			)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({
				code: 'DRIVER',
				message: 'Stored JSON table set is invalid',
				context: { path: missing.path, aspect: 'unknown', count: 1 },
			})
			await recovered.close()
			missing.cleanup()
		})

		it.each([
			{
				label: 'container',
				tables: { users: {}, posts: [] },
				context: { table: 'users', aspect: 'container' },
			},
			{
				label: 'row record',
				tables: { users: [42], posts: [] },
				context: { table: 'users', index: 0, aspect: 'record' },
			},
			{
				label: 'primary',
				tables: { users: [{ name: 'missing' }], posts: [] },
				context: { table: 'users', index: 0, aspect: 'primary' },
			},
			{
				label: 'duplicate',
				tables: { users: [{ id: 'u1' }, { id: 'u1' }], posts: [] },
				context: { table: 'users', index: 1, aspect: 'duplicate' },
			},
		])('rejects an invalid $label while preserving the file', async ({ tables, context }) => {
			const corrupt = tempDatabasePath()
			await mkdir(dirname(corrupt.path), { recursive: true })
			const contents = JSON.stringify({ tables })
			await writeFile(corrupt.path, contents, 'utf-8')
			const recovered = createJSONDriver(corrupt.path)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({
				code: 'DRIVER',
				message:
					context.aspect === 'container'
						? 'Stored JSON table is invalid'
						: 'Stored JSON row is invalid',
				context: { path: corrupt.path, ...context },
			})
			expect(await readFile(corrupt.path, 'utf-8')).toBe(contents)
			await recovered.close()
			corrupt.cleanup()
		})

		it('retains structurally valid storage rows for the application layer to validate', async () => {
			const legacy = tempDatabasePath()
			await mkdir(dirname(legacy.path), { recursive: true })
			await writeFile(
				legacy.path,
				JSON.stringify({
					tables: { users: [{ id: 'u1', application: 'invalid' }], posts: [] },
				}),
				'utf-8',
			)
			const recovered = createJSONDriver(legacy.path)
			await recovered.open(SCHEMA)
			expect(await recovered.read('users', 'u1')).toEqual({
				id: 'u1',
				application: 'invalid',
			})
			await recovered.close()
			legacy.cleanup()
		})

		it('retries the same driver after external repair without losing the original bytes', async () => {
			const repairable = tempDatabasePath()
			await mkdir(dirname(repairable.path), { recursive: true })
			const invalid = '{"tables":'
			await writeFile(repairable.path, invalid, 'utf-8')
			const recovered = createJSONDriver(repairable.path)
			await expect(recovered.open(SCHEMA)).rejects.toMatchObject({ code: 'DRIVER' })
			expect(await readFile(repairable.path, 'utf-8')).toBe(invalid)
			await writeFile(
				repairable.path,
				JSON.stringify({ tables: { users: [{ id: 'u1', repaired: true }], posts: [] } }),
				'utf-8',
			)
			await recovered.open(SCHEMA)
			expect(await recovered.read('users', 'u1')).toEqual({ id: 'u1', repaired: true })
			await recovered.close()
			repairable.cleanup()
		})

		it('round-trips the documented file shape { tables: { [name]: rows } }', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.close()
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({
				tables: {
					users: [{ id: 'u1', name: 'Ada', age: 36, active: true }],
					posts: [],
				},
			})
		})
	})

	describe('migrate', () => {
		it('persists a column.remove step to the file across close and reopen', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const before = SCHEMA
			const after = SCHEMA.map((table) =>
				table.name === 'users'
					? { ...table, columns: table.columns.filter((column) => column.name !== 'age') }
					: table,
			)
			const plan = planMigration(before, after)
			await fixture.value.driver.migrate?.({ plan })
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				active: true,
			})
			await fixture.value.driver.close()

			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.read('users', 'u1')).toEqual({ id: 'u1', name: 'Ada', active: true })
			await reopened.close()
		})

		it('reflects a table.add step in the file shape', async () => {
			const extra: TableSchema = {
				name: 'tags',
				primary: 'id',
				columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
				indexes: [],
			}
			const plan = planMigration(SCHEMA, [...SCHEMA, extra])
			await fixture.value.driver.migrate?.({ plan })
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({ tables: { users: [], posts: [], tags: [] } })
		})

		it('reflects a table.remove step in the file shape', async () => {
			const plan = planMigration(
				SCHEMA,
				SCHEMA.filter((table) => table.name !== 'posts'),
			)
			await fixture.value.driver.migrate?.({ plan })
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({ tables: { users: [] } })
		})

		it('throws a MIGRATION DatabaseError when a step references an unknown table', async () => {
			const plan = planMigration(
				[
					{
						name: 'missing',
						primary: 'id',
						columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
						indexes: [],
					},
				],
				[],
			)
			const error = await fixture.value.driver
				.migrate?.({ plan })
				.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('MIGRATION')
		})

		it('accepts reorder-only migration metadata', async () => {
			const reordered = [...SCHEMA].reverse().map((table) => ({
				...table,
				columns: [...table.columns].reverse(),
				indexes: [...table.indexes].reverse(),
			}))
			await fixture.value.driver.migrate?.({
				plan: { from: 1, to: 2, steps: [] },
				metadata: { version: 2, schema: reordered },
			})
			expect(await fixture.value.driver.metadata?.()).toEqual({ version: 2, schema: reordered })
		})

		it('rejects an unsafe required column before rows, schema, metadata, or file change', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.stamp?.({ version: 1, schema: SCHEMA })
			const beforeFile = await readFile(fixture.value.path, 'utf-8')
			await expect(
				fixture.value.driver.migrate?.({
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
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			expect(await fixture.value.driver.metadata?.()).toEqual({ version: 1, schema: SCHEMA })
			expect(await readFile(fixture.value.path, 'utf-8')).toBe(beforeFile)
		})

		it('publishes migrated rows, schema, and metadata together or leaves all three unchanged', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const declared = SCHEMA.filter((table) => table.name !== 'posts')
			const plan = planMigration(SCHEMA, declared, 1, 2)
			await rm(fixture.value.path, { force: true })
			await mkdir(fixture.value.path)
			await expect(
				fixture.value.driver.migrate?.({ plan, metadata: { version: 2, schema: declared } }),
			).rejects.toMatchObject({ code: 'DRIVER' })
			expect(await fixture.value.driver.metadata?.()).toBeUndefined()
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})

			await rm(fixture.value.path, { force: true, recursive: true })
			await fixture.value.driver.write('posts', 'intro', { slug: 'intro', title: 'Intro' })
			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toEqual({
				tables: {
					users: [{ id: 'u1', name: 'Ada', age: 36, active: true }],
					posts: [{ slug: 'intro', title: 'Intro' }],
				},
			})
		})
	})

	describe('native members', () => {
		it('declares no plan and no stream, so the core answers every read over scan', () => {
			expect(fixture.value.driver).not.toHaveProperty('plan')
			expect(fixture.value.driver).not.toHaveProperty('stream')
		})
	})

	describe('transaction', () => {
		it('terminalizes a root scan continuation resumed inside a transaction', async () => {
			await fixture.value.driver.write('users', 'a', {
				id: 'a',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await fixture.value.driver.write('users', 'b', {
				id: 'b',
				name: 'Bo',
				age: 22,
				active: false,
			})
			await fixture.value.driver.write('users', 'c', { id: 'c', name: 'Cy', age: 40, active: true })
			const scan = fixture.value.driver.scan('users')[Symbol.asyncIterator]()
			expect((await scan.next()).done).toBe(false)

			await fixture.value.driver.transaction(async (transaction) => {
				for (const iterator of [scan]) {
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

			expect((await fixture.value.driver.read('users', 'd'))?.name).toBe('Di')
			await fixture.value.driver.write('users', 'e', {
				id: 'e',
				name: 'Eve',
				age: 55,
				active: true,
			})
			expect((await fixture.value.driver.read('users', 'e'))?.name).toBe('Eve')
		})

		it('suppresses rollback reporting when a wrapper replaces the post-native rejection', async () => {
			const replacement = new Error('post-rollback wrapper failure')
			const scope = new Error('scope failed')
			const database = createDatabase({
				driver: replaceTransactionFailure(fixture.value.driver, replacement),
				tables: { users: { id: stringShape(), name: stringShape() } },
			})
			const events = createRecorders<DatabaseEventMap, 'rollback'>(database.emitter, ['rollback'])
			const error = await database
				.transaction(async (transaction) => {
					await transaction.table('users').set({ id: 'u1', name: 'Ada' })
					throw scope
				})
				.catch((caught: unknown) => caught)
			expect(error).toMatchObject({
				code: 'DRIVER',
				context: { transaction: scope, cause: replacement },
			})
			expect(events.rollback.count).toBe(0)
			expect(await fixture.value.driver.read('users', 'u1')).toBeUndefined()
		})

		it('isolates scoped work, supports read-after-write, and publishes atomically on fulfillment', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Original',
				age: 30,
				active: true,
			})
			const before = await readFile(fixture.value.path, 'utf-8')
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const running = fixture.value.driver.transaction(async (transaction) => {
				await transaction.write('users', 'u1', {
					id: 'u1',
					name: 'Changed',
					age: 31,
					active: true,
				})
				await transaction.insert('users', 'u2', {
					id: 'u2',
					name: 'Bo',
					age: 22,
					active: false,
				})
				expect((await transaction.read('users', 'u1'))?.name).toBe('Changed')
				entered.resolve()
				await release.promise
			})
			await entered.promise
			expect(await readFile(fixture.value.path, 'utf-8')).toBe(before)
			await expect(fixture.value.driver.read('users', 'u1')).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			await expect(
				fixture.value.driver.write('users', 'outside', {
					id: 'outside',
					name: 'Outside',
					age: 1,
					active: false,
				}),
			).rejects.toMatchObject({ code: 'CONFLICT' })
			release.resolve()
			await running
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({
				tables: {
					users: [
						{ id: 'u1', name: 'Changed', age: 31, active: true },
						{ id: 'u2', name: 'Bo', age: 22, active: false },
					],
					posts: [],
				},
			})
		})

		it('discards rows and metadata when the scope rejects', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Original',
				age: 30,
				active: true,
			})
			const before = await readFile(fixture.value.path, 'utf-8')
			const reason = new Error('rollback')
			await expect(
				fixture.value.driver.transaction(async (transaction) => {
					await transaction.write('users', 'u1', {
						id: 'u1',
						name: 'Changed',
						age: 99,
						active: false,
					})
					await transaction.write('users', 'u2', {
						id: 'u2',
						name: 'Ghost',
						age: 1,
						active: false,
					})
					const declared = SCHEMA.filter((table) => table.name !== 'posts')
					await transaction.migrate?.({
						plan: planMigration(SCHEMA, declared, 1, 2),
						metadata: { version: 2, schema: declared },
					})
					throw reason
				}),
			).rejects.toBe(reason)
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Original',
				age: 30,
				active: true,
			})
			expect(await fixture.value.driver.read('users', 'u2')).toBeUndefined()
			expect(await fixture.value.driver.metadata?.()).toBeUndefined()
			expect(await readFile(fixture.value.path, 'utf-8')).toBe(before)
		})

		it('commits candidate inserts, schema migration, and metadata in one file replacement', async () => {
			const declared = SCHEMA.filter((table) => table.name !== 'posts')
			await fixture.value.driver.transaction(async (transaction) => {
				await transaction.insert('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
				})
				await transaction.migrate?.({
					plan: planMigration(SCHEMA, declared, 1, 2),
					metadata: { version: 2, schema: declared },
				})
				expect(await transaction.metadata?.()).toEqual({ version: 2, schema: declared })
			})
			expect(await fixture.value.driver.metadata?.()).toEqual({ version: 2, schema: declared })
			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toEqual({
				metadata: { version: 2, schema: declared },
				tables: {
					users: [{ id: 'u1', name: 'Ada', age: 36, active: true }],
				},
			})
		})

		it('owns scoped stamp and migrate metadata before caller mutation can cross an await', async () => {
			const plan = planMigration(SCHEMA, SCHEMA, 1, 2)
			await fixture.value.driver.transaction(async (transaction) => {
				const stampSchema = SCHEMA.map((table) => ({ ...table }))
				const stampInput = { version: 1, schema: stampSchema }
				const stamping = transaction.stamp?.(stampInput)
				if (stamping === undefined) throw new Error('Expected scoped stamp capability')
				const stampTable = stampSchema[0]
				if (stampTable === undefined) throw new Error('Expected stamp metadata table')
				stampInput.version = 91
				stampTable.name = 'mutated-stamp'
				await stamping

				const stamped = await transaction.metadata?.()
				if (stamped === undefined) throw new Error('Expected scoped stamped metadata')
				expect(stamped).toEqual({ version: 1, schema: SCHEMA })
				expect(Object.isFrozen(stamped)).toBe(true)
				expect(Object.isFrozen(stamped.schema)).toBe(true)

				const migrateSchema = SCHEMA.map((table) => ({ ...table }))
				const migrateMeta = { version: 2, schema: migrateSchema }
				const migrating = transaction.migrate?.({ plan, metadata: migrateMeta })
				if (migrating === undefined) throw new Error('Expected scoped migrate capability')
				const migrateTable = migrateSchema[0]
				if (migrateTable === undefined) throw new Error('Expected migrate metadata table')
				migrateMeta.version = 92
				migrateTable.name = 'mutated-migrate'
				await migrating

				const migrated = await transaction.metadata?.()
				if (migrated === undefined) throw new Error('Expected scoped migrated metadata')
				expect(migrated).toEqual({ version: 2, schema: SCHEMA })
				expect(migrated).not.toBe(stamped)
				expect(migrated.schema).not.toBe(stamped.schema)
			})

			expect(await fixture.value.driver.metadata?.()).toEqual({ version: 2, schema: SCHEMA })
			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toMatchObject({ metadata: { version: 2, schema: SCHEMA } })
		})

		it('rejects nesting and invalidates a captured capability after settlement', async () => {
			const captured = Promise.withResolvers<{
				readonly transaction: StorageInterface
				readonly iterator: AsyncIterator<unknown>
			}>()
			await fixture.value.driver.transaction(async (transaction) => {
				await expect(
					fixture.value.driver.transaction(async () => {
						throw new Error('nested scope ran')
					}),
				).rejects.toMatchObject({ code: 'CONFLICT' })
				await transaction.write('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
				})
				const iterator = transaction.scan('users')[Symbol.asyncIterator]()
				expect((await iterator.next()).done).toBe(false)
				captured.resolve({ transaction, iterator })
			})
			const stale = await captured.promise
			await expect(stale.transaction.read('users', 'u1')).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			await expect(stale.iterator.next()).rejects.toMatchObject({ code: 'CONFLICT' })
			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Bo',
				age: 22,
				active: false,
			})
			expect(await fixture.value.driver.keys('users')).toEqual(['u1', 'u2'])
		})

		it('invalidates the capability before asynchronous publication completes', async () => {
			const returned = Promise.withResolvers<void>()
			const captured = Promise.withResolvers<StorageInterface>()
			const completed = new DatabaseSwitch()
			const running = fixture.value.driver
				.transaction(async (transaction) => {
					captured.resolve(transaction)
					const payload = 'x'.repeat(65_536)
					for (const index of Array.from({ length: 32 }).keys()) {
						await transaction.write('users', `u${index}`, {
							id: `u${index}`,
							name: `User ${index}`,
							payload,
						})
					}
					returned.resolve()
				})
				.finally(() => {
					completed.enable()
				})

			await returned.promise
			await Promise.resolve()
			await Promise.resolve()
			expect(completed.active).toBe(false)
			const stale = await captured.promise
			if (stale === undefined) throw new Error('Expected captured transaction capability')
			await expect(
				stale.write('users', 'late', { id: 'late', name: 'Late' }),
			).rejects.toMatchObject({
				code: 'CONFLICT',
			})
			await running
			expect(await fixture.value.driver.read('users', 'late')).toBeUndefined()

			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.read('users', 'late')).toBeUndefined()
			expect(await reopened.keys('users')).toHaveLength(32)
			await reopened.close()
		})

		it('rejects stale scoped metadata work before inspecting hostile inputs', async () => {
			const captured = Promise.withResolvers<StorageInterface>()
			await fixture.value.driver.transaction(async (transaction) => {
				captured.resolve(transaction)
			})
			const stale = await captured.promise

			const stampReads = new DatabaseCounter()
			const stampMeta = createHostileMetadata(
				stampReads,
				SCHEMA,
				'stale stamp metadata was inspected',
			)
			const stamping = stale.stamp?.(stampMeta)
			if (stamping === undefined) throw new Error('Expected scoped stamp capability')
			await expect(stamping).rejects.toMatchObject({ code: 'CONFLICT' })
			expect(stampReads.count).toBe(0)

			const migrateReads = new DatabaseCounter()
			const migrateInput = createHostileMigration(
				migrateReads,
				planMigration(SCHEMA, SCHEMA, 1, 2),
				'stale migrate metadata was inspected',
			)
			const migrating = stale.migrate?.(migrateInput)
			if (migrating === undefined) throw new Error('Expected scoped migrate capability')
			await expect(migrating).rejects.toMatchObject({ code: 'CONFLICT' })
			expect(migrateReads.count).toBe(0)
		})

		it('orders work queued before and after acquisition without clobbering acknowledged writes', async () => {
			const before = fixture.value.driver.write('users', 'before', {
				id: 'before',
				name: 'Before',
				age: 1,
				active: true,
			})
			const transaction = fixture.value.driver.transaction(async (scoped) => {
				expect(await scoped.read('users', 'before')).toBeDefined()
				await scoped.write('users', 'inside', {
					id: 'inside',
					name: 'Inside',
					age: 2,
					active: true,
				})
			})
			const after = fixture.value.driver.write('users', 'after', {
				id: 'after',
				name: 'After',
				age: 3,
				active: true,
			})
			await Promise.all([before, transaction, after])
			expect(await fixture.value.driver.keys('users')).toEqual(['after', 'before', 'inside'])
		})

		it('queues open behind an earlier transaction and reloads the persisted deployed schema', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Before',
				age: 1,
				active: true,
			})
			await fixture.value.driver.stamp?.({ version: 1, schema: SCHEMA })
			const transaction = fixture.value.driver.transaction(async (scoped) => {
				expect(await scoped.read('users', 'u1')).toBeDefined()
				await scoped.insert('users', 'u2', {
					id: 'u2',
					name: 'Inside',
					age: 2,
					active: true,
				})
			})
			const opening = fixture.value.driver.open(SCHEMA.filter((table) => table.name === 'posts'))
			await Promise.all([transaction, opening])

			expect(await fixture.value.driver.keys('users')).toEqual(['u1', 'u2'])
			expect(await fixture.value.driver.keys('posts')).toEqual([])
			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toEqual({
				metadata: { version: 1, schema: SCHEMA },
				tables: {
					users: [
						{ id: 'u1', name: 'Before', age: 1, active: true },
						{ id: 'u2', name: 'Inside', age: 2, active: true },
					],
					posts: [],
				},
			})
		})

		it('leaves root memory exact when candidate commit persistence fails and recovers the queue', async () => {
			const temp = tempDatabasePath()
			await mkdir(dirname(temp.path), { recursive: true })
			await writeFile(temp.path, JSON.stringify({ tables: { users: [], posts: [] } }), 'utf-8')
			const blocked = new JSONDriver(temp.path)
			await blocked.open(SCHEMA)
			await mkdir(`${temp.path}.${process.pid}.1.tmp`)
			await expect(
				blocked.transaction(async (transaction) => {
					await transaction.write('users', 'u1', {
						id: 'u1',
						name: 'Ada',
						age: 36,
						active: true,
					})
					await transaction.stamp?.({ version: 2, schema: SCHEMA })
				}),
			).rejects.toMatchObject({ code: 'DRIVER' })
			expect(await blocked.read('users', 'u1')).toBeUndefined()
			expect(await blocked.metadata?.()).toBeUndefined()
			await expect(
				blocked.transaction(async (transaction) => {
					expect(await transaction.keys('users')).toEqual([])
					throw new Error('queue recovered')
				}),
			).rejects.toThrow('queue recovered')
			await blocked.close()
			temp.cleanup()
		})
	})

	describe('metadata persistence', () => {
		it('is undefined on a fresh store', async () => {
			expect(await fixture.value.driver.metadata?.()).toBeUndefined()
		})

		it('stamps and persists metadata across close and reopen', async () => {
			const metadata = { version: 2, schema: SCHEMA }
			await fixture.value.driver.stamp?.(metadata)
			await fixture.value.driver.close()

			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			const restored = await reopened.metadata?.()
			if (restored === undefined) throw new Error('Expected restored metadata')
			expect(restored).toEqual(metadata)
			expect(restored).not.toBe(metadata)
			expect(restored.schema).not.toBe(metadata.schema)
			expect(Object.isFrozen(restored)).toBe(true)
			expect(Object.isFrozen(restored.schema)).toBe(true)
			await reopened.close()
		})

		it('snapshots root stamp ingress synchronously and returns distinct deeply frozen copies', async () => {
			const schema = SCHEMA.map((table) => ({ ...table }))
			const input = { version: 2, schema }
			const stamping = fixture.value.driver.stamp?.(input)
			if (stamping === undefined) throw new Error('Expected root stamp capability')
			const sourceTable = schema[0]
			if (sourceTable === undefined) throw new Error('Expected stamp metadata table')
			input.version = 99
			sourceTable.name = 'mutated'
			await stamping

			const first = await fixture.value.driver.metadata?.()
			const second = await fixture.value.driver.metadata?.()
			if (first === undefined || second === undefined) {
				throw new Error('Expected stamped metadata copies')
			}
			const firstTable = first.schema[0]
			if (firstTable === undefined) throw new Error('Expected copied metadata table')
			const firstColumn = firstTable.columns[0]
			if (firstColumn === undefined) throw new Error('Expected copied metadata column')
			const firstIndex = firstTable.indexes[0]
			if (firstIndex === undefined) throw new Error('Expected copied metadata index')

			expect(first).toEqual({ version: 2, schema: SCHEMA })
			expect(first).not.toBe(input)
			expect(first).not.toBe(second)
			expect(first.schema).not.toBe(second.schema)
			expect(Object.isFrozen(first)).toBe(true)
			expect(Object.isFrozen(first.schema)).toBe(true)
			expect(Object.isFrozen(firstTable)).toBe(true)
			expect(Object.isFrozen(firstTable.columns)).toBe(true)
			expect(Object.isFrozen(firstColumn)).toBe(true)
			expect(Object.isFrozen(firstTable.indexes)).toBe(true)
			expect(Object.isFrozen(firstIndex)).toBe(true)
			expect(Reflect.set(firstTable, 'name', 'changed')).toBe(false)
			expect(await fixture.value.driver.metadata?.()).toEqual({ version: 2, schema: SCHEMA })

			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toMatchObject({ metadata: { version: 2, schema: SCHEMA } })
		})

		it('snapshots root migrate metadata before queue admission can yield', async () => {
			const schema = SCHEMA.map((table) => ({ ...table }))
			const metadata = { version: 2, schema }
			const plan = planMigration(SCHEMA, SCHEMA, 1, 2)
			const migrating = fixture.value.driver.migrate?.({ plan, metadata })
			if (migrating === undefined) throw new Error('Expected root migrate capability')
			const sourceTable = schema[0]
			if (sourceTable === undefined) throw new Error('Expected migrate metadata table')
			metadata.version = 99
			sourceTable.name = 'mutated'
			await migrating

			const stored = await fixture.value.driver.metadata?.()
			if (stored === undefined) throw new Error('Expected migrated metadata')
			expect(stored).toEqual({ version: 2, schema: SCHEMA })
			expect(Object.isFrozen(stored)).toBe(true)
			expect(Object.isFrozen(stored.schema)).toBe(true)
			expect(Object.isFrozen(stored.schema[0])).toBe(true)
			const parsed: unknown = JSON.parse(await readFile(fixture.value.path, 'utf-8'))
			expect(parsed).toMatchObject({ metadata: { version: 2, schema: SCHEMA } })
		})

		it('loads an old-shape file without metadata and keeps tables intact', async () => {
			await mkdir(dirname(fixture.value.path), { recursive: true })
			await writeFile(
				fixture.value.path,
				JSON.stringify({
					tables: { users: [{ id: 'u1', name: 'Ada', age: 36, active: true }], posts: [] },
				}),
				'utf-8',
			)
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.metadata?.()).toBeUndefined()
			expect(await reopened.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			await reopened.close()
		})

		it.each([
			{ label: 'non-record payload', metadata: 'payload-secret' },
			{ label: 'string version', metadata: { version: 'two', schema: SCHEMA } },
			{
				label: 'invalid column storage',
				metadata: {
					version: 1,
					schema: [
						{
							...SCHEMA[0],
							columns: [
								{
									name: 'payload-secret',
									storage: 'string',
									optional: false,
									nullable: false,
								},
							],
						},
						SCHEMA[1],
					],
				},
			},
			{
				label: 'non-string index entry',
				metadata: { version: 1, schema: [{ ...SCHEMA[0], indexes: [[42]] }, SCHEMA[1]] },
			},
			{
				label: 'non-record column',
				metadata: { version: 1, schema: [{ ...SCHEMA[0], columns: [42] }, SCHEMA[1]] },
			},
		])(
			'fails closed on metadata with a $label and keeps durable bytes exact',
			async ({ metadata }) => {
				await mkdir(dirname(fixture.value.path), { recursive: true })
				const contents = JSON.stringify({
					metadata,
					tables: {
						users: [{ id: 'u1', name: 'Ada', age: 36, active: true }],
						posts: [],
					},
				})
				await writeFile(fixture.value.path, contents, 'utf-8')
				const reopened = createJSONDriver(fixture.value.path)
				const error = await reopened.open(SCHEMA).catch((caught: unknown) => caught)
				expect(error).toMatchObject({
					code: 'DRIVER',
					message: 'Stored JSON metadata is invalid',
					context: { path: fixture.value.path, aspect: 'metadata', cause: { code: 'VALIDATION' } },
				})
				expect(JSON.stringify(error)).not.toContain('payload-secret')
				expect(await readFile(fixture.value.path, 'utf-8')).toBe(contents)
				await expect(reopened.keys('users')).rejects.toMatchObject({ code: 'NOT_FOUND' })
				await reopened.close()
			},
		)

		it('serializes the exact { metadata, tables } shape once stamped', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const metadata = { version: 1, schema: SCHEMA }
			await fixture.value.driver.stamp?.(metadata)
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({
				metadata,
				tables: { users: [{ id: 'u1', name: 'Ada', age: 36, active: true }], posts: [] },
			})
		})

		it('serializes without a metadata key while unstamped', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({
				tables: { users: [{ id: 'u1', name: 'Ada', age: 36, active: true }], posts: [] },
			})
			expect(isRecord(parsed) ? Object.keys(parsed) : []).not.toContain('metadata')
		})
	})

	describe('versioned Database reopen', () => {
		it('hydrates the deployed schema, removes a table atomically, and makes equal-version reopen a no-op', async () => {
			await fixture.value.driver.close()
			const version1 = createDatabase({
				driver: createJSONDriver(fixture.value.path),
				tables: {
					users: { id: stringShape(), name: stringShape() },
					audit: { id: stringShape(), event: stringShape() },
				},
				version: 1,
			})
			await version1.open()
			await version1.table('users').set({ id: 'u1', name: 'Ada' })
			await version1.table('audit').set({ id: 'a1', event: 'created' })
			await version1.close()

			const version2 = createDatabase({
				driver: createJSONDriver(fixture.value.path),
				tables: { users: { id: stringShape(), name: stringShape() } },
				version: 2,
			})
			await version2.open()
			expect(await version2.table('users').get('u1')).toEqual({ id: 'u1', name: 'Ada' })
			const migrated = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(migrated)
			expect(parsed).toMatchObject({
				metadata: { version: 2 },
				tables: { users: [{ id: 'u1', name: 'Ada' }] },
			})
			if (!isRecord(parsed) || !isRecord(parsed.tables)) {
				throw new Error('Expected a persisted JSON database document')
			}
			expect(Object.keys(parsed.tables)).toEqual(['users'])
			await version2.close()

			const same = createDatabase({
				driver: createJSONDriver(fixture.value.path),
				tables: { users: { id: stringShape(), name: stringShape() } },
				version: 2,
			})
			await same.open()
			await same.close()
			expect(await readFile(fixture.value.path, 'utf-8')).toBe(migrated)
		})
	})

	describe('driver error seam', () => {
		it('rejects a write with a DRIVER DatabaseError carrying the path when the write path is blocked', async () => {
			const temp = tempDatabasePath()
			const blockerPath = `${dirname(temp.path)}/blocker`
			await writeFile(blockerPath, 'not a directory', 'utf-8')
			const driverPath = `${blockerPath}/db.json`
			const blocked = createJSONDriver(driverPath)
			await blocked.open(SCHEMA)
			const writing = blocked.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const reading = blocked.read('users', 'u1')
			const error = await writing.catch((caught: unknown) => caught)
			expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
			expect(isDatabaseError(error) ? error.context?.path : undefined).toBe(driverPath)
			expect(isDatabaseError(error) ? error.context?.cause : undefined).toBeInstanceOf(Error)
			expect(isDatabaseError(error) ? error.context?.temp : undefined).toBeUndefined()
			expect(isDatabaseError(error) ? error.context?.cleanup : undefined).toBeUndefined()
			expect(await reading).toBeUndefined()
			expect(await blocked.read('users', 'u1')).toBeUndefined()
			await blocked.close()
			temp.cleanup()
		})

		it('restores memory and removes the temp file when the atomic rename fails', async () => {
			const temp = tempDatabasePath()
			await mkdir(dirname(temp.path), { recursive: true })
			await writeFile(temp.path, JSON.stringify({ tables: { users: [], posts: [] } }), 'utf-8')
			const blocked = createJSONDriver(temp.path)
			await blocked.open(SCHEMA)
			await rm(temp.path)
			await mkdir(temp.path)
			await expect(
				blocked.write('users', 'u1', { id: 'u1', name: 'Ada', age: 36, active: true }),
			).rejects.toMatchObject({ code: 'DRIVER' })
			expect(await blocked.read('users', 'u1')).toBeUndefined()
			const entries = await readdir(dirname(temp.path))
			expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false)
			await blocked.close()
			temp.cleanup()
		})

		it('keeps every cleared row in memory when the clear flush fails', async () => {
			const temp = tempDatabasePath()
			const rows = Array.from({ length: 3 }, (_, index) => ({
				id: `u${index}`,
				name: 'Ada',
				age: index,
				active: true,
			}))
			const blocked = createJSONDriver(temp.path)
			await blocked.open(SCHEMA)
			await blocked.write(
				'users',
				rows.map((row) => row.id),
				rows,
			)
			await rm(temp.path)
			await mkdir(temp.path)
			await expect(blocked.clear('users')).rejects.toMatchObject({ code: 'DRIVER' })
			expect(await blocked.read('users', ['u0', 'u1', 'u2'])).toEqual(rows)
			await blocked.close()
			temp.cleanup()
		})

		it('reports distinct persistence and cleanup faults while restoring memory and recovering', async () => {
			const temp = `${fixture.value.path}.${process.pid}.1.tmp`
			await mkdir(temp)
			try {
				const error = await fixture.value.driver
					.write('users', 'u1', {
						id: 'u1',
						name: 'Ada',
						age: 36,
						active: true,
					})
					.catch((caught: unknown) => caught)
				expect(isDatabaseError(error) ? error.code : 'not-database').toBe('DRIVER')
				expect(isDatabaseError(error) ? error.context?.path : undefined).toBe(fixture.value.path)
				expect(isDatabaseError(error) ? error.context?.temp : undefined).toBe(temp)
				const cause = isDatabaseError(error) ? error.context?.cause : undefined
				const cleanupError = isDatabaseError(error) ? error.context?.cleanup : undefined
				expect(cause).toBeInstanceOf(Error)
				expect(cleanupError).toBeInstanceOf(Error)
				expect(cause).not.toBe(cleanupError)
				expect(error).not.toBe(cause)
				expect(error).not.toBe(cleanupError)
				expect(await fixture.value.driver.read('users', 'u1')).toBeUndefined()
			} finally {
				await rm(temp, { force: true, recursive: true })
			}

			await fixture.value.driver.write('users', 'u2', {
				id: 'u2',
				name: 'Recovered',
				age: 37,
				active: true,
			})
			expect(await fixture.value.driver.read('users', 'u2')).toEqual({
				id: 'u2',
				name: 'Recovered',
				age: 37,
				active: true,
			})
			await fixture.value.driver.close()
		})
	})

	describe('atomic flush', () => {
		it('rejects an aborted queued write promptly and never starts it later', async () => {
			const first = fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Ada',
				age: 36,
				active: true,
			})
			const controller = new AbortController()
			const queued = fixture.value.driver.write(
				'users',
				'u2',
				{ id: 'u2', name: 'Bo', age: 22, active: false },
				{ signal: controller.signal },
			)
			controller.abort('stop queued write')
			const settled = await Promise.race([
				queued.then(
					() => 'queued',
					() => 'queued',
				),
				first.then(() => 'first'),
			])
			expect(settled).toBe('queued')
			await expect(queued).rejects.toMatchObject({ code: 'ABORTED' })
			await first
			expect(await fixture.value.driver.keys('users')).toEqual(['u1'])
		})

		it('rolls speculative memory back before rejecting an active staging abort', async () => {
			await fixture.value.driver.write('users', 'u1', {
				id: 'u1',
				name: 'Before',
				age: 36,
				active: true,
			})
			const controller = new AbortController()
			const writing = fixture.value.driver.write(
				'users',
				'u1',
				{
					id: 'u1',
					name: 'After',
					age: 37,
					active: false,
					get meta() {
						controller.abort('stop staging')
						return { payload: 'staged' }
					},
				},
				{ signal: controller.signal },
			)
			await expect(writing).rejects.toMatchObject({ code: 'ABORTED' })
			expect(await fixture.value.driver.read('users', 'u1')).toEqual({
				id: 'u1',
				name: 'Before',
				age: 36,
				active: true,
			})
			const entries = await readdir(dirname(fixture.value.path))
			expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false)
		})

		it('serializes concurrent writers without letting an older snapshot clobber a later row', async () => {
			await Promise.all([
				fixture.value.driver.write('users', 'u1', {
					id: 'u1',
					name: 'Ada',
					age: 36,
					active: true,
					meta: { payload: 'x'.repeat(1024 * 1024) },
				}),
				fixture.value.driver.write('users', 'u2', {
					id: 'u2',
					name: 'Bo',
					age: 22,
					active: false,
				}),
			])
			const reopened = createJSONDriver(fixture.value.path)
			await reopened.open(SCHEMA)
			expect(await reopened.keys('users')).toEqual(['u1', 'u2'])
			await reopened.close()
		})

		it('leaves no leftover temp files after a burst of writes, and the file always parses', async () => {
			const ids = Array.from({ length: 20 }, (_, index) => `u${String(index).padStart(2, '0')}`)
			for (const [index, id] of ids.entries()) {
				await fixture.value.driver.write('users', id, {
					id,
					name: `User ${index}`,
					age: 20 + index,
					active: true,
				})
			}
			const entries = await readdir(dirname(fixture.value.path))
			expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false)
			const raw = await readFile(fixture.value.path, 'utf-8')
			const parsed: unknown = JSON.parse(raw)
			expect(parsed).toEqual({
				tables: {
					users: ids.map((id, index) => ({
						id,
						name: `User ${index}`,
						age: 20 + index,
						active: true,
					})),
					posts: [],
				},
			})
		})
	})
})

describe('JSONDriver — empty lists', () => {
	it.for(EMPTY_STORAGE_CASES)(
		'answers an empty $member list and touches no row',
		async ({ run, expected }) => {
			const temp = tempDatabasePath()
			const { recorder, db } = createRecordedUsers(createJSONDriver(temp.path))
			try {
				await db.open()
				const { value, calls } = await recorder.measure(() => run(recorder.driver))
				expect(value).toEqual(expected)
				expect(calls.filter((call) => call.keys > 0 || call.rows > 0)).toEqual([])
			} finally {
				await db.close()
				temp.cleanup()
			}
		},
	)

	it.for(EMPTY_STORAGE_CASES)(
		'answers an empty $member list through the journal and restores nothing',
		async ({ run, expected }) => {
			const temp = tempDatabasePath()
			const { recorder, db } = createRecordedUsers(createJSONDriver(temp.path))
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
				temp.cleanup()
			}
		},
	)

	it.for(EMPTY_TABLE_CASES)(
		'answers `Table.$member` of an empty list and touches no row',
		async ({ run, expected }) => {
			const temp = tempDatabasePath()
			const { recorder, db, users } = createRecordedUsers(createJSONDriver(temp.path))
			try {
				await db.open()
				const { value, calls } = await recorder.measure(() => run(users))
				expect(value).toEqual(expected)
				expect(calls.filter((call) => call.keys > 0 || call.rows > 0)).toEqual([])
			} finally {
				await db.close()
				temp.cleanup()
			}
		},
	)
})

describe('JSONDriver — ill-formed text', () => {
	it('refuses a lone surrogate before the driver, and round-trips one in a json cell', async () => {
		const file = tempDatabasePath()
		const { recorder, table } = await createDoorTable(createJSONDriver(file.path))
		try {
			expect(await readIllFormedText(table, recorder)).toMatchObject(ILL_FORMED_RESULT)
		} finally {
			await recorder.driver.close()
			file.cleanup()
		}
	})
})

describe('JSONDriver — batch fallback', () => {
	it('commits atomically and rolls back all tables on CONFLICT through transaction fallback', async () => {
		const file = tempDatabasePath()
		const db = createDatabase({
			driver: createJSONDriver(file.path),
			tables: {
				users: { id: stringShape(), name: stringShape() },
				posts: { slug: stringShape(), title: stringShape() },
			},
			primary: { posts: 'slug' },
		})
		try {
			expect(
				await db.batch([
					{ operation: 'set', table: 'users', rows: [{ id: 'u1', name: 'Ada' }] },
					{ operation: 'add', table: 'posts', rows: [{ slug: 'intro', title: 'Hello' }] },
				]),
			).toEqual([[], []])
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
			file.cleanup()
		}
	})
})

describe('JSONDriver — blob columns', () => {
	const blobSchema: readonly TableSchema[] = [
		{
			name: 'blobs',
			primary: 'id',
			columns: [
				{ name: 'id', storage: 'text', optional: false, nullable: false },
				{ name: 'bytes', storage: 'blob', optional: true, nullable: true },
			],
			indexes: [],
		},
	]

	it('persists Uint8Array blob columns as canonical base64 and restores bytes across reopen', async () => {
		const temp = tempDatabasePath()
		const driver = createJSONDriver(temp.path)
		try {
			await driver.open(blobSchema)
			const filled = new Uint8Array([0, 1, 127, 128, 255])
			await driver.write('blobs', 'b1', { id: 'b1', bytes: filled })
			await driver.write('blobs', 'b2', { id: 'b2', bytes: new Uint8Array(0) })
			await driver.write('blobs', 'b3', { id: 'b3', bytes: null })
			await driver.write('blobs', 'b4', { id: 'b4' })
			filled[0] = 99

			const live = await driver.read('blobs', 'b1')
			expect(live?.bytes).toBeInstanceOf(Uint8Array)
			expect(live?.bytes).toEqual(new Uint8Array([0, 1, 127, 128, 255]))

			const disk: unknown = JSON.parse(await readFile(temp.path, 'utf-8'))
			expect(disk).toEqual({
				tables: {
					blobs: [
						{ id: 'b1', bytes: 'AAF/gP8=' },
						{ id: 'b2', bytes: '' },
						{ id: 'b3', bytes: null },
						{ id: 'b4' },
					],
				},
			})
			await driver.close()

			const reopened = createJSONDriver(temp.path)
			try {
				await reopened.open(blobSchema)
				const r1 = await reopened.read('blobs', 'b1')
				const r2 = await reopened.read('blobs', 'b2')
				const r3 = await reopened.read('blobs', 'b3')
				const r4 = await reopened.read('blobs', 'b4')
				expect(r1?.bytes).toBeInstanceOf(Uint8Array)
				expect(r1?.bytes).toEqual(new Uint8Array([0, 1, 127, 128, 255]))
				expect(r2?.bytes).toBeInstanceOf(Uint8Array)
				expect(r2?.bytes).toEqual(new Uint8Array(0))
				expect(r3).toEqual({ id: 'b3', bytes: null })
				expect(r4).toEqual({ id: 'b4' })
				expect('bytes' in (r4 ?? {})).toBe(false)
			} finally {
				await reopened.close()
			}
		} finally {
			temp.cleanup()
		}
	})

	it.each([
		['legacy object bytes', { '0': 0, '1': 1 }],
		['numeric blob value', 123],
		['invalid base64 alphabet', 'not!base64'],
		['non-canonical trailing bits', 'aa=='],
	])('rejects %s in a declared blob column on open', async (_label, badValue) => {
		const temp = tempDatabasePath()
		try {
			await writeFile(
				temp.path,
				JSON.stringify({ tables: { blobs: [{ id: 'b1', bytes: badValue }] } }),
				'utf-8',
			)
			const driver = createJSONDriver(temp.path)
			await expect(driver.open(blobSchema)).rejects.toMatchObject({ code: 'DRIVER' })
		} finally {
			temp.cleanup()
		}
	})

	it('rejects writing a non-Uint8Array value to a declared blob column and restores memory', async () => {
		const temp = tempDatabasePath()
		const driver = createJSONDriver(temp.path)
		try {
			await driver.open(blobSchema)
			await driver.write('blobs', 'b1', { id: 'b1', bytes: new Uint8Array([1, 2, 3]) })
			await expect(
				driver.write('blobs', 'b1', { id: 'b1', bytes: 'AAF/gP8=' }),
			).rejects.toMatchObject({ code: 'DRIVER' })
			const restored = await driver.read('blobs', 'b1')
			expect(restored?.bytes).toBeInstanceOf(Uint8Array)
			expect(restored?.bytes).toEqual(new Uint8Array([1, 2, 3]))
		} finally {
			await driver.close()
			temp.cleanup()
		}
	})
})
