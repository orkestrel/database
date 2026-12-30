import type { Row } from '@src/core'
import { isString } from '@orkestrel/contract'
import type { CursorUsers as Users, UserCursor } from '../../setup.js'
import { createInMemoryDriver, isDatabaseError } from '@src/core'
import { captureError, requireValue } from '@orkestrel/test'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Cursor } from '../../../src/core/Cursor.js'
import {
	DatabaseCounter,
	DatabaseFixture,
	DatabaseSwitch,
	interceptStorage,
	seedCursorDatabase,
} from '../../setup.js'

describe('Cursor — position', () => {
	const users = new DatabaseFixture<Users>()
	beforeAll(async () => {
		users.hold((await seedCursorDatabase()).users)
	})

	it('opens positioned at the first row (index 0, not done)', async () => {
		const cursor = await users.value.cursor()
		expect(cursor.index).toBe(0)
		expect(cursor.done).toBe(false)
		expect(cursor.value?.id).toBe('u1')
	})

	it('advances forward through the key snapshot with next', async () => {
		const cursor = await users.value.cursor()
		const seen: string[] = []
		while (!cursor.done) {
			seen.push(requireValue(cursor.value).id)
			await cursor.next()
		}
		expect(seen).toEqual(['u1', 'u2', 'u3'])
	})

	it('is done with an undefined value after the last key', async () => {
		const cursor = await users.value.cursor()
		await cursor.next()
		await cursor.next()
		expect(cursor.done).toBe(false)
		await cursor.next()
		expect(cursor.done).toBe(true)
		expect(cursor.value).toBeUndefined()
	})
})

describe('Cursor — mutation', () => {
	const users = new DatabaseFixture<Users>()
	afterEach(() => users.clear())
	beforeEach(async () => {
		users.hold((await seedCursorDatabase()).users)
	})

	it('updates the row at the current position in place', async () => {
		const cursor = await users.value.cursor()
		await cursor.update({ role: 'member' })
		expect(cursor.value?.role).toBe('member')
		expect(cursor.value?.id).toBe('u1')
		expect((await users.value.get('u1'))?.role).toBe('member')
	})

	it('rejects changing the current row primary without moving or mutating it', async () => {
		const cursor = await users.value.cursor()
		await expect(cursor.update({ id: 'u9', role: 'member' })).rejects.toMatchObject({
			code: 'VALIDATION',
		})
		expect(cursor.value?.id).toBe('u1')
		expect((await users.value.get('u1'))?.role).toBe('admin')
		expect(await users.value.get('u9')).toBeUndefined()
	})

	it('removes the row at the current position and clears the value', async () => {
		const cursor = await users.value.cursor()
		await cursor.remove()
		expect(cursor.value).toBeUndefined()
		expect(await users.value.has('u1')).toBe(false)
		expect(await users.value.count()).toBe(2)
	})

	it('iterates, removing some and updating others in one pass', async () => {
		const cursor = await users.value.cursor()
		const visited = new DatabaseCounter()
		while (!cursor.done) {
			visited.next()
			const current = requireValue(cursor.value)
			await (current.age < 18 ? cursor.remove() : cursor.update({ role: 'member' }))
			await cursor.next()
		}
		expect(visited.count).toBe(3)
		expect(await users.value.has('u2')).toBe(false)
		expect((await users.value.get('u1'))?.role).toBe('member')
		expect(await users.value.count()).toBe(2)
	})
})

describe('Cursor — serialization and lifetime', () => {
	it('invokes the runner synchronously once per promise operation, including after close', async () => {
		const runs = new DatabaseCounter()
		const reads = new DatabaseCounter()
		const cursor = new Cursor<Row>([], {
			read: async () => {
				reads.next()
				return undefined
			},
			update: async () => false,
			remove: async () => false,
			track: (operation) => {
				runs.next()
				return operation()
			},
		})
		cursor.close()
		expect(runs.count).toBe(0)
		const next = cursor.next()
		const update = cursor.update({})
		const remove = cursor.remove()
		expect(runs.count).toBe(3)
		await expect(Promise.all([next, update, remove])).resolves.toHaveLength(3)
		expect(reads.count).toBe(0)
	})

	it('serializes overlapping next calls against consecutive keys', async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const rows: Readonly<Record<string, Row>> = {
			u1: { id: 'u1' },
			u2: { id: 'u2' },
			u3: { id: 'u3' },
		}
		const reads: string[] = []
		const cursor = new Cursor<Row>(['u1', 'u2', 'u3'], {
			read: async (key) => {
				reads.push(String(key))
				if (key === 'u2') {
					entered.resolve()
					await release.promise
				}
				return rows[String(key)]
			},
			update: async () => true,
			remove: async () => true,
			track: (operation) => operation(),
		})
		await cursor.next()
		const first = cursor.next()
		const second = cursor.next()
		await entered.promise
		expect(reads).toEqual(['u1', 'u2'])
		release.resolve()
		await Promise.all([first, second])
		expect(reads).toEqual(['u1', 'u2', 'u3'])
		expect(cursor.index).toBe(2)
		expect(cursor.value).toEqual({ id: 'u3' })
	})

	it('orders overlapping next, update, and remove against the advanced row', async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const rows: Readonly<Record<string, Row>> = {
			u1: { id: 'u1', name: 'Ada' },
			u2: { id: 'u2', name: 'Bo' },
		}
		const order: string[] = []
		const cursor = new Cursor<Row>(['u1', 'u2'], {
			read: async (key) => {
				order.push(`read:${key}`)
				if (key === 'u2' && order.filter((entry) => entry === 'read:u2').length === 1) {
					entered.resolve()
					await release.promise
				}
				return rows[String(key)]
			},
			update: async (key) => {
				order.push(`update:${key}`)
				return true
			},
			remove: async (key) => {
				order.push(`remove:${key}`)
				return true
			},
			track: (operation) => operation(),
		})
		await cursor.next()
		const next = cursor.next()
		const update = cursor.update({ name: 'Updated' })
		const remove = cursor.remove()
		await entered.promise
		expect(order).toEqual(['read:u1', 'read:u2'])
		release.resolve()
		await Promise.all([next, update, remove])
		expect(order).toEqual(['read:u1', 'read:u2', 'update:u2', 'read:u2', 'remove:u2'])
		expect(cursor.index).toBe(1)
		expect(cursor.value).toBeUndefined()
	})

	it('continues queued work after a caller operation rejects', async () => {
		const reason = new Error('update failed')
		const fails = new DatabaseSwitch(true)
		const rows: Readonly<Record<string, Row>> = {
			u1: { id: 'u1' },
			u2: { id: 'u2' },
		}
		const cursor = new Cursor<Row>(['u1', 'u2'], {
			read: async (key) => rows[String(key)],
			update: async () => {
				if (fails.active) {
					fails.disable()
					throw reason
				}
				return true
			},
			remove: async () => true,
			track: (operation) => operation(),
		})
		await cursor.next()
		const rejected = cursor.update({})
		const later = cursor.next()
		await expect(rejected).rejects.toBe(reason)
		await expect(later).resolves.toBeUndefined()
		expect(cursor.value).toEqual({ id: 'u2' })
	})

	it('never publishes a value when close occurs during a dispatched read', async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const cursor = new Cursor<Row>(['u1'], {
			read: async () => {
				entered.resolve()
				await release.promise
				return { id: 'u1' }
			},
			update: async () => true,
			remove: async () => true,
			track: (operation) => operation(),
		})
		const next = cursor.next()
		await entered.promise
		cursor.close()
		release.resolve()
		await expect(next).resolves.toBeUndefined()
		expect(cursor.done).toBe(true)
		expect(cursor.value).toBeUndefined()
	})

	it('lets a dispatched update settle but skips its reread and queued remove after close', async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const reads = new DatabaseCounter()
		const updates = new DatabaseCounter()
		const removes = new DatabaseCounter()
		const cursor = new Cursor<Row>(['u1'], {
			read: async () => {
				reads.next()
				return { id: 'u1' }
			},
			update: async () => {
				updates.next()
				entered.resolve()
				await release.promise
				return true
			},
			remove: async () => {
				removes.next()
				return true
			},
			track: (operation) => operation(),
		})
		await cursor.next()
		const update = cursor.update({})
		const remove = cursor.remove()
		await entered.promise
		cursor.close()
		release.resolve()
		await expect(Promise.all([update, remove])).resolves.toHaveLength(2)
		expect(updates.count).toBe(1)
		expect(reads.count).toBe(1)
		expect(removes.count).toBe(0)
		expect(cursor.value).toBeUndefined()
	})
})

describe('Cursor — options', () => {
	it('tracks its first advance by default and leaves an initial advance to the opener', async () => {
		const tracked = new DatabaseCounter()
		const standard = new Cursor<Row>(['u1'], {
			read: async () => ({ id: 'u1' }),
			update: async () => true,
			remove: async () => true,
			track: (operation) => {
				tracked.next()
				return operation()
			},
		})
		await standard.next()
		expect(tracked.count).toBe(1)
		const initial = new Cursor<Row>(['u1'], {
			read: async () => ({ id: 'u1' }),
			update: async () => true,
			remove: async () => true,
			track: (operation) => {
				tracked.next()
				return operation()
			},
			initial: true,
		})
		await initial.next()
		expect(tracked.count).toBe(1)
		await initial.next()
		expect(tracked.count).toBe(2)
	})

	it('consumes initial synchronously across concurrent next() calls so only the first bypasses track', async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const tracked = new DatabaseCounter()
		const reads = new DatabaseCounter()
		const cursor = new Cursor<Row>(['u1', 'u2'], {
			read: async () => {
				reads.next()
				if (reads.count === 1) {
					entered.resolve()
					await release.promise
				}
				return { id: `u${reads.count}` }
			},
			update: async () => true,
			remove: async () => true,
			track: (operation) => {
				tracked.next()
				return operation()
			},
			initial: true,
		})
		const first = cursor.next()
		await entered.promise
		const second = cursor.next()
		const third = cursor.next()
		release.resolve()
		await Promise.all([first, second, third])
		expect(tracked.count).toBe(2)
	})

	it('consumes initial synchronously even when the first read rejects once or repeatedly', async () => {
		const trackedOnce = new DatabaseCounter()
		const readsOnce = new DatabaseCounter()
		const once = new Cursor<Row>(['u1', 'u2'], {
			read: async () => {
				readsOnce.next()
				if (readsOnce.count === 1) throw new Error('transient read fault')
				return { id: 'u2' }
			},
			update: async () => true,
			remove: async () => true,
			track: (operation) => {
				trackedOnce.next()
				return operation()
			},
			initial: true,
		})
		await expect(once.next()).rejects.toThrow('transient read fault')
		await once.next()
		await once.next()
		expect(trackedOnce.count).toBe(2)

		const trackedAlways = new DatabaseCounter()
		const always = new Cursor<Row>(['u1', 'u2', 'u3'], {
			read: async () => {
				throw new Error('persistent read fault')
			},
			update: async () => true,
			remove: async () => true,
			track: (operation) => {
				trackedAlways.next()
				return operation()
			},
			initial: true,
		})
		await expect(always.next()).rejects.toThrow('persistent read fault')
		await expect(always.next()).rejects.toThrow('persistent read fault')
		await expect(always.next()).rejects.toThrow('persistent read fault')
		expect(trackedAlways.count).toBe(2)
	})

	it('refuses an initial option that is no boolean as a VALIDATION error', () => {
		const error = captureError(() =>
			Reflect.construct(Cursor, [
				['u1'],
				{
					read: async () => ({ id: 'u1' }),
					update: async () => true,
					remove: async () => true,
					track: (operation: () => Promise<unknown>) => operation(),
					initial: 'yes',
				},
			]),
		)
		expect(isDatabaseError(error) ? error.code : 'not-database').toBe('VALIDATION')
		expect(isDatabaseError(error) ? error.context : undefined).toMatchObject({
			reason: 'invalid',
			path: ['initial'],
		})
	})
})

describe('Cursor — close', () => {
	it('stops iteration and ignores further mutation', async () => {
		const { users } = await seedCursorDatabase()
		const cursor = await users.cursor()
		cursor.close()
		expect(cursor.done).toBe(true)
		expect(cursor.value).toBeUndefined()
		await cursor.next()
		expect(cursor.done).toBe(true)
		await cursor.update({ role: 'guest' })
		expect((await users.get('u1'))?.role).toBe('admin')
	})
})

describe('Cursor — transaction continuations', () => {
	it('drains an unawaited next that skips a deleted snapshot key', async () => {
		const { db } = await seedCursorDatabase()
		const captured = Promise.withResolvers<UserCursor>()
		await db.transaction(async (transaction) => {
			const users = transaction.table('users')
			const cursor = await users.cursor()
			captured.resolve(cursor)
			await users.remove('u2')
			void cursor.next()
		})
		const cursor = await captured.promise
		expect(cursor.value?.id).toBe('u3')
		expect(cursor.index).toBe(2)
	})

	it('drains one unawaited update through persistence and the normalized reread', async () => {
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
				const normalized = rows.map((row) =>
					isString(row.name) ? { ...row, name: row.name.trim() } : row,
				)
				await memory.write(table, keys, normalized, options)
			},
		})
		const { db, users } = await seedCursorDatabase(driver)
		blocking.enable()
		const captured = Promise.withResolvers<UserCursor>()
		const operation = Promise.withResolvers<Promise<void>>()
		const running = db.transaction(async (transaction) => {
			const cursor = await transaction.table('users').cursor()
			captured.resolve(cursor)
			operation.resolve(cursor.update({ name: '  Updated  ' }))
		})
		await entered.promise
		await expect(users.get('u1')).rejects.toMatchObject({ code: 'CONFLICT' })
		release.resolve()
		await expect(running).resolves.toBeUndefined()
		await expect(operation.promise).resolves.toBeUndefined()
		expect((await captured.promise).value?.name).toBe('Updated')
		expect((await users.get('u1'))?.name).toBe('Updated')
	})

	it('rolls back when an unawaited cursor update fails validation', async () => {
		const { db, users } = await seedCursorDatabase()
		await expect(
			db.transaction(async (transaction) => {
				const cursor = await transaction.table('users').cursor()
				void cursor.update({ age: -1 })
			}),
		).rejects.toMatchObject({ code: 'VALIDATION' })
		expect((await users.get('u1'))?.age).toBe(36)
	})

	it('rejects retained active cursor operations after settlement', async () => {
		const { db } = await seedCursorDatabase()
		const captured = Promise.withResolvers<UserCursor>()
		await db.transaction(async (transaction) => {
			captured.resolve(await transaction.table('users').cursor())
		})
		const cursor = await captured.promise
		await expect(cursor.next()).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(cursor.update({ age: 37 })).rejects.toMatchObject({ code: 'CONFLICT' })
		await expect(cursor.remove()).rejects.toMatchObject({ code: 'CONFLICT' })
	})

	it('rejects a retained closed cursor through the settled transaction ledger', async () => {
		const { db } = await seedCursorDatabase()
		const captured = Promise.withResolvers<UserCursor>()
		await db.transaction(async (transaction) => {
			const cursor = await transaction.table('users').cursor()
			cursor.close()
			captured.resolve(cursor)
		})
		await expect((await captured.promise).next()).rejects.toMatchObject({ code: 'CONFLICT' })
	})
})
