import { createQuantileSketch, isDatabaseError, QuantileSketch } from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { buildLogStream, exactQuantile } from '../../setup.js'

describe('QuantileSketch', () => {
	it('holds <= 1% relative error across 100,000 samples over 6 orders of magnitude in < 4 KB', () => {
		const samples = buildLogStream(100_000)
		const sorted = [...samples].sort((left, right) => left - right)
		const sketch = createQuantileSketch({ relativeAccuracy: 0.01 })
		for (const value of samples) sketch.add(value)
		expect(sketch.count).toBe(100_000)
		expect(sketch.bytes).toBeLessThan(4096)
		const probs = [0.5, 0.9, 0.95, 0.99, 0.999]
		const errors = probs.map((q) => {
			const truth = exactQuantile(sorted, q)
			const estimate = sketch.quantile(q) ?? 0
			return Math.abs(estimate - truth) / truth
		})
		expect(errors.every((ratio) => ratio <= 0.01)).toBe(true)
	})

	it('merges split streams associatively within one bin and doubles count on self-merge', () => {
		const samples = buildLogStream(20_000)
		const whole = new QuantileSketch({ relativeAccuracy: 0.01 })
		const left = new QuantileSketch({ relativeAccuracy: 0.01 })
		const right = new QuantileSketch({ relativeAccuracy: 0.01 })
		for (let i = 0; i < samples.length; i += 1) {
			const sample = samples[i] ?? 0
			whole.add(sample)
			;(i % 2 === 0 ? left : right).add(sample)
		}
		left.merge(right)
		expect(left.count).toBe(whole.count)
		expect(left.min).toBe(whole.min)
		expect(left.max).toBe(whole.max)
		const gamma = 1.01 / 0.99
		const probs = [0.5, 0.9, 0.95, 0.99, 0.999]
		const withinOneBin = probs.every((q) => {
			const a = left.quantile(q) ?? 0
			const b = whole.quantile(q) ?? 0
			return Math.abs(a - b) / Math.max(a, b) <= gamma - 1 + 1e-9
		})
		expect(withinOneBin).toBe(true)
		left.merge(left)
		expect(left.count).toBe(40_000)
	})

	it('keeps empty state, signed zero, negative values, extrema, and clear()', () => {
		const sketch = createQuantileSketch()
		expect(sketch.count).toBe(0)
		expect(sketch.min).toBeUndefined()
		expect(sketch.max).toBeUndefined()
		expect(sketch.quantile(0.5)).toBeUndefined()
		for (const value of [-100, -10, -0, 0, 10, 100]) sketch.add(value)
		expect(sketch.count).toBe(6)
		expect(Object.is(sketch.min, -100)).toBe(true)
		expect(Object.is(sketch.max, 100)).toBe(true)
		expect(sketch.quantile(0)).toBe(-100)
		expect(sketch.quantile(1)).toBe(100)
		expect(sketch.quantile(0.5)).toBe(0)
		sketch.clear()
		expect(sketch.count).toBe(0)
		expect(sketch.min).toBeUndefined()
		expect(sketch.quantile(0.5)).toBeUndefined()
		const snap = sketch.snapshot()
		expect(Object.isFrozen(snap)).toBe(true)
		expect(snap.positive).toEqual([])
		expect(snap.negative).toEqual([])
	})

	it('bounds memory and preserves upper tail under low bin cap collapse', () => {
		const sketch = createQuantileSketch({ relativeAccuracy: 0.01, bins: 32 })
		for (let i = 1; i <= 5_000; i += 1) sketch.add(i)
		expect(sketch.bytes).toBeLessThanOrEqual(32 * 4 + 32)
		const p99 = sketch.quantile(0.99) ?? 0
		expect(Math.abs(p99 - 4950) / 4950).toBeLessThanOrEqual(0.02)
	})

	it('refuses invalid options, non-finite inputs, bad quantiles, and mismatched merges', () => {
		const badOptions = [
			{ relativeAccuracy: 0 },
			{ relativeAccuracy: 1 },
			{ relativeAccuracy: -0 },
			{ relativeAccuracy: Number.NaN },
			{ relativeAccuracy: Number.POSITIVE_INFINITY },
			{ bins: 1 },
			{ bins: -0 },
			{ bins: 10.5 },
			{ bins: Number.NaN },
		]
		for (const option of badOptions) {
			const error = captureError(() => createQuantileSketch(option))
			expect(isDatabaseError(error)).toBe(true)
			expect(error).toMatchObject({ code: 'VALIDATION' })
		}
		const a = createQuantileSketch({ relativeAccuracy: 0.01 })
		const b = createQuantileSketch({ relativeAccuracy: 0.05 })
		a.add(10)
		b.add(10)
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(captureError(() => a.add(bad))).toMatchObject({ code: 'VALIDATION' })
		}
		for (const badQ of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(captureError(() => a.quantile(badQ))).toMatchObject({ code: 'VALIDATION' })
		}
		expect(captureError(() => a.merge(b))).toMatchObject({ code: 'VALIDATION' })
	})
})
