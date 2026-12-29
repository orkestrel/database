import { CardinalitySketch, createCardinalitySketch, isDatabaseError } from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'

describe('CardinalitySketch', () => {
	it('tracks exact Set cardinality within 3 sigma across n = 10^2..10^6 in 4,096 B (p=12)', () => {
		const sigmaLimit = 3 * (1.04 / Math.sqrt(4096))
		const smallTargets = [100, 1_000, 10_000, 100_000]
		for (const target of smallTargets) {
			const sketch = createCardinalitySketch()
			const exact = new Set<string>()
			for (let i = 0; i < target; i += 1) {
				const key = `k-${i % Math.max(1, Math.floor(target * 0.8))}`
				exact.add(key)
				sketch.add(key)
			}
			expect(sketch.precision).toBe(12)
			expect(sketch.bytes).toBe(4096)
			const relErr = Math.abs(sketch.estimate() - exact.size) / exact.size
			expect(relErr).toBeLessThanOrEqual(sigmaLimit)
		}

		const million = new CardinalitySketch({ precision: 12 })
		for (let i = 0; i < 1_000_000; i += 1) {
			million.add(`m-${i}`)
		}
		expect(million.count).toBe(1_000_000)
		expect(million.bytes).toBe(4096)
		const relErr1M = Math.abs(million.estimate() - 1_000_000) / 1_000_000
		expect(relErr1M).toBeLessThanOrEqual(sigmaLimit)
	})

	it('merges split streams associatively and commutatively with exact register parity', () => {
		const whole = createCardinalitySketch({ precision: 12 })
		const left = createCardinalitySketch({ precision: 12 })
		const right = createCardinalitySketch({ precision: 12 })
		for (let i = 0; i < 20_000; i += 1) {
			const key = `item-${i % 12_500}`
			whole.add(key)
			;(i % 2 === 0 ? left : right).add(key)
		}
		const leftFirst = createCardinalitySketch({ snapshot: left.snapshot() })
		leftFirst.merge(right)
		const rightFirst = createCardinalitySketch({ snapshot: right.snapshot() })
		rightFirst.merge(left)
		expect(leftFirst.snapshot()).toEqual(whole.snapshot())
		expect(rightFirst.snapshot()).toEqual(leftFirst.snapshot())
		expect(leftFirst.estimate()).toBe(whole.estimate())
		leftFirst.merge(leftFirst)
		expect(leftFirst.count).toBe(40_000)
		expect(leftFirst.estimate()).toBe(whole.estimate())
	})

	it('roundtrips snapshots through JSON and resets cleanly via clear()', () => {
		const sketch = createCardinalitySketch({ precision: 10 })
		expect(sketch.estimate()).toBe(0)
		expect(sketch.count).toBe(0)
		expect(sketch.bytes).toBe(1024)
		for (let i = 0; i < 2_500; i += 1) sketch.add(`doc-${i}`)
		const raw = sketch.snapshot()
		expect(Object.isFrozen(raw)).toBe(true)
		expect(Object.isFrozen(raw.registers)).toBe(true)
		const parsed: unknown = JSON.parse(JSON.stringify(raw))
		const rawRegs: unknown =
			typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'registers') : undefined
		const restoredOptions =
			typeof parsed === 'object' && parsed !== null && Array.isArray(rawRegs)
				? {
						snapshot: {
							precision: Number(Reflect.get(parsed, 'precision')),
							count: Number(Reflect.get(parsed, 'count')),
							registers: rawRegs.map((item) => Number(item)),
						},
					}
				: undefined
		const restored = createCardinalitySketch(restoredOptions)
		expect(restored.precision).toBe(sketch.precision)
		expect(restored.count).toBe(sketch.count)
		expect(restored.bytes).toBe(sketch.bytes)
		expect(restored.estimate()).toBe(sketch.estimate())
		expect(restored.snapshot()).toEqual(raw)

		sketch.clear()
		expect(sketch.count).toBe(0)
		expect(sketch.estimate()).toBe(0)
		expect(sketch.snapshot().registers.every((rank) => rank === 0)).toBe(true)
	})

	it('refuses invalid options, snapshots, non-string values, and mismatched merges with VALIDATION', () => {
		const badOptions = [
			{ precision: 3 },
			{ precision: 17 },
			{ precision: -0 },
			{ precision: 12.5 },
			{ precision: Number.NaN },
			{ precision: Number.POSITIVE_INFINITY },
		]
		for (const option of badOptions) {
			const error = captureError(() => createCardinalitySketch(option))
			expect(isDatabaseError(error)).toBe(true)
			expect(error).toMatchObject({ code: 'VALIDATION' })
		}

		const validSnap = createCardinalitySketch({ precision: 4 }).snapshot()
		expect(
			captureError(() => createCardinalitySketch({ precision: 5, snapshot: validSnap })),
		).toMatchObject({ code: 'VALIDATION' })
		expect(
			captureError(() =>
				createCardinalitySketch({
					snapshot: { precision: 4, count: -1, registers: validSnap.registers },
				}),
			),
		).toMatchObject({ code: 'VALIDATION' })
		expect(
			captureError(() =>
				createCardinalitySketch({
					snapshot: { precision: 4, count: 1, registers: [0, 0] },
				}),
			),
		).toMatchObject({ code: 'VALIDATION' })
		const badRankRegs = Array.from(validSnap.registers)
		badRankRegs[0] = 62 // exceeds 65 - 4 = 61
		expect(
			captureError(() =>
				createCardinalitySketch({
					snapshot: { precision: 4, count: 1, registers: badRankRegs },
				}),
			),
		).toMatchObject({ code: 'VALIDATION' })
		const negRankRegs = Array.from(validSnap.registers)
		negRankRegs[0] = -1
		expect(
			captureError(() =>
				createCardinalitySketch({
					snapshot: { precision: 4, count: 1, registers: negRankRegs },
				}),
			),
		).toMatchObject({ code: 'VALIDATION' })

		const a = createCardinalitySketch({ precision: 8 })
		const b = createCardinalitySketch({ precision: 10 })
		expect(captureError(() => Reflect.apply(a.add, a, [42]))).toMatchObject({
			code: 'VALIDATION',
		})
		expect(captureError(() => a.merge(b))).toMatchObject({ code: 'VALIDATION' })
	})
})
