import { createIndexedDBDatabase } from '@orkestrel/indexeddb'
import { requireValue } from '@orkestrel/test'
import { createIndexedDBDriver } from '@src/browser'
import { describe, expect, it } from 'vitest'
import {
	armVersionBump,
	BENCH_KEYS,
	BENCH_ROWS,
	BenchBatches,
	buildBenchRow,
	buildItem,
	buildItems,
	collectCursor,
	deleteDatabase,
	indexedDBDatabase,
	ITEM_INDEX_NAMES,
	memoryDatabase,
	mintDatabase,
	putIndexedDBValue,
	putTripwire,
	readCounter,
	readIndexedDBValue,
	readStoredIndexes,
	ROWS,
	runMutatingStream,
	runPagedMutationScan,
	seedBenchRecords,
	seedItems,
	sortById,
} from './setupBrowser.js'

// The browser test setup module's proof (`tests/setupBrowser.ts`). Its subject is every exported
// helper the `src:browser` suites rely on — both the host-independent builders (`mintDatabase`,
// `buildItem`, `buildItems`, `buildBenchRow`, `BenchBatches`, `sortById`) and the live Chromium
// IndexedDB helpers (`deleteDatabase`, `putIndexedDBValue`, `readIndexedDBValue`,
// `memoryDatabase`, `indexedDBDatabase`, `putTripwire`, `seedItems`, `armVersionBump`,
// `seedBenchRecords`, `collectCursor`, `runPagedMutationScan`, `runMutatingStream`,
// `readStoredIndexes`).
//
// Each expectation arrives by a route `tests/setupBrowser.ts` does not share: literal rows,
// literal index names, and set membership rather than a recomputed value.

describe('mintDatabase', () => {
	it('returns a name no earlier call returned', () => {
		const names = [mintDatabase(), mintDatabase(), mintDatabase()]
		expect(new Set(names).size).toBe(names.length)
	})

	it('numbers every name from one shared counter, whatever the prefix', () => {
		const first = readCounter(mintDatabase())
		const prefixed = readCounter(mintDatabase('database-idb-parity'))
		const last = readCounter(mintDatabase())
		expect(prefixed).toBeGreaterThan(first)
		expect(last).toBeGreaterThan(prefixed)
	})

	it('defaults its prefix to database-idb and honours a supplied one', () => {
		expect(mintDatabase()).toMatch(/^database-idb-\d+$/)
		expect(mintDatabase('corruption')).toMatch(/^corruption-\d+$/)
	})
})

describe('buildItem and buildItems', () => {
	it('builds a tag on two rows of three and a null score on each fifth', () => {
		expect([buildItem(0), buildItem(7), buildItem(10)]).toEqual([
			{ id: 'k0000', organization: 'o0', rank: 0, score: null },
			{ id: 'k0007', organization: 'o3', rank: 7, tag: 't2', score: 3.5 },
			{ id: 'k0010', organization: 'o2', rank: 10, tag: 't0', score: null },
		])
		expect(buildItems(3).map((row) => row.id)).toEqual(['k0000', 'k0001', 'k0002'])
		expect(buildItems(0)).toEqual([])
	})

	it('names the indexes of the item planner schema as the store lists them', () => {
		expect(ITEM_INDEX_NAMES).toEqual([
			'organization',
			'rank',
			'tag',
			'score',
			'active',
			'2#12:organization4:rank',
		])
	})
})

describe('buildBenchRow, BenchBatches, and BENCH_KEYS', () => {
	it('builds mixed bodies of 2000, 300, and 24 characters over 40 organizations', () => {
		expect(
			[0, 7, 8, 41].map((position) => {
				const row = buildBenchRow(position)
				return [row.id, row.organization, row.rank, row.body.length]
			}),
		).toEqual([
			['k0000000', 'o0', 0, 2000],
			['k0000007', 'o7', 7, 300],
			['k0000008', 'o8', 8, 24],
			['k0000041', 'o1', 41, 24],
		])
	})

	it('hands each batch 100 fresh rows past its start', () => {
		const batches = new BenchBatches(500)
		const first = batches.next().map((row) => row.rank)
		const second = batches.next().map((row) => row.rank)
		expect([first.length, first[0], first.at(-1), second[0], second.at(-1)]).toEqual([
			100, 500, 599, 600, 699,
		])
	})

	it('lists 100 distinct keys inside the bench table', () => {
		const keys = new Set(BENCH_KEYS)
		expect(keys.size).toBe(100)
		expect([...keys].every((key) => key.startsWith('k') && Number(key.slice(1)) < BENCH_ROWS)).toBe(
			true,
		)
	})
})

describe('putIndexedDBValue, readIndexedDBValue, deleteDatabase, and readStoredIndexes', () => {
	it('persists arbitrary values, reads stored index names, and deletes the database', async () => {
		const name = mintDatabase('database-setup-browser-raw')
		await deleteDatabase(name)
		const wrapper = createIndexedDBDatabase({
			name,
			stores: { items: { indexes: [{ name: 'tag', path: 'tag' }] } },
		})
		try {
			const native = await wrapper.connect()
			await putIndexedDBValue(native, 'items', 'raw-1', { id: 'raw-1', tag: 'alpha' })
			expect(await readIndexedDBValue(native, 'items', 'raw-1')).toEqual({
				id: 'raw-1',
				tag: 'alpha',
			})
			expect(await readIndexedDBValue(native, 'items', 'missing')).toBeUndefined()
			wrapper.close()
			expect(await readStoredIndexes(name, 'items')).toEqual(['tag'])
			await deleteDatabase(name)
			expect(await readStoredIndexes(name, 'items')).toEqual([])
		} finally {
			wrapper.close()
			await deleteDatabase(name)
		}
	})
})

describe('memoryDatabase, indexedDBDatabase, and sortById', () => {
	it('opens matching user tables across memory and IndexedDB and sorts rows by id', async () => {
		const name = mintDatabase('database-setup-browser-dbs')
		await deleteDatabase(name)
		const memory = memoryDatabase()
		const browser = indexedDBDatabase(name)
		try {
			await memory.table('users').set([...ROWS].reverse())
			await browser.table('users').set([...ROWS].reverse())
			const sortedMemory = sortById(await memory.table('users').records())
			const sortedBrowser = sortById(await browser.table('users').records())
			expect(sortedMemory.map((row) => row.id)).toEqual(ROWS.map((row) => row.id))
			expect(sortedBrowser).toEqual(sortedMemory)
		} finally {
			await memory.close()
			await browser.close()
			await deleteDatabase(name)
		}
	})
})

describe('seedItems, putTripwire, runPagedMutationScan, and runMutatingStream', () => {
	it('seeds item rows, triggers DRIVER on planted tripwires, and collects mutating scans and streams', async () => {
		const name = mintDatabase('database-setup-browser-items')
		await deleteDatabase(name)
		const driver = createIndexedDBDriver(name)
		const seededRows = buildItems(6)
		const { database, items } = await seedItems(driver, seededRows)
		try {
			const scanned = await runPagedMutationScan(items, seededRows, 3)
			expect(scanned.map((row) => row.id)).toEqual(seededRows.map((row) => row.id))
			expect(await items.get('k0003')).toMatchObject({ score: -1 })
			const stream = requireValue(driver.stream).bind(driver)
			const streamed = await runMutatingStream(stream('items', {}), async () => {
				await items.update('k0004', { tag: 'updated' })
			})
			expect(streamed).toEqual(['k0000', 'k0001', 'k0002', 'k0003', 'k0004', 'k0005'])
			await putTripwire(name, 'items', 'zz', { rank: 999 })
			await expect(driver.read('items', 'zz')).rejects.toMatchObject({ code: 'DRIVER' })
		} finally {
			await database.close()
			await deleteDatabase(name)
		}
	})
})

describe('armVersionBump', () => {
	it('releases its held connection on versionchange and bumps the database version', async () => {
		const name = mintDatabase('database-setup-browser-bump')
		await deleteDatabase(name)
		const initial = createIndexedDBDatabase({ name, version: 1, stores: {} })
		try {
			await initial.connect()
			initial.close()
			const armed = await armVersionBump(name, 4)
			const waiter = createIndexedDBDatabase({ name, version: 2, stores: {} })
			const check = createIndexedDBDatabase({ name, stores: {} })
			try {
				const opened = await waiter.connect()
				expect(opened.version).toBe(2)
				waiter.close()
				await armed.settled
				expect((await check.connect()).version).toBe(4)
			} finally {
				waiter.close()
				check.close()
			}
		} finally {
			initial.close()
			await deleteDatabase(name)
		}
	})
})

describe('seedBenchRecords and collectCursor', () => {
	it('seeds bench records with declared indexes and collects bounded cursor slices', async () => {
		const name = mintDatabase('database-setup-browser-bench')
		await deleteDatabase(name)
		await seedBenchRecords(name, 5)
		const wrapper = createIndexedDBDatabase({ name, stores: { records: {} } })
		try {
			expect(await readStoredIndexes(name, 'records')).toEqual(['organization', 'rank'])
			await wrapper.connect()
			const desc = await collectCursor(
				await wrapper.store('records').cursor({ direction: 'prev' }),
				[],
				3,
			)
			expect(desc.map((row) => row.id)).toEqual(['k0000004', 'k0000003', 'k0000002'])
			expect(await collectCursor(null, [], 3)).toEqual([])
		} finally {
			wrapper.close()
			await deleteDatabase(name)
		}
	})
})
