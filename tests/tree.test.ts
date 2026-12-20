import type { TLACase } from '@orkestrel/test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tla from 'tla'
import {
	appendMatrixConflict,
	dropMatrixRow,
	filterMatrixDistinct,
	renderTLAFindings,
	replaceMatrixOutcome,
	resolveRoot,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { listTLASpecs, readTLASpec, scanTLA, scanTLACitations } from '@orkestrel/test/server'
import { describe, expect, it } from 'vitest'
import {
	collectCursorMatrixCases,
	collectDatabaseMatrixCases,
	CURSOR_EVENTS,
	CURSOR_MATRIX_OPTIONS,
	CURSOR_MORE,
	CURSOR_SCOPES,
	CURSOR_SPOKEN,
	CURSOR_STATES,
	DATABASE_DRIVERS,
	DATABASE_KINDS,
	DATABASE_LIFECYCLE_EVENTS,
	DATABASE_MATRIX_OPTIONS,
	DATABASE_SPOKEN,
	DATABASE_STATES,
	executeCursorLifecycleScenarios,
	executeDatabaseLifecycleScenarios,
	loadCursorMatrix,
	loadDatabaseMatrix,
	runCursorMatrixSubject,
	runDatabaseMatrixSubject,
	TLA_CASES,
} from './setupServer.js'

const TLA_DIRECTORY = join(import.meta.dirname, 'fixtures', 'tla')
const PACKAGE_ROOT = fileURLToPath(resolveRoot(import.meta))

describe('decision matrices — database lifecycle and cross-driver parity', () => {
	it('passes structural soundness, transition completeness, catalog coverage, dead-row, and spoken checks', () => {
		const matrix = loadDatabaseMatrix()
		expect(scanMatrix(matrix)).toEqual([])
		expect(scanMatrixTransitions(matrix, DATABASE_MATRIX_OPTIONS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'from', DATABASE_STATES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'event', DATABASE_LIFECYCLE_EVENTS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'driver', DATABASE_DRIVERS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'kind', DATABASE_KINDS)).toEqual([])
		expect(scanMatrixSpoken(matrix, DATABASE_SPOKEN)).toEqual([])
	})

	it('proves real implementation parity and row reachability across all 144 driver combinations', async () => {
		const matrix = loadDatabaseMatrix()
		const observed = await collectDatabaseMatrixCases()
		expect(observed).toHaveLength(144)
		const distinct = filterMatrixDistinct(observed)
		expect(scanMatrixCases(matrix, distinct, 'ruled')).toEqual([])
		expect(
			scanMatrixIdle(
				matrix,
				distinct.map((entry) => entry.subject),
				'ruled',
			),
		).toEqual([])
	})

	it.for(DATABASE_DRIVERS)(
		'executes representative Database StateScenarios through executeScenarios on %s',
		async (driver) => {
			await expect(executeDatabaseLifecycleScenarios(driver)).resolves.toBeUndefined()
		},
	)
})

describe('decision matrices — cursor and scope admission lifecycle', () => {
	it('passes structural soundness, transition completeness, catalog coverage, and spoken checks', () => {
		const matrix = loadCursorMatrix()
		expect(scanMatrix(matrix)).toEqual([])
		expect(scanMatrixTransitions(matrix, CURSOR_MATRIX_OPTIONS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'from', CURSOR_STATES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'event', CURSOR_EVENTS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'scope', CURSOR_SCOPES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'more', CURSOR_MORE)).toEqual([])
		expect(scanMatrixSpoken(matrix, CURSOR_SPOKEN)).toEqual([])
	})

	it('proves real Cursor implementation parity and row reachability across all 64 scope combinations', async () => {
		const matrix = loadCursorMatrix()
		const observed = await collectCursorMatrixCases()
		expect(observed).toHaveLength(64)
		const distinct = filterMatrixDistinct(observed)
		expect(scanMatrixCases(matrix, distinct, 'ruled')).toEqual([])
		expect(
			scanMatrixIdle(
				matrix,
				distinct.map((entry) => entry.subject),
				'ruled',
			),
		).toEqual([])
	})

	it('executes representative Cursor StateScenarios through executeScenarios', async () => {
		await expect(executeCursorLifecycleScenarios()).resolves.toBeUndefined()
	})
})

describe('decision matrices — planted negative controls', () => {
	it('rejects a dropped transition row, a conflicting row, and a wrong outcome in database.md', async () => {
		const matrix = loadDatabaseMatrix()
		expect(
			scanMatrixTransitions(dropMatrixRow(matrix, 'database-1'), DATABASE_MATRIX_OPTIONS).length,
		).toBeGreaterThan(0)

		const conflicted = replaceMatrixOutcome(
			appendMatrixConflict(matrix, 'database-1', 'to', 'failed', 'database-99'),
			'database-99',
			'error',
			'migration',
		)
		expect(scanMatrixTransitions(conflicted, DATABASE_MATRIX_OPTIONS).length).toBeGreaterThan(0)

		const sample = await runDatabaseMatrixSubject('idle', 'open', 'memory', 'ok')
		const falsified = replaceMatrixOutcome(matrix, 'database-1', 'to', 'closed')
		expect(scanMatrixCases(falsified, [sample], 'ruled').length).toBeGreaterThan(0)
	})

	it('rejects unlisted catalog entries, dead rows, and ungrounded spoken claims', async () => {
		const dbMatrix = loadDatabaseMatrix()
		const cursorMatrix = loadCursorMatrix()
		expect(scanMatrixUnlisted(dbMatrix, 'driver', [...DATABASE_DRIVERS, 'indexeddb'])).toEqual([
			{
				id: 'indexeddb',
				rule: 'column',
				detail: 'no row names it as a driver',
			},
		])

		const closedCase = await runCursorMatrixSubject('closed', 'next', 'active', 'no')
		expect(scanMatrixIdle(cursorMatrix, [closedCase.subject], 'ruled').length).toBeGreaterThan(0)

		expect(
			scanMatrixSpoken(dbMatrix, [...DATABASE_SPOKEN, [/\bcleanly\b/iu, ['missingAxis']]]).length,
		).toBeGreaterThan(0)
	})
})

describe('TLA-ts concurrency models', () => {
	it('lists every tracked TLA-ts specification 1:1 with TLA_CASES', () => {
		const names = TLA_CASES.map((entry: TLACase) => entry.name)
		expect(listTLASpecs(TLA_DIRECTORY)).toStrictEqual(
			names.toSorted((left, right) => left.localeCompare(right, 'en')),
		)
	})

	it.for(TLA_CASES)(
		'verifies $name TLA-ts model and negative controls',
		{ timeout: 60_000 },
		async (entry) => {
			const source = readTLASpec(TLA_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLACitations(PACKAGE_ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
		},
	)
})
