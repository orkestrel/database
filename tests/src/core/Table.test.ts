import type { TableEvent } from '../../setup.js'
import type { DoorRow } from '../../setup.js'
import type { Condition, DatabaseInterface, QueryInput, Key, TableEventMap } from '@src/core'
import {
	applyQuery,
	captureFailure,
	createDatabase,
	createInMemoryDriver,
	isDatabaseError,
	queryInputContract,
	tallyCalls,
} from '@src/core'
import {
	describeFaultLine,
	describeFaults,
	FAULT_LIMIT,
	FAULT_TEXT_LIMIT,
	isContractError,
	jsonShape,
	integerShape,
	isArray,
	isAuditFault,
	literalShape,
	nullableShape,
	optionalShape,
	rawShape,
	stringShape,
} from '@orkestrel/contract'
import { collect, createRecorder, createRecorders } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	buildUserRows,
	createConstrainedUsersDatabase,
	createInMemoryAdapter,
	createRewritingDriver,
	seeded,
	createRecordedUsers,
	createRecordingDriver,
	createUserRow,
	HOOK_TABLES,
	TABLE_EVENTS,
	DatabaseCounter,
	userTable,
	createSeededUsersTable,
	RECORDING_AGGREGATE,
	RECORDING_ROW,
	ADMITTED_READS,
	createDoorTable,
	REFUSED_AGGREGATES,
	ScanGate,
	ILL_FORMED_RESULT,
	readIllFormedText,
	DOOR_PATHS,
	ILL_FORMED_KEYS,
	REFUSED_READS,
} from '../../setup.js'

// The authoritative behavior tests for `Table` — keyed CRUD and its batch
// overloads, contract coercion + the VALIDATION / CONFLICT / NOT_FOUND error
// paths, the records / count / aggregate engine path, the query / cursor
// accessors, and name / primary / contract. The table is always reached through
// `createDatabase({ driver, tables })` (the only way one is built). The native ↔
// engine dispatch (folded in from the former nativeHooks.test.ts) uses the shared
// `createRecordingDriver` (tests/setup.ts) — a real Memory-backed driver with hook seams.

// A small typed table whose columns carry guard constraints (`min`), so coercion
// and the post-parse VALIDATION path are both exercised.

describe('Table — identity', () => {
	it('exposes name, primary, and the compiled contract', () => {
		const users = userTable()
		expect(users.name).toBe('users')
		expect(users.primary).toBe('id') // the default key column
		expect(users.contract.schema.type).toBe('object')
		const seed = users.contract.generate()
		expect(users.contract.is(seed)).toBe(true)
		// The contract is the same coercion `set` applies — a numeric string → number.
		expect(users.contract.parse({ id: 'u', name: 'A', age: '36' })).toEqual({
			id: 'u',
			name: 'A',
			age: 36,
		})
	})

	it('reports a custom primary-key column from the primary option', async () => {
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
})

describe('Table — keyed CRUD (single)', () => {
	it('rejects ABORTED when the signal fires while the write waits on the lazy open', async () => {
		const gate = Promise.withResolvers<void>()
		const memory = createInMemoryDriver()
		const db = createDatabase({
			driver: createInMemoryAdapter(memory, {
				open: async (tables) => {
					await gate.promise
					await memory.open(tables)
				},
			}),
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users')
		const controller = new AbortController()
		const write = users.set({ id: 'u1', name: 'Ada' }, { signal: controller.signal })
		controller.abort('stop waiting')
		await expect(write).rejects.toMatchObject({ code: 'ABORTED' })
		gate.resolve()
		expect(await users.get('u1')).toBeUndefined()
	})

	it('round-trips a typed row through set / get / has / keys / remove', async () => {
		const users = userTable()
		const key = await users.set(createUserRow())
		expect(key).toBe('u1')
		expect(await users.get('u1')).toEqual(createUserRow())
		expect(await users.has('u1')).toBe(true)
		expect(await users.has('missing')).toBe(false)
		expect(await users.keys()).toEqual(['u1'])
		expect(await users.remove('u1')).toBe(true)
		expect(await users.remove('u1')).toBe(false) // already gone
		expect(await users.get('u1')).toBeUndefined()
	})

	it('`resolve` returns the row or throws NOT_FOUND', async () => {
		const users = userTable()
		await users.set(createUserRow())
		expect(await users.resolve('u1')).toEqual(createUserRow())
		await expect(users.resolve('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
	})

	it('`add` inserts and throws CONFLICT on a duplicate key', async () => {
		const users = userTable()
		expect(await users.add(createUserRow())).toBe('u1')
		await expect(users.add(createUserRow())).rejects.toMatchObject({
			code: 'CONFLICT',
		})
	})

	it('allows exactly one of two simultaneous same-key adds', async () => {
		const users = userTable()
		const outcomes = await Promise.allSettled([
			users.add(createUserRow()),
			users.add(createUserRow({ name: 'Grace' })),
		])
		expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
		const rejected = outcomes.filter((outcome) => outcome.status === 'rejected')
		expect(rejected).toHaveLength(1)
		expect(rejected[0]?.reason).toMatchObject({ code: 'CONFLICT' })
		expect(await users.keys()).toEqual(['u1'])
	})

	it('`set` upserts (overwrites an existing key without conflict)', async () => {
		const users = userTable()
		await users.set(createUserRow())
		await users.set({ id: 'u1', name: 'Ada Lovelace', age: 37 })
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada Lovelace', age: 37 })
	})

	it('merges and re-validates on update; false when the key is absent', async () => {
		const users = userTable()
		await users.set(createUserRow())
		expect(await users.update('u1', { age: 37 })).toBe(true)
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada', age: 37 })
		expect(await users.update('missing', { age: 1 })).toBe(false)
	})

	it('rejects a primary change while accepting the unchanged primary', async () => {
		const users = userTable()
		await users.set(createUserRow())
		await expect(users.update('u1', { id: 'u2', age: 37 })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
		expect(await users.get('u1')).toEqual(createUserRow())
		expect(await users.get('u2')).toBeUndefined()
		expect(await users.update('u1', { id: 'u1', age: 37 })).toBe(true)
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada', age: 37 })
	})

	it('clears every row', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		expect(await users.count()).toBe(2)
		await users.clear()
		expect(await users.count()).toBe(0)
		expect(await users.keys()).toEqual([])
	})

	it('generates distinct global UUIDs for keyless rows and stores each primary', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(stringShape()), kind: stringShape() } },
		})
		const events = db.table('events')
		const first = await events.set({ kind: 'click' })
		const second = await events.set({ kind: 'submit' })
		const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
		expect(first).toMatch(pattern)
		expect(second).toMatch(pattern)
		expect(first).not.toBe(second)
		expect(await events.get(first)).toEqual({ id: first, kind: 'click' })
		expect(await events.get(second)).toEqual({ id: second, kind: 'submit' })
	})

	it('uses the configured generator as the authoritative override', async () => {
		const n = new DatabaseCounter()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(stringShape()), kind: stringShape() } },
			generator: () => `k${n.next()}`,
		})
		const events = db.table('events')
		const key = await events.set({ kind: 'click' })
		expect(key).toBe('k1')
		expect((await events.get(key))?.kind).toBe('click')
	})

	it('keeps an explicit primary without invoking the configured generator', async () => {
		const count = new DatabaseCounter()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: {
				events: { id: optionalShape(nullableShape(stringShape())), kind: stringShape() },
			},
			generator: () => {
				count.next()
				return 'generated'
			},
		})
		const events = db.table('events')
		expect(await events.set({ id: 'explicit', kind: 'click' })).toBe('explicit')
		await expect(events.set({ id: null, kind: 'invalid' })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
		expect(count.count).toBe(0)
	})

	it('uses a custom generator for a numeric primary', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(integerShape()), kind: stringShape() } },
			generator: () => 42,
		})
		const events = db.table('events')
		expect(await events.set({ kind: 'click' })).toBe(42)
		expect(await events.get(42)).toEqual({ id: 42, kind: 'click' })
	})

	it('rejects an invalid custom result without writing or emitting', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(integerShape()), kind: stringShape() } },
			generator: () => Number.NaN,
		})
		const events = db.table('events')
		const observed = createRecorders<TableEventMap, 'write'>(events.emitter, ['write'])
		await expect(events.set({ kind: 'click' })).rejects.toMatchObject({ code: 'VALIDATION' })
		expect(await events.keys()).toEqual([])
		expect(observed.write.count).toBe(0)
	})

	it('wraps a thrown generator with exact primary context and no write or event', async () => {
		const cause = new Error('generator failed')
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(stringShape()), kind: stringShape() } },
			generator: () => {
				throw cause
			},
		})
		const events = db.table('events')
		const observed = createRecorders<TableEventMap, 'write'>(events.emitter, ['write'])
		const error = await events.set({ kind: 'click' }).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({ table: 'events', column: 'id', cause })
		expect(await events.keys()).toEqual([])
		expect(observed.write.count).toBe(0)
	})

	it('rejects a constant-generator add collision without retrying or falling back', async () => {
		const count = new DatabaseCounter()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { events: { id: optionalShape(stringShape()), kind: stringShape() } },
			generator: () => {
				count.next()
				return 'constant'
			},
		})
		const events = db.table('events')
		expect(await events.add({ kind: 'first' })).toBe('constant')
		await expect(events.add({ kind: 'second' })).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(count.count).toBe(2)
		expect(await events.keys()).toEqual(['constant'])
		expect(await events.get('constant')).toEqual({ id: 'constant', kind: 'first' })
	})
})

describe('Table — batch overloads (array in → array out, same order)', () => {
	it('accepts one or many rows or keys across set, get, has, update, and remove', async () => {
		const users = userTable()
		// set(rows[]) → keys[] in input order
		const keys = await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		expect(keys).toEqual(['u1', 'u2'])
		// get(keys[]) → parallel array, undefined for misses, original order preserved
		expect((await users.get(['u1', 'missing', 'u2'])).map((row) => row?.name)).toEqual([
			'Ada',
			undefined,
			'Bo',
		])
		// the single overload still resolves to a scalar
		expect((await users.get('u1'))?.name).toBe('Ada')
		// has(keys[]) → booleans
		expect(await users.has(['u1', 'missing'])).toEqual([true, false])
		// update(keys[], changes) → booleans (same changes applied to each)
		expect(await users.update(['u1', 'u2'], { age: 50 })).toEqual([true, true])
		expect((await users.get('u2'))?.age).toBe(50)
		// remove(keys[]) → true only when every listed key was removed
		expect(await users.remove(['u1', 'missing'])).toBe(false)
		expect(await users.count()).toBe(1)
		expect(await users.remove(['u2'])).toBe(true)
		expect(await users.count()).toBe(0)
	})

	it('`resolve(keys[])` returns rows in order or throws on any miss', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		expect((await users.resolve(['u2', 'u1'])).map((row) => row.name)).toEqual(['Bo', 'Ada'])
		await expect(users.resolve(['u1', 'missing'])).rejects.toMatchObject({ code: 'NOT_FOUND' })
	})

	it('`add(rows[])` inserts no row when its final member conflicts', async () => {
		const users = userTable()
		await users.add(createUserRow())
		await expect(
			users.add([
				{ id: 'u2', name: 'Bo', age: 41 },
				{ id: 'u1', name: 'Dup', age: 1 },
			]),
		).rejects.toMatchObject({ code: 'CONFLICT' })
		expect(await users.keys()).toEqual(['u1'])
	})

	it('`set(rows[])` writes no row when the contract refuses its final member', async () => {
		const users = userTable()
		await expect(
			users.set([
				{ id: 'u1', name: 'Ada', age: 36 },
				{ id: 'u2', name: '', age: 41 },
			]),
		).rejects.toMatchObject({ code: 'VALIDATION' })
		expect(await users.keys()).toEqual([])
	})

	it('`update(keys[])` writes no row when the contract refuses one merged row', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		await expect(users.update(['u1', 'u2'], { age: -1 })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
		expect(await users.get(['u1', 'u2'])).toEqual([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
	})
})

describe('Table — remove of a key list', () => {
	it('returns true only when every listed key was removed', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
			{ id: 'u3', name: 'Cy', age: 29 },
		])
		expect(await users.remove(['u1', 'absent'])).toBe(false)
		expect(await users.keys()).toEqual(['u2', 'u3'])
		expect(await users.remove(['u2', 'u3'])).toBe(true)
		expect(await users.keys()).toEqual([])
	})

	it('reads a key repeated in one call as one key, removing it once and answering true', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		const removed = createRecorder<[key: Key]>()
		users.emitter.on('remove', removed.handler)
		expect(await users.remove(['u1', 'u1'])).toBe(true)
		expect(removed.calls).toEqual([['u1']])
		expect(await users.remove(['u2', 'u2', 'absent'])).toBe(false)
		expect(await users.keys()).toEqual([])
	})

	it('reads a repeated key as one key through a transaction view', async () => {
		const { db, users } = createConstrainedUsersDatabase()
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const answer = await db.transaction(async (transaction) =>
			transaction.table('users').remove(['u1', 'u1']),
		)
		expect(answer).toBe(true)
		expect(await users.keys()).toEqual([])
	})

	it('returns the same answer through a transaction view', async () => {
		const { db, users } = createConstrainedUsersDatabase()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		const answers = await db.transaction(async (transaction) => {
			const scoped = transaction.table('users')
			return [await scoped.remove(['u1', 'absent']), await scoped.remove(['u2'])]
		})
		expect(answers).toEqual([false, true])
		expect(await users.keys()).toEqual([])
	})
})

describe('Table — one driver call per batch', () => {
	it('sets 100 rows with one write call', async () => {
		const { recorder, users } = createRecordedUsers()
		const { calls } = await recorder.measure(() => users.set(buildUserRows(100)))
		expect(tallyCalls(calls, 'write')).toEqual({ calls: 1, keys: 100, rows: 0 })
		expect(calls).toHaveLength(1)
	})

	it('adds 100 rows with one insert call', async () => {
		const { recorder, users } = createRecordedUsers()
		const { calls } = await recorder.measure(() => users.add(buildUserRows(100)))
		expect(tallyCalls(calls, 'insert')).toEqual({ calls: 1, keys: 100, rows: 0 })
		expect(calls).toHaveLength(1)
	})

	it('reads 100 keys with one read call for get, resolve, and has', async () => {
		const { recorder, users } = createRecordedUsers()
		const rows = buildUserRows(100)
		await users.set(rows)
		const keys = rows.map((row) => row.id)
		const reads = [
			(await recorder.measure(() => users.get(keys))).calls,
			(await recorder.measure(() => users.resolve(keys))).calls,
			(await recorder.measure(() => users.has(keys))).calls,
		]
		for (const calls of reads) {
			expect(tallyCalls(calls, 'read')).toEqual({ calls: 1, keys: 100, rows: 100 })
			expect(calls).toHaveLength(1)
		}
	})

	it('removes 100 keys with one delete call and emits remove for each removed row', async () => {
		const { recorder, users } = createRecordedUsers()
		const rows = buildUserRows(100)
		await users.set(rows)
		const removed = createRecorder<[key: Key]>()
		users.emitter.on('remove', removed.handler)
		const keys = [...rows.map((row) => row.id), 'missing']
		const { value, calls } = await recorder.measure(() => users.remove(keys))
		expect(tallyCalls(calls, 'delete')).toEqual({ calls: 1, keys: 101, rows: 0 })
		expect(calls).toHaveLength(1)
		expect(value).toBe(false)
		expect(removed.calls).toHaveLength(100)
	})

	it('updates 100 keys with one read call and one write call', async () => {
		const { recorder, users } = createRecordedUsers()
		const rows = buildUserRows(100)
		await users.set(rows)
		const keys = [...rows.map((row) => row.id), 'missing']
		const { value, calls } = await recorder.measure(() => users.update(keys, { name: 'Renamed' }))
		expect(tallyCalls(calls, 'read')).toEqual({ calls: 1, keys: 101, rows: 100 })
		expect(tallyCalls(calls, 'write')).toEqual({ calls: 1, keys: 100, rows: 0 })
		expect(calls).toHaveLength(2)
		expect(value).toEqual([...rows.map(() => true), false])
		expect((await users.get('u7'))?.name).toBe('Renamed')
	})
})

describe('Table — batch write abort signal (`.claude/rules/patterns.md` § Batch operations)', () => {
	it('throws ABORTED and applies nothing when the signal is already fired before a batch set', async () => {
		const users = userTable()
		const controller = new AbortController()
		controller.abort('too slow')
		await expect(
			users.set(
				[
					{ id: 'u1', name: 'Ada', age: 36 },
					{ id: 'u2', name: 'Bo', age: 41 },
				],
				{ signal: controller.signal },
			),
		).rejects.toMatchObject({ code: 'ABORTED' })
		expect(await users.keys()).toEqual([])
	})

	it('throws ABORTED on a single-row write with an already-fired signal', async () => {
		const users = userTable()
		const controller = new AbortController()
		controller.abort('too slow')
		await expect(users.set(createUserRow(), { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
		})
		expect(await users.keys()).toEqual([])
	})

	it('rejects promptly when readiness synchronously aborts before listener registration', async () => {
		const memory = createInMemoryDriver()
		const controller = new AbortController()
		const release = Promise.withResolvers<void>()
		const reason = new Error('open aborted the caller')
		const driver = createInMemoryAdapter(memory, {
			async open(schema) {
				controller.abort(reason)
				await release.promise
				await memory.open(schema)
			},
		})
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const users = db.table('users')
		await expect(users.set(createUserRow(), { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
			context: { reason },
		})
		release.resolve()
		await db.open()
		expect(await users.keys()).toEqual([])
	})

	it('applies every row of a batch whose signal aborts after the driver commits', async () => {
		const users = userTable()
		const controller = new AbortController()
		// The `write` events fire after the one driver call commits the batch, so an abort
		// there finds every row applied.
		users.emitter.on('write', () => controller.abort('stop after commit'))
		const keys = await users.set(
			[
				{ id: 'u1', name: 'Ada', age: 36 },
				{ id: 'u2', name: 'Bo', age: 41 },
			],
			{ signal: controller.signal },
		)
		expect(keys).toEqual(['u1', 'u2'])
		expect(await users.keys()).toEqual(['u1', 'u2'])
	})
})

describe('Table — coercion and validation', () => {
	it('coerces a coercible row through the contract on write', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape(), age: integerShape() } },
		})
		const users = db.table('users')
		// `set` coerces through `contract.parse` before storage — the same coercion the
		// contract applies to an untyped row (a numeric string `'36'` becomes `36`).
		expect(users.contract.parse({ id: 'u1', name: 'Ada', age: '36' })).toEqual({
			id: 'u1',
			name: 'Ada',
			age: 36,
		})
		// A type-valid write then round-trips as the stored number.
		await users.set(createUserRow())
		expect(await users.get('u1')).toEqual(createUserRow())
	})

	it('throws VALIDATION on a row the contract parser rejects', async () => {
		const users = userTable()
		// NaN is a `number` to the type system but the integer contract rejects it.
		await expect(users.set({ id: 'u1', name: 'Ada', age: Number.NaN })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
	})

	it('throws VALIDATION when a leaf refinement (string min) fails', async () => {
		const users = userTable()
		// '' is a string by type but violates the name `min: 1` refinement; the
		// contract parser now enforces refinements, so `parse` alone returns
		// `undefined` here (no separate guard re-check) → VALIDATION.
		await expect(users.set({ id: 'u1', name: '', age: 36 })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
	})

	it('reports only bounded contract faults and never the rejected row payload', async () => {
		const users = userTable()
		const events = createRecorders<TableEventMap, 'write'>(users.emitter, ['write'])
		const error = await users
			.set({ id: 'u1', name: 'payload-secret', age: Number.NaN })
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')

		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({
			table: 'users',
			faults: [{ reason: 'type', path: ['age'], expected: 'integer', received: 'NaN' }],
		})
		expect(error.message).not.toContain('payload-secret')
		expect(JSON.stringify(error.context)).not.toContain('payload-secret')
		expect(JSON.stringify(error)).not.toContain('payload-secret')
		expect(events.write.count).toBe(0)
	})

	it.each(['add', 'set'] as const)(
		'refuses an undeclared column on %s with its extra fault and writes nothing',
		async (method) => {
			const users = userTable()
			const row = { ...createUserRow(), nickname: 'Ace' }
			const error = await users[method](row).catch((caught: unknown) => caught)
			if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
			expect(error.code).toBe('VALIDATION')
			expect(error.context).toEqual({
				table: 'users',
				faults: [{ reason: 'extra', path: ['nickname'] }],
			})
			expect(error.message).toContain('users')
			expect(error.message).toContain('nickname')
			expect(await users.keys()).toEqual([])
		},
	)

	it.each([
		['an undeclared key', { id: 'u1', name: 'Ada', age: 36, ['k'.repeat(10_000)]: 'Ace' }],
		['a received value', { id: 'u1', name: 'Ada', age: 'x'.repeat(10_000) }],
	])('caps the message rendering of %s', async (_label, row) => {
		const users = createConstrainedUsersDatabase().db.table('users')
		const error = await users.add(row).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		const listed = error.context?.faults
		const faults = isArray(listed) ? listed.filter(isAuditFault) : []
		if (faults.length === 0) throw new Error('Expected a fault')
		const head = "Row failed the 'users' contract"
		expect(error.message).toBe(
			`${head}: ${describeFaults(faults, users.contract.schema, { limit: FAULT_TEXT_LIMIT - head.length - 2 })}`,
		)
		expect(error.message).toContain('…')
		expect(error.message.length).toBeLessThanOrEqual(FAULT_TEXT_LIMIT)
	})

	it('refuses an undeclared column on update and keeps the stored row', async () => {
		const users = userTable()
		await users.set(createUserRow())
		const changes = { age: 37, nickname: 'Ace' }
		const error = await users.update('u1', changes).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({
			table: 'users',
			faults: [{ reason: 'extra', path: ['nickname'] }],
		})
		expect(await users.get('u1')).toEqual(createUserRow())
	})

	it('refuses a row that omits a required column with its missing fault', async () => {
		const users = createConstrainedUsersDatabase().db.table('users')
		const error = await users.add({ id: 'u1', name: 'Ada' }).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({
			table: 'users',
			faults: [{ reason: 'missing', path: ['age'], expected: 'integer' }],
		})
		expect(await users.keys()).toEqual([])
	})

	it('refuses a numeric string for an integer column and stores nothing', async () => {
		const users = createConstrainedUsersDatabase().db.table('users')
		await users.set({ id: 'u1', name: 'Ada', age: 36 })
		const stored = await users.get('u1')
		const row = { id: 'u1', name: 'Ada', age: '41' }
		const failures = [
			await users.add({ ...row, id: 'u2' }).catch((caught: unknown) => caught),
			await users.set(row).catch((caught: unknown) => caught),
			await users.update('u1', { age: '41' }).catch((caught: unknown) => caught),
		]
		for (const error of failures) {
			if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
			expect(error.code).toBe('VALIDATION')
			expect(error.message).toContain('age: type; expected integer; received "41"')
			expect(error.context?.faults).toEqual([
				{ reason: 'type', path: ['age'], expected: 'integer', received: '"41"' },
			])
		}
		expect(await users.get('u1')).toEqual(stored)
		expect(await users.has('u2')).toBe(false)
	})

	it('names every fault of a row with two faults in the message', async () => {
		const users = createConstrainedUsersDatabase().db.table('users')
		const error = await users
			.add({ id: 'u1', name: 7, age: '41' })
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.message).toContain('name: type')
		expect(error.message).toContain('age: type; expected integer; received "41"')
		expect(error.context?.faults).toHaveLength(2)
	})

	it.each(['add', 'update'] as const)(
		'refuses a declared optional column written as undefined on %s',
		async (method) => {
			const db: DatabaseInterface = createDatabase({
				driver: createInMemoryDriver(),
				tables: { notes: { id: stringShape(), note: stringShape() } },
			})
			const notes = db.table('notes')
			await notes.set({ id: 'n1', note: 'kept' })
			const error = await (
				method === 'add'
					? notes.add({ id: 'n2', note: undefined })
					: notes.update('n1', { note: undefined })
			).catch((caught: unknown) => caught)
			if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
			expect(error.code).toBe('VALIDATION')
			expect(error.message).toContain('note: type; expected string; received undefined')
			expect(await notes.get('n1')).toEqual({ id: 'n1', note: 'kept' })
		},
	)

	it('generates a key for a row whose primary is undefined', async () => {
		const db: DatabaseInterface = createDatabase({
			driver: createInMemoryDriver(),
			tables: { notes: { id: optionalShape(stringShape()), note: stringShape() } },
		})
		const notes = db.table('notes')
		const key = await notes.add({ id: undefined, note: 'kept' })
		expect(typeof key).toBe('string')
		expect(await notes.get(key)).toEqual({ id: key, note: 'kept' })
	})

	it('refuses a row with a symbol key', async () => {
		const users = createConstrainedUsersDatabase().db.table('users')
		const row = { id: 'u1', name: 'Ada', age: 36, [Symbol('tag')]: 1 }
		const error = await users.add(row).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.message).toContain(
			'value: extra; symbol key Symbol(tag) is not declared, remove it',
		)
		expect(await users.keys()).toEqual([])
	})

	it('refuses a mistyped row of a table named with FAULT_TEXT_LIMIT characters', async () => {
		const name = 'n'.repeat(FAULT_TEXT_LIMIT)
		const db: DatabaseInterface = createDatabase({
			driver: createInMemoryDriver(),
			tables: { [name]: { id: stringShape(), age: integerShape() } },
		})
		const error = await db
			.table(name)
			.add({ id: 'u1', age: '41' })
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(isContractError(error)).toBe(false)
	})

	it('raises DRIVER naming one fault for a stored row with a repairable leaf', async () => {
		const driver = createInMemoryDriver()
		const db = createDatabase({
			driver,
			tables: { users: { id: stringShape(), age: integerShape() } },
		})
		const users = db.table('users')
		await db.open()
		await driver.write('users', 'a', { id: 'a', age: '41' })
		const error = await users.get('a').catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('DRIVER')
		expect(error.message).toContain('age: type; expected integer; received "41"')
		expect(error.context?.faults).toHaveLength(1)
	})

	it('admits any nested JSON inside a raw column through insert and update', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { memos: { id: stringShape(), snapshot: rawShape({}) } },
		})
		const memos = db.table('memos')
		const first = { turns: [{ role: 'user', text: 'Hello', meta: null }], tags: ['draft', null] }
		await memos.add({ id: 'm1', snapshot: first })
		expect(await memos.get('m1')).toEqual({ id: 'm1', snapshot: first })
		const second = {
			summary: { topics: [{ name: 'billing', weight: 2 }], owner: null },
			flag: true,
		}
		expect(await memos.update('m1', { snapshot: second })).toBe(true)
		expect(await memos.get('m1')).toEqual({ id: 'm1', snapshot: second })
	})

	it('refuses an undeclared top-level column beside a raw column', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { memos: { id: stringShape(), snapshot: rawShape({}) } },
		})
		const memos = db.table('memos')
		const row = { id: 'm1', snapshot: { turns: [] }, label: 'draft' }
		const error = await memos.add(row).catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({
			table: 'memos',
			faults: [{ reason: 'extra', path: ['label'] }],
		})
		expect(await memos.keys()).toEqual([])
	})

	it('refuses a lossy repair and writes nothing', async () => {
		const users = createConstrainedUsersDatabase().db.table('users')
		const error = await users
			.add({ id: 'u1', name: 'Ada', age: '036' })
			.catch((caught: unknown) => caught)
		if (!isDatabaseError(error)) throw new Error('Expected a DatabaseError')
		expect(error.code).toBe('VALIDATION')
		expect(error.context).toEqual({
			table: 'users',
			faults: [{ reason: 'type', path: ['age'], expected: 'integer', received: '"036"' }],
		})
		expect(await users.keys()).toEqual([])
	})
})

describe('Table — records / count / aggregate (engine path)', () => {
	// A plain InMemoryDriver has no native hooks, so these all exercise the core
	// engine running over `scan` (applyQuery / matchesQuery / computeAggregate).
	it('records honors conditions, order, and paging through the engine', async () => {
		const users = await createSeededUsersTable()
		const all = await users.records()
		expect(all).toHaveLength(3)
		const filtered = await users.records({
			conditions: [{ column: 'age', operator: 'above', values: [25], connector: 'and' }],
			order: [{ column: 'age', direction: 'descending' }],
		})
		expect(filtered.map((row) => row.id)).toEqual(['u2', 'u1'])
		const paged = await users.records({
			order: [{ column: 'age', direction: 'ascending' }],
			offset: 1,
			limit: 1,
		})
		expect(paged.map((row) => row.id)).toEqual(['u1']) // ages 22,36,41 → offset 1 → 36
	})

	it('defaults an omitted condition connector to and across records, count, scan, and fluent queries', async () => {
		const users = await createSeededUsersTable()
		const input: QueryInput = {
			conditions: [
				{ column: 'age', operator: 'above', values: [25] },
				{ column: 'name', operator: 'equals', values: ['Ada'] },
			],
		}
		expect((await users.records(input)).map((row) => row.id)).toEqual(['u1'])
		expect(await users.count(input)).toBe(1)
		expect((await collect(users.scan(input))).map((row) => row.id)).toEqual(['u1'])
		expect(
			(
				await users
					.query()
					.condition({ column: 'age', operator: 'above', values: [25] })
					.condition({ column: 'name', operator: 'equals', values: ['Ada'] })
					.collect()
			).map((row) => row.id),
		).toEqual(['u1'])
	})

	it('refuses invalid paging at every table read boundary through the door, naming the table', async () => {
		const users = await createSeededUsersTable()
		const limit = { code: 'VALIDATION', context: { table: 'users', faults: [{ path: ['limit'] }] } }
		const offset = {
			code: 'VALIDATION',
			context: { table: 'users', faults: [{ path: ['offset'] }] },
		}
		await expect(users.records({ limit: -1 })).rejects.toMatchObject(limit)
		await expect(users.count({ offset: 1.5 })).rejects.toMatchObject(offset)
		await expect(users.aggregate('sum', 'age', { limit: Number.NaN })).rejects.toMatchObject(limit)
		const scan = users.scan({ offset: Number.POSITIVE_INFINITY })
		await expect(collect(scan)).rejects.toMatchObject(offset)
	})

	it('accepts zero paging while count and aggregate retain unpaged semantics', async () => {
		const users = await createSeededUsersTable()
		expect(await users.records({ limit: 0 })).toEqual([])
		expect(await collect(users.scan({ limit: 0 }))).toEqual([])
		expect(await users.count({ limit: 0, offset: 0 })).toBe(3)
		expect(await users.aggregate('sum', 'age', { limit: 0, offset: 0 })).toBe(99)
	})

	it('`count` returns the matching total over the engine', async () => {
		const users = await createSeededUsersTable()
		expect(await users.count()).toBe(3)
		expect(
			await users.count({
				conditions: [{ column: 'age', operator: 'above', values: [30], connector: 'and' }],
			}),
		).toBe(2)
	})

	it('raises DRIVER for a returned stored row that fails the contract, and counts it', async () => {
		const driver = createInMemoryDriver()
		const db = createDatabase({
			driver,
			tables: {
				users: {
					id: stringShape(),
					name: stringShape({ min: 1 }),
					age: integerShape(),
				},
			},
		})
		const users = db.table('users')
		await db.open()
		await driver.write('users', 'a', { id: 'a', name: '', age: 1 })
		await driver.write('users', 'b', { id: 'b', name: 'Valid', age: 2 })

		const failure = await captureFailure(() => users.records({ limit: 1 }))
		if (!isDatabaseError(failure)) throw new Error('Expected a DatabaseError')
		expect(failure.code).toBe('DRIVER')
		expect(failure.context).toMatchObject({ table: 'users', key: 'a' })
		expect(failure.context?.faults).toHaveLength(1)
		await expect(collect(users.scan({ limit: 1 }))).rejects.toMatchObject({ code: 'DRIVER' })
		await expect(users.get('a')).rejects.toMatchObject({ code: 'DRIVER' })
		expect(await users.records({ offset: 1 })).toEqual([{ id: 'b', name: 'Valid', age: 2 }])
		expect(await users.count()).toBe(2)
	})

	it('`aggregate` computes over the matched (not paged) rows', async () => {
		const users = await createSeededUsersTable()
		expect(await users.aggregate('sum', 'age')).toBe(99)
		expect(await users.aggregate('maximum', 'age')).toBe(41)
		expect(await users.aggregate('minimum', 'age')).toBe(22)
		expect(
			await users.aggregate('average', 'age', {
				conditions: [{ column: 'age', operator: 'above', values: [30], connector: 'and' }],
			}),
		).toBe(38.5) // (36 + 41) / 2
	})

	it('`aggregate` returns undefined over an empty set', async () => {
		const users = await createSeededUsersTable()
		expect(
			await users.aggregate('sum', 'age', {
				conditions: [{ column: 'age', operator: 'above', values: [100], connector: 'and' }],
			}),
		).toBeUndefined()
	})
})

describe('Table — the residual pass holds only its answer', () => {
	it('pages a residual order holding only offset + limit rows', async () => {
		const users = await seeded(createRewritingDriver('age', 99, new Set(['u3', 'u1'])))
		const page = await users.records({
			order: [{ column: 'age', direction: 'descending' }],
			offset: 1,
			limit: 1,
		})
		expect(page.map((row) => row.id)).toEqual(['u1'])
	})

	it('folds a residual aggregate as each row streams', async () => {
		const users = await seeded(createRewritingDriver('age', 1000))
		expect(await users.aggregate('sum', 'age')).toBe(117)
		expect(await users.aggregate('maximum', 'age')).toBe(41)
	})
})

describe('Table — scan (lazy streaming)', () => {
	it('yields all rows in driver key-order (order is ignored)', async () => {
		const users = await createSeededUsersTable()
		const rows = await collect(users.scan())
		expect(rows.map((row) => row.id)).toEqual(['u1', 'u2', 'u3'])
	})

	it('applies input conditions lazily', async () => {
		const users = await createSeededUsersTable()
		const rows = await collect(
			users.scan({
				conditions: [{ column: 'age', operator: 'above', values: [30], connector: 'and' }],
			}),
		)
		expect(rows.map((row) => row.id).sort()).toEqual(['u1', 'u2'])
	})

	it('applies offset and limit through lazy counting', async () => {
		const users = await createSeededUsersTable()
		const rows = await collect(users.scan({ offset: 1, limit: 1 }))
		expect(rows.map((row) => row.id)).toEqual(['u2'])
	})

	it('yields from the start on a fresh call even after an earlier consumer broke early', async () => {
		const users = await createSeededUsersTable()
		const first: string[] = []
		for await (const row of users.scan()) {
			first.push(row.id)
			break
		}
		expect(first).toEqual(['u1'])
		const second: string[] = []
		for await (const row of users.scan()) second.push(row.id)
		expect(second).toEqual(['u1', 'u2', 'u3'])
	})

	it('aborts mid-iteration once the signal fires', async () => {
		const users = await createSeededUsersTable()
		const controller = new AbortController()
		const seen: string[] = []
		const error = await captureFailure(async () => {
			for await (const row of users.scan(undefined, { signal: controller.signal })) {
				seen.push(row.id)
				controller.abort('aborted')
			}
		})
		expect(seen).toEqual(['u1'])
		expect(isDatabaseError(error)).toBe(true)
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('ABORTED')
	})

	it('records / count / aggregate throw ABORTED when the signal is already fired', async () => {
		const users = await createSeededUsersTable()
		const controller = new AbortController()
		controller.abort('too slow')
		await expect(users.records(undefined, { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
		})
		await expect(users.count(undefined, { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
		})
		await expect(
			users.aggregate('sum', 'age', undefined, { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'ABORTED' })
	})

	it('streams the native side of a plan and runs only the residual', async () => {
		const streamCalls: QueryInput[] = []
		const memory = createInMemoryDriver()
		const driver = createInMemoryAdapter(memory, {
			plan(_table, input) {
				const [first, ...rest] = input.conditions ?? []
				return {
					native: first === undefined ? {} : { conditions: [first] },
					residual: {
						...(rest.length > 0 ? { conditions: rest } : {}),
						...(input.limit === undefined ? {} : { limit: input.limit }),
						...(input.offset === undefined ? {} : { offset: input.offset }),
					},
				}
			},
			async records(table, input) {
				return applyQuery(await collect(memory.scan(table)), input)
			},
			async *stream(table, input) {
				streamCalls.push(input)
				for (const row of applyQuery(await collect(memory.scan(table)), input)) yield row
			},
		})
		const users = createDatabase({ driver, tables: HOOK_TABLES }).table('users')
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
			{ id: 'u3', name: 'Cy', age: 50 },
			{ id: 'u4', name: 'Di', age: 12 },
		])
		const above: Condition = { column: 'age', operator: 'above', values: [20], connector: 'and' }
		const named: Condition = { column: 'name', operator: 'not', values: ['Bo'], connector: 'and' }
		const rows = await collect(users.scan({ conditions: [above, named], offset: 1, limit: 1 }))
		expect(rows.map((row) => row.id)).toEqual(['u3'])
		expect(streamCalls).toEqual([{ conditions: [above] }])
	})
})

describe('Table — query / cursor accessors', () => {
	it('returns a fluent QueryInterface bound to the table from query', async () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: {
				users: { id: stringShape(), name: stringShape(), role: literalShape(['admin', 'member']) },
			},
		})
		const users = db.table('users')
		await users.set([
			{ id: 'u1', name: 'Ada', role: 'admin' },
			{ id: 'u2', name: 'Bo', role: 'member' },
		])
		const query = users.query()
		expect(typeof query.condition).toBe('function')
		expect(
			(
				await query
					.condition({ column: 'role', operator: 'equals', values: ['member'], connector: 'and' })
					.collect()
			).map((row) => row.id),
		).toEqual(['u2'])
	})

	it('`cursor()` returns a CursorInterface positioned at the first row', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		const cursor = await users.cursor()
		expect(cursor.index).toBe(0)
		expect(cursor.done).toBe(false)
		expect(cursor.value?.id).toBe('u1')
		cursor.close()
	})
})

// ── Native ↔ engine dispatch (folded in from the former nativeHooks.test.ts) ──
//
// When a driver implements the optional `records` / `aggregate` hooks,
// `Table` PREFERS them over the scan engine; with a plain `createInMemoryDriver` it
// FALLS BACK to the engine. `createRecordingDriver` (tests/setup.ts) is a real
// Memory-backed driver that stores rows yet short-circuits the two
// hooks to recognizable sentinels and records what it was handed.

describe('Table — native hook dispatch', () => {
	it('records prefers the driver hook over the scan engine', async () => {
		const { driver, recordsCalls } = createRecordingDriver()
		const users = createDatabase({ driver, tables: HOOK_TABLES }).table('users')
		// A real stored row that differs from the sentinel — a scan WOULD surface it.
		await users.set({ id: 'stored', name: 'Stored', age: 30 })

		const result = await users.records({
			conditions: [{ column: 'age', operator: 'above', values: [100], connector: 'and' }],
		})

		// The native sentinel came back, not the stored row → the hook was preferred.
		expect(result).toEqual([RECORDING_ROW])
		// And it received the FULL input (records must honor filter + order + page).
		expect(recordsCalls).toHaveLength(1)
		const [input] = recordsCalls
		if (input === undefined) throw new Error('Expected one recorded input')
		expect(input.conditions).toHaveLength(1)
	})

	it('`count` uses the native count aggregate and ignores paging', async () => {
		const { driver, aggregateCalls, recordsCalls } = createRecordingDriver()
		const users = createDatabase({ driver, tables: HOOK_TABLES }).table('users')
		await users.set({ id: 'stored', name: 'Stored', age: 30 })

		const total = await users.count({
			conditions: [{ column: 'age', operator: 'above', values: [0], connector: 'and' }],
			limit: 1,
			offset: 5,
		})

		expect(total).toBe(RECORDING_AGGREGATE)
		expect(aggregateCalls).toEqual([
			{
				operation: 'count',
				column: 'id',
				input: {
					conditions: [{ column: 'age', operator: 'above', values: [0], connector: 'and' }],
				},
			},
		])
		expect(recordsCalls).toHaveLength(0)
	})

	it('`aggregate` prefers the native aggregate hook (conditions only) over records and the scan', async () => {
		const { driver, aggregateCalls, recordsCalls } = createRecordingDriver()
		const users = createDatabase({ driver, tables: HOOK_TABLES }).table('users')
		await users.set({ id: 'stored', name: 'Stored', age: 30 })
		// The native aggregate sentinel comes back, not a sum over the stored row (30)
		// nor over the records sentinel (7) → the aggregate hook was preferred.
		expect(
			await users.aggregate('sum', 'age', {
				conditions: [{ column: 'age', operator: 'above', values: [0], connector: 'and' }],
				limit: 1,
				offset: 5,
			}),
		).toBe(RECORDING_AGGREGATE)
		// It received the operation, column, and conditions only — paging is irrelevant.
		expect(aggregateCalls).toHaveLength(1)
		expect(aggregateCalls[0]).toEqual({
			operation: 'sum',
			column: 'age',
			input: {
				conditions: [{ column: 'age', operator: 'above', values: [0], connector: 'and' }],
			},
		})
		// The records hook was NOT consulted — the aggregate hook short-circuited first.
		expect(recordsCalls).toHaveLength(0)
	})

	it('treats a present aggregate hook resolving to undefined as handled (no fallback)', async () => {
		// `aggregate` legitimately returns undefined (a sum over zero rows), so Table
		// must decide the hook ran by its PRESENCE, not by the resolved value — else a
		// real undefined would wrongly trigger the records/scan fallback.
		const { driver, aggregateCalls, recordsCalls } = createRecordingDriver(true)
		const users = createDatabase({ driver, tables: HOOK_TABLES }).table('users')
		await users.set({ id: 'stored', name: 'Stored', age: 30 })
		expect(await users.aggregate('sum', 'age')).toBeUndefined()
		// The hook ran (recorded once) and the records fallback did NOT.
		expect(aggregateCalls).toHaveLength(1)
		expect(recordsCalls).toHaveLength(0)
	})

	it('falls back to the engine when the driver has no hooks', async () => {
		const users = createDatabase({ driver: createInMemoryDriver(), tables: HOOK_TABLES }).table(
			'users',
		)
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		// Engine-computed over the real scan — not any sentinel.
		expect(
			(await users.records({ order: [{ column: 'age', direction: 'descending' }] })).map(
				(row) => row.id,
			),
		).toEqual(['u2', 'u1'])
		expect(
			await users.count({
				conditions: [{ column: 'age', operator: 'above', values: [40], connector: 'and' }],
			}),
		).toBe(1)
		expect(await users.aggregate('sum', 'age')).toBe(77)
	})
})

// ── Emitter — the PUSH observation surface ───────────────────────────────────
//
// `.claude/rules/patterns.md` § Stateful emitters owns this pattern.
// Alongside the database-level lifecycle, each Table exposes a typed `emitter`
// (`TableEventMap`) carrying its per-row mutation moments — `write` (set / add / update),
// `remove`, `clear` — for fire-and-forget observers (cache invalidation, sync). Events
// carry the affected KEY only (no value payload). Every event is emitted directly; the
// emitter isolates a listener throw (it can never escape into a write or its transaction —
// `.claude/rules/patterns.md` § Listener isolation), and every emit sits AFTER the driver
// write / delete / clear completes. A Table
// receives the Database's shared `error` handler, so a listener throw is reported without
// escaping. These pin: each event fires with the right key;
// `set` / `add` / `update` all emit one `write`; a no-op delete / update emits nothing; and
// the emit-safety guarantee — a throwing observer cannot corrupt the written state.

// The TableEventMap event names recorded across the emitter tests — fed to the shipped
// `createRecorders` (`.claude/rules/tests.md` § Shared test infrastructure: the per-event
// wiring lives in `@orkestrel/test`; this file
// keeps only the names its scenarios observe). The list carries its own exact union rather
// than `keyof TableEventMap`, because a name in the type argument that the array omits reads
// `undefined` at runtime under a non-optional recorder type.

describe('Table — emitter (push observation surface)', () => {
	it('emits one write carrying the key for each of set, add, and update', async () => {
		const users = userTable()
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		await users.set(createUserRow()) // set → write
		await users.add({ id: 'u2', name: 'Bo', age: 41 }) // add → write
		await users.update('u1', { age: 37 }) // update → write
		expect(events.write.calls).toEqual([['u1'], ['u2'], ['u1']])
		expect(events.remove.count).toBe(0)
	})

	it('fires remove on a real delete; a delete of an absent key emits nothing', async () => {
		const users = userTable()
		await users.set(createUserRow())
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		expect(await users.remove('u1')).toBe(true)
		expect(await users.remove('missing')).toBe(false) // no row → no event
		expect(events.remove.calls).toEqual([['u1']])
	})

	it('emits no write for a no-op update on an absent key', async () => {
		const users = userTable()
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		expect(await users.update('missing', { age: 1 })).toBe(false)
		expect(events.write.count).toBe(0)
	})

	it('fires clear when the table is emptied', async () => {
		const users = userTable()
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		await users.clear()
		expect(events.clear.calls).toEqual([[]])
	})

	it('fires one write per row in order for a batch write', async () => {
		const users = userTable()
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		await users.set([
			{ id: 'u1', name: 'Ada', age: 36 },
			{ id: 'u2', name: 'Bo', age: 41 },
		])
		expect(events.write.calls).toEqual([['u1'], ['u2']])
		// A batch remove fires one remove per actually-removed key (a miss emits nothing).
		await users.remove(['u1', 'missing', 'u2'])
		expect(events.remove.calls).toEqual([['u1'], ['u2']])
	})

	it('emits no write on a VALIDATION failure (the row never reaches the driver)', async () => {
		const users = userTable()
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		await expect(users.set({ id: 'u1', name: '', age: 36 })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
		expect(events.write.count).toBe(0)
	})

	it('emits no success event and leaves state unchanged on aborted point mutations', async () => {
		const users = userTable()
		await users.set(createUserRow())
		const events = createRecorders<TableEventMap, TableEvent>(users.emitter, TABLE_EVENTS)
		const controller = new AbortController()
		controller.abort('stop')
		await expect(
			users.add({ id: 'u2', name: 'Bo', age: 41 }, { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'ABORTED' })
		await expect(
			users.update('u1', { age: 99 }, { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'ABORTED' })
		await expect(users.remove('u1', { signal: controller.signal })).rejects.toMatchObject({
			code: 'ABORTED',
		})
		expect(events.write.count).toBe(0)
		expect(events.remove.count).toBe(0)
		expect(await users.get('u1')).toEqual(createUserRow())
		expect(await users.get('u2')).toBeUndefined()
	})

	it('isolates a throwing write listener without corrupting the written row', async () => {
		const users = userTable()
		users.emitter.on('write', () => {
			throw new Error('write observer blew up')
		})
		// The write still lands despite the throwing observer. This database was created without
		// an `error` handler, so the table emitter swallows the isolated throw.
		const key = await users.set(createUserRow())
		expect(key).toBe('u1')
		// THE LOAD-BEARING ASSERTION: the row is intact.
		expect(await users.get('u1')).toEqual(createUserRow())
		// A subsequent write still works after the throw.
		await users.set({ id: 'u2', name: 'Bo', age: 41 })
		expect(await users.count()).toBe(2)
	})

	it('isolates a second throwing listener so the write still lands', async () => {
		const users = userTable()
		users.emitter.on('write', () => {
			throw new Error('write listener blew up')
		})
		// The write STILL lands — the throw never escaped.
		await users.set(createUserRow())
		expect((await users.get('u1'))?.name).toBe('Ada')
	})

	it('routes root, imported, and transaction table listener throws to the shared handler', async () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
			error: errors.handler,
		})
		const imported = db.import({ logs: { id: stringShape(), message: stringShape() } })
		const users = db.table('users')
		users.emitter.on('write', () => {
			throw new Error('root listener failed')
		})
		await users.set({ id: 'u1', name: 'Ada' })

		const logs = imported.table('logs')
		logs.emitter.on('write', () => {
			throw new Error('imported listener failed')
		})
		await logs.set({ id: 'l1', message: 'opened' })

		await db.transaction(async (transaction) => {
			const scoped = transaction.table('users')
			scoped.emitter.on('write', () => {
				throw new Error('transaction listener failed')
			})
			await scoped.set({ id: 'u2', name: 'Bo' })
		})

		expect(errors.calls).toEqual([
			[expect.any(Error), 'write'],
			[expect.any(Error), 'write'],
			[expect.any(Error), 'write'],
		])
		expect(await users.keys()).toEqual(['u1', 'u2'])
		expect(await logs.get('l1')).toEqual({ id: 'l1', message: 'opened' })
	})

	it('registers the hooks of the `on` option on a root and a transaction handle', async () => {
		const root = createRecorder<[key: Key]>()
		const scoped = createRecorder<[key: Key]>()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users', { on: { write: root.handler, remove: root.handler } })
		await users.set({ id: 'u1', name: 'Ada' })
		await users.remove('u1')
		await db.transaction(async (transaction) => {
			await transaction
				.table('users', { on: { write: scoped.handler } })
				.set({ id: 'u2', name: 'Bo' })
		})
		expect(root.calls).toEqual([['u1'], ['u1']])
		expect(scoped.calls).toEqual([['u2']])
		expect(db.table('users').emitter.count()).toBe(0)
	})

	it('runs no operation after the database closes, so a hook registered before close receives nothing after it', async () => {
		const writes = createRecorder<[key: Key]>()
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
		})
		const users = db.table('users', { on: { write: writes.handler } })
		await users.set({ id: 'u1', name: 'Ada' })
		await db.close()
		await expect(users.set({ id: 'u2', name: 'Bo' })).rejects.toMatchObject({ code: 'CLOSED' })
		await expect(users.clear()).rejects.toMatchObject({ code: 'CLOSED' })
		expect(writes.calls).toEqual([['u1']])
	})

	it('routes a listener throw to the handle `error` option instead of the database handler', async () => {
		const shared = createRecorder<readonly [error: unknown, event: string]>()
		const own = createRecorder<readonly [error: unknown, event: string]>()
		const failure = new Error('write listener failed')
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { users: { id: stringShape(), name: stringShape() } },
			error: shared.handler,
		})
		const users = db.table('users', { error: own.handler })
		users.emitter.on('write', () => {
			throw failure
		})
		await users.set({ id: 'u1', name: 'Ada' })
		expect(own.calls).toEqual([[failure, 'write']])
		expect(shared.count).toBe(0)
		expect(await users.get('u1')).toEqual({ id: 'u1', name: 'Ada' })
	})

	it('wires initial write listeners through the table handle from createDatabase', async () => {
		// `db.table(name)` returns a fresh handle each call; subscribe on the held handle (the
		// documented practice) and operate on that same handle — observation is per-handle.
		const users = userTable()
		const write = createRecorder<[key: Key]>()
		users.emitter.on('write', write.handler)
		await users.set(createUserRow())
		expect(write.calls).toEqual([['u1']])
	})
})

describe('Table — the query door', () => {
	// A query carries only its conditions and, to `collect`, its order, so a case reaches the
	// door through a query when its fault sits in a list the query passes on.
	it.for(
		REFUSED_READS.flatMap((testCase) => {
			const [list] = isArray(testCase.fault.path) ? testCase.fault.path : []
			return DOOR_PATHS.filter(
				(candidate) =>
					!candidate.name.startsWith('query') ||
					list === 'conditions' ||
					(list === 'order' && candidate.name === 'query collect'),
			).map((path) => ({ testCase, path, pathName: path.name, name: testCase.name }))
		}),
	)('refuses $name through $pathName with no driver call', async ({ testCase, path }) => {
		const { recorder, table } = await createDoorTable()
		const { value: error, calls } = await recorder.measure(() =>
			path.run(table, testCase.input).then(
				() => undefined,
				(caught: unknown) => caught,
			),
		)
		expect(calls).toEqual([])
		expect(isDatabaseError(error) ? error.code : error).toBe('VALIDATION')
		expect(error).toMatchObject({
			context: {
				table: 'items',
				faults:
					testCase.second === undefined ? [testCase.fault] : [testCase.fault, testCase.second],
				...(testCase.column === undefined ? {} : { column: testCase.column }),
				...(testCase.operator === undefined ? {} : { operator: testCase.operator }),
			},
		})
	})

	it('names the table, the column, its storage, the operator, and the expected class', async () => {
		const { table } = await createDoorTable()
		const error = await table
			.count({ conditions: [{ column: 'n', operator: 'equals', values: ['5'], connector: 'and' }] })
			.catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(Error)
		const message = error instanceof Error ? error.message : ''
		expect(message).toContain(`Query failed the 'items' columns at 'n' (integer) under 'equals'`)
		expect(message).toContain('conditions.0.values.0: type; expected number; received "5"')
		expect(message).toContain('(declared columns: id text, n integer, label text, flag boolean')
		expect(message).toContain(
			'note text optional, tag text nullable, meta json nullable, mode json',
		)
	})

	it('names the operator candidates of an unknown operator', async () => {
		const { table } = await createDoorTable()
		const error = await Reflect.apply(table.records, table, [
			{ conditions: [{ column: 'label', operator: 'similar', values: ['x'], connector: 'and' }] },
		]).catch((caught: unknown) => caught)
		expect(error instanceof Error ? error.message : '').toContain(
			`Query failed the 'items' query contract: conditions.0: variant`,
		)
		expect(error instanceof Error ? error.message : '').toContain('"absent", "present", "equals"')
	})

	it('bounds the refusal message to the contract fault text limit beside its header', async () => {
		const { table } = await createDoorTable()
		const error = await Reflect.apply(table.records, table, [
			{
				conditions: Array.from({ length: FAULT_LIMIT }, () => ({
					column: 'label',
					operator: 'similar',
					values: ['x'],
					connector: 'and',
				})),
			},
		]).catch((caught: unknown) => caught)
		const message = error instanceof Error ? error.message : ''
		const header = message.slice(0, message.indexOf(': ') + 2)
		expect(header).toBe(`Query failed the 'items' query contract: `)
		const faults =
			isDatabaseError(error) && isArray(error.context?.faults) ? error.context.faults : []
		const unbounded = faults
			.filter(isAuditFault)
			.map((fault) => describeFaultLine(fault, queryInputContract.schema))
			.join('\n')
		expect(unbounded.length).toBeGreaterThan(FAULT_TEXT_LIMIT)
		expect(message.length).toBeLessThanOrEqual(header.length + FAULT_TEXT_LIMIT)
	})

	it('admits one copy of an aggregate and computes from it, whatever the caller changes afterward', async () => {
		const gate = new ScanGate()
		const memory = createInMemoryDriver()
		const ledger = createDatabase({
			driver: createInMemoryAdapter(memory, { scan: (name) => gate.scan(memory.scan(name)) }),
			tables: { ledger: { id: stringShape(), meta: jsonShape() } },
		}).table('ledger')
		await ledger.set([
			{ id: 'a', meta: { cost: 2, price: 10 } },
			{ id: 'b', meta: { cost: 3, price: 20 } },
		])
		const column = ['meta', 'cost']
		const direct = ledger.aggregate('sum', column)
		const filtered = ledger
			.query()
			.filter(() => true)
			.aggregate('sum', column)
		await gate.started
		column[1] = 'price'
		gate.release()
		expect([await direct, await filtered]).toEqual([5, 5])
	})

	it('admits the conditions and the aggregate of a filtered query in one refusal', async () => {
		const { recorder, table } = await createDoorTable()
		const { value, calls } = await recorder.measure(() =>
			table
				.query()
				.condition({ column: 'n', operator: 'equals', values: ['5'], connector: 'and' })
				.filter(() => true)
				.aggregate('sum', 'nn')
				.catch((caught: unknown) => caught),
		)
		expect(calls).toEqual([])
		expect(value).toMatchObject({
			code: 'VALIDATION',
			context: {
				table: 'items',
				faults: [
					{ path: ['conditions', '0', 'values', '0'], expected: 'number' },
					{ path: ['aggregate', 'column'], received: '"nn"' },
				],
			},
		})
	})

	it('lists every fault of a read in one refusal, bounded by the contract fault limit', async () => {
		const { table } = await createDoorTable()
		const twice = await table
			.records({
				conditions: [
					{ column: 'n', operator: 'equals', values: ['5'], connector: 'and' },
					{ column: 'label', operator: 'equals', values: [5], connector: 'or' },
				],
				order: [{ column: 'nn', direction: 'ascending' }],
			})
			.catch((caught: unknown) => caught)
		expect(twice).toMatchObject({
			context: {
				faults: [
					{ path: ['conditions', '0', 'values', '0'] },
					{ path: ['conditions', '1', 'values', '0'] },
					{ path: ['order', '0', 'column'] },
				],
			},
		})
		const wide = await table
			.records({
				conditions: [
					{
						column: 'n',
						operator: 'any',
						values: Array.from({ length: FAULT_LIMIT + 10 }, (_, index) => `${index}`),
						connector: 'and',
					},
				],
			})
			.catch((caught: unknown) => caught)
		expect(
			isDatabaseError(wide) && isArray(wide.context?.faults) ? wide.context.faults : [],
		).toHaveLength(FAULT_LIMIT)
	})

	it('refuses an undeclared aggregate column with no driver call', async () => {
		const { recorder, table } = await createDoorTable()
		const { value, calls } = await recorder.measure(() =>
			table.aggregate('sum', 'nn').catch((caught: unknown) => caught),
		)
		expect(calls).toEqual([])
		expect(value).toMatchObject({
			code: 'VALIDATION',
			context: {
				faults: [{ path: ['aggregate', 'column'], expected: 'literal', received: '"nn"' }],
			},
		})
	})

	it('refuses a read whose list throws on access with the contract cause', async () => {
		const { table } = await createDoorTable()
		const hostile = Object.defineProperty({}, 'conditions', {
			enumerable: true,
			get: () => {
				throw new Error('unreadable')
			},
		})
		const error = await Reflect.apply(table.records, table, [hostile]).catch(
			(caught: unknown) => caught,
		)
		expect(error).toMatchObject({ code: 'VALIDATION', context: { table: 'items' } })
		const cause: unknown = isDatabaseError(error) ? error.context?.cause : undefined
		expect(isContractError(cause)).toBe(true)
		const thrown: unknown = cause instanceof Error ? cause.cause : undefined
		expect(thrown instanceof Error ? thrown.message : thrown).toBe('unreadable')
	})

	it('refuses an unknown aggregate operation and a missing or malformed column, never computing', async () => {
		const { recorder, table } = await createDoorTable()
		for (const { operation, column, faults } of REFUSED_AGGREGATES) {
			const { value, calls } = await recorder.measure(() =>
				Reflect.apply(table.aggregate, table, [operation, column]).catch(
					(caught: unknown) => caught,
				),
			)
			expect(calls).toEqual([])
			expect(value).toMatchObject({ code: 'VALIDATION', context: { table: 'items', faults } })
		}
	})

	it('admits the aggregate column of a filtered query before it reads a row', async () => {
		const { recorder, table } = await createDoorTable()
		const { value, calls } = await recorder.measure(() =>
			table
				.query()
				.filter(() => true)
				.aggregate('sum', 'nn')
				.catch((caught: unknown) => caught),
		)
		expect(calls).toEqual([])
		expect(value).toMatchObject({
			code: 'VALIDATION',
			context: { table: 'items', faults: [{ path: ['aggregate', 'column'], received: '"nn"' }] },
		})
		expect(
			await table
				.query()
				.filter(() => true)
				.aggregate('sum', 'n'),
		).toBe(12)
	})

	it('carries the faults of both passes in one refusal', async () => {
		const { table } = await createDoorTable()
		const error = await Reflect.apply(table.records, table, [
			{
				conditions: [
					{ column: 'label', operator: 'similar', values: ['x'], connector: 'and' },
					{ column: 'n', operator: 'equals', values: ['5'], connector: 'and' },
				],
				limit: -2,
			},
		]).catch((caught: unknown) => caught)
		expect(error).toMatchObject({
			code: 'VALIDATION',
			context: {
				table: 'items',
				column: 'n',
				faults: [
					{ reason: 'variant', path: ['conditions', '0'] },
					{ reason: 'constraint', path: ['limit'] },
					{ reason: 'type', path: ['conditions', '1', 'values', '0'], expected: 'number' },
				],
			},
		})
		expect(isDatabaseError(error) ? error.context?.operator : 'none').toBeUndefined()
		expect(error instanceof Error ? error.message : '').toContain(
			`Query failed the 'items' query contract and columns at 'n' (integer) (declared columns: id text,`,
		)
	})

	it('reads only the admitted copy, so a condition added to a live query after the door is ignored', async () => {
		const gate = new ScanGate()
		const memory = createInMemoryDriver()
		const people = createDatabase({
			driver: createInMemoryAdapter(memory, { scan: (name) => gate.scan(memory.scan(name)) }),
			tables: { people: { id: stringShape(), age: integerShape() } },
		}).table('people')
		await people.set([
			{ id: 'p1', age: 36 },
			{ id: 'p2', age: 7 },
		])
		const query = people
			.query()
			.condition({ column: 'age', operator: 'from', values: [18], connector: 'and' })
		const pending = query.collect()
		await gate.started
		query.condition({ column: 'age', operator: 'above', values: [100], connector: 'and' })
		gate.release()
		expect((await pending).map((row) => row.id)).toEqual(['p1'])
	})

	it('refuses a null read on every read path', async () => {
		const { recorder, table } = await createDoorTable()
		const { value, calls } = await recorder.measure(() =>
			Reflect.apply(table.count, table, [null]).catch((caught: unknown) => caught),
		)
		expect(calls).toEqual([])
		expect(value).toMatchObject({ code: 'VALIDATION', context: { table: 'items' } })
	})

	it.for(ADMITTED_READS)('admits $name', async (testCase) => {
		const { table } = await createDoorTable()
		expect((await table.records(testCase.input)).map((row) => row.id)).toEqual(testCase.ids)
		expect(await table.count({ conditions: testCase.input.conditions ?? [] })).toBe(
			testCase.input.limit === undefined ? testCase.ids.length : 1,
		)
	})
})

describe('Table — ill-formed text', () => {
	it('refuses a lone surrogate in a written text value, writing no row of the batch', async () => {
		const { recorder, table } = await createDoorTable()
		const { value, calls } = await recorder.measure(() =>
			table
				.set([
					{ id: 'c', n: 1, label: 'fine', flag: true, tag: null, meta: {}, mode: 'a' },
					{ id: 'd', n: 2, label: 'a\uD800b', flag: true, tag: null, meta: {}, mode: 'a' },
				])
				.catch((caught: unknown) => caught),
		)
		expect(calls).toEqual([])
		expect(value).toMatchObject({
			code: 'VALIDATION',
			context: { table: 'items', column: 'label' },
		})
		expect(value instanceof Error ? value.message : '').not.toContain('a\uD800b')
		expect(await table.has(['c', 'd'])).toEqual([false, false])
	})

	it('refuses a lone surrogate in an update and in a nullable text column', async () => {
		const { table } = await createDoorTable()
		await expect(table.update('a', { tag: '\uDC00' })).rejects.toMatchObject({
			code: 'VALIDATION',
			context: { table: 'items', column: 'tag' },
		})
		expect((await table.get('a'))?.tag).toBeNull()
	})

	it.for(ILL_FORMED_KEYS)(
		'refuses a lone surrogate in a key through $name with no driver call',
		async ({ run }) => {
			const { recorder, table } = await createDoorTable()
			const { value, calls } = await recorder.measure(() =>
				run(table).catch((caught: unknown) => caught),
			)
			expect(calls).toEqual([])
			expect(value).toMatchObject({ code: 'VALIDATION', context: { table: 'items', column: 'id' } })
		},
	)

	it('admits a well-formed surrogate pair and round-trips a lone surrogate in a json cell', async () => {
		const { table } = await createDoorTable()
		const row: DoorRow = {
			id: '\uD83D\uDE00',
			n: 1,
			label: '\uD83D\uDE00',
			flag: true,
			tag: null,
			meta: { text: 'a\uD800b' },
			mode: 'a',
		}
		await table.set(row)
		expect(await table.get('\uD83D\uDE00')).toEqual(row)
		expect(
			await table.count({
				conditions: [
					{ column: 'label', operator: 'equals', values: ['\uD83D\uDE00'], connector: 'and' },
				],
			}),
		).toBe(1)
	})
})

describe('Table — ill-formed text on the Memory driver', () => {
	it('refuses a lone surrogate before the driver, and round-trips one in a json cell', async () => {
		const { recorder, table } = await createDoorTable()
		expect(await readIllFormedText(table, recorder)).toMatchObject(ILL_FORMED_RESULT)
	})
})
