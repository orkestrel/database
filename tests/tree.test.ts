import {
	filterMatrixDistinct,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	appendMatrixConflict,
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
	dropMatrixRow,
	executeCursorLifecycleScenarios,
	executeDatabaseLifecycleScenarios,
	loadCursorMatrix,
	loadDatabaseMatrix,
	replaceMatrixOutcomes,
	runCursorMatrixSubject,
	runDatabaseMatrixSubject,
} from './setupServer.js'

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

		const conflicted = appendMatrixConflict(matrix, 'database-1', 'database-99', [
			{ key: 'to', value: 'failed' },
			{ key: 'error', value: 'migration' },
		])
		expect(scanMatrixTransitions(conflicted, DATABASE_MATRIX_OPTIONS).length).toBeGreaterThan(0)

		const sample = await runDatabaseMatrixSubject('idle', 'open', 'memory', 'ok')
		const falsified = replaceMatrixOutcomes(matrix, 'database-1', [
			{ key: 'to', value: 'closed' },
			{ key: 'error', value: 'ok' },
		])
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
