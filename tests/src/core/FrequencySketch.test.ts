import { createFrequencySketch, FrequencySketch, isDatabaseError } from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { buildZipfStream, tallyKeys } from '../../setup.js'

describe('FrequencySketch', () => {
	it('hits 100% top-10 heavy-hitter recall and exact error bounds on 100k Zipfian (s=1.2)', () => {
		const stream = buildZipfStream(100_000, 1000, 1.2)
		const exact = tallyKeys(stream)
		const trueTop10 = [...exact.entries()]
			.sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
			.slice(0, 10)
			.map((pair) => pair[0])
		const sketch = createFrequencySketch({ capacity: 64 })
		for (const key of stream) sketch.add(key)
		expect(sketch.count).toBe(100_000)
		expect(sketch.size).toBe(64)
		const estTop10 = sketch.top(10).map((entry) => entry.key)
		const recall = trueTop10.filter((key) => estTop10.includes(key)).length / 10
		expect(recall).toBe(1)
		const boundsHold = sketch.top().every((entry) => {
			const truth = exact.get(entry.key) ?? 0
			return entry.count - entry.error <= truth && truth <= entry.count
		})
		expect(boundsHold).toBe(true)
	})

	it('preserves top-10 recall and error bounds across split-stream merge and self-merge', () => {
		const stream = buildZipfStream(40_000, 500, 1.2)
		const exact = tallyKeys(stream)
		const trueTop10 = [...exact.entries()]
			.sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
			.slice(0, 10)
			.map((pair) => pair[0])
		const left = new FrequencySketch({ capacity: 64 })
		const right = new FrequencySketch({ capacity: 64 })
		for (let i = 0; i < stream.length; i += 1) {
			const key = stream[i] ?? 'k-0'
			;(i < 20_000 ? left : right).add(key)
		}
		left.merge(right)
		expect(left.count).toBe(40_000)
		const estTop10 = left.top(10).map((entry) => entry.key)
		expect(trueTop10.every((key) => estTop10.includes(key))).toBe(true)
		const boundsHold = left.top().every((entry) => {
			const truth = exact.get(entry.key) ?? 0
			return entry.count - entry.error <= truth && truth <= entry.count
		})
		expect(boundsHold).toBe(true)
		left.merge(left)
		expect(left.count).toBe(80_000)
	})

	it('supports weighted increments, deterministic ordering, top(0), and clear()', () => {
		const sketch = createFrequencySketch({ capacity: 3 })
		sketch.add('b', 5)
		sketch.add('a', 5)
		sketch.add('c', 2)
		const ranked = sketch.top()
		expect(Object.isFrozen(ranked)).toBe(true)
		expect(ranked.map((entry) => entry.key)).toEqual(['a', 'b', 'c'])
		expect(sketch.top(0)).toEqual([])
		sketch.add('d', 1)
		expect(sketch.size).toBe(3)
		expect(sketch.count).toBe(13)
		const evictCheck = sketch.top().find((entry) => entry.key === 'd')
		expect(evictCheck).toEqual({ key: 'd', count: 3, error: 2 })
		sketch.clear()
		expect(sketch.count).toBe(0)
		expect(sketch.size).toBe(0)
		expect(sketch.top()).toEqual([])
	})

	it('refuses invalid capacity, keys, weights, and limits with VALIDATION', () => {
		for (const option of [
			{ capacity: 0 },
			{ capacity: -1 },
			{ capacity: -0 },
			{ capacity: 2.5 },
			{ capacity: Number.NaN },
			{ capacity: Number.POSITIVE_INFINITY },
		]) {
			const error = captureError(() => createFrequencySketch(option))
			expect(isDatabaseError(error)).toBe(true)
			expect(error).toMatchObject({ code: 'VALIDATION' })
		}
		const sketch = createFrequencySketch({ capacity: 4 })
		for (const badWeight of [0, -1, -0, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(captureError(() => sketch.add('a', badWeight))).toMatchObject({ code: 'VALIDATION' })
		}
		expect(captureError(() => Reflect.apply(sketch.add, sketch, [123]))).toMatchObject({
			code: 'VALIDATION',
		})
		for (const badLimit of [-1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(captureError(() => sketch.top(badLimit))).toMatchObject({ code: 'VALIDATION' })
		}
	})
})
