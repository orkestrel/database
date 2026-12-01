import {
	buildDistributionCases,
	checkDistributionBrowser,
	createDistributionSuite,
} from './setupDistribution.js'
import { executeNodeProbe } from '@orkestrel/test/server'
import { BRANDED_ERROR_PROBE_SOURCE } from './setupServer.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const DISTRIBUTION_SUITE = createDistributionSuite()

describe('installed package consumer', () => {
	const cases = buildDistributionCases(DISTRIBUTION_SUITE).map((row) => [row.label, row] as const)

	beforeAll(() => DISTRIBUTION_SUITE.start())

	afterAll(() => DISTRIBUTION_SUITE.destroy())

	it.for(cases)('proves the package %s', async ([, row], context) => {
		const observation = await row.observe(context)
		expect(observation.actual).toStrictEqual(observation.expected)
	})

	it('publishes what it declares to a real browser [requires a browser]', async (context) => {
		expect(await checkDistributionBrowser(DISTRIBUTION_SUITE.read(context), context)).toStrictEqual(
			[],
		)
	})

	it('recognizes branded errors across module formats and independent package copies [requires the registry]', (context) => {
		const stage = DISTRIBUTION_SUITE.read(context)
		expect(executeNodeProbe(stage.consumer, 'errors.ts', BRANDED_ERROR_PROBE_SOURCE)).toBe(
			'branded-errors',
		)
	})
})
