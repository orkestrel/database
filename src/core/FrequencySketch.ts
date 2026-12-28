import type { FrequencyEntry, FrequencySketchInterface, FrequencySketchOptions } from './types.js'
import {
	defaultOption,
	isFiniteNumber,
	isNonNegativeInteger,
	isString,
	resolveOptionFields,
} from '@orkestrel/contract'
import { DEFAULT_FREQUENCY_CAPACITY } from './constants.js'
import { DatabaseError } from './errors.js'

/**
 * Tracks approximate top-k heavy hitters in bounded memory with exact additive error bounds.
 *
 * @remarks
 * Implements the Metwally et al. fixed-capacity counter replacement algorithm with deterministic
 * tie-breaking and associative merges, guaranteeing `count - error <= trueCount <= count`.
 *
 * @throws A `VALIDATION` {@link DatabaseError} on invalid options, keys, weights, or limits
 *
 * @example
 * ```ts
 * const sketch = new FrequencySketch({ capacity: 32 })
 * sketch.add('alpha')
 * sketch.add('alpha')
 * sketch.top(1)
 * ```
 */
export class FrequencySketch implements FrequencySketchInterface {
	readonly #capacity: number
	readonly #entries = new Map<string, readonly [count: number, error: number]>()
	#count = 0

	constructor(options?: FrequencySketchOptions) {
		const resolved =
			options === undefined
				? { capacity: DEFAULT_FREQUENCY_CAPACITY }
				: resolveOptionFields(
						options,
						{
							capacity: defaultOption(
								(value): value is number =>
									isNonNegativeInteger(value) && !Object.is(value, -0) && value >= 1,
								DEFAULT_FREQUENCY_CAPACITY,
							),
						},
						{
							door: 'FrequencySketch',
							refuse: (fault) => {
								const path = Array.isArray(fault.path) ? fault.path.join('.') : String(fault.path)
								return new DatabaseError(
									'VALIDATION',
									`Invalid FrequencySketch option at ${path}`,
									{
										fault,
									},
								)
							},
						},
					)
		this.#capacity = resolved.capacity
	}

	get capacity(): number {
		return this.#capacity
	}

	get count(): number {
		return this.#count
	}

	get size(): number {
		return this.#entries.size
	}

	add(key: string, weight = 1): void {
		if (!isString(key)) {
			throw new DatabaseError('VALIDATION', 'FrequencySketch key must be a string', { key })
		}
		if (!isFiniteNumber(weight) || Object.is(weight, -0) || weight <= 0) {
			throw new DatabaseError(
				'VALIDATION',
				'FrequencySketch weight must be a positive finite number',
				{ weight },
			)
		}
		this.#count += weight
		const incumbent = this.#entries.get(key)
		if (incumbent !== undefined) {
			this.#entries.set(key, [incumbent[0] + weight, incumbent[1]])
			return
		}
		if (this.#entries.size < this.#capacity) {
			this.#entries.set(key, [weight, 0])
			return
		}
		const victim = this.#pickVictim()
		this.#entries.delete(victim.key)
		this.#entries.set(key, [victim.count + weight, victim.count])
	}

	top(limit?: number): readonly FrequencyEntry[] {
		if (limit !== undefined && (!isNonNegativeInteger(limit) || Object.is(limit, -0))) {
			throw new DatabaseError(
				'VALIDATION',
				'FrequencySketch limit must be a non-negative safe integer',
				{ limit },
			)
		}
		const list: FrequencyEntry[] = []
		for (const [key, pair] of this.#entries.entries()) {
			list.push(Object.freeze({ key, count: pair[0], error: pair[1] }))
		}
		list.sort(
			(left, right) =>
				right.count - left.count ||
				left.error - right.error ||
				(left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
		)
		const cap = limit === undefined ? list.length : Math.min(limit, list.length)
		return Object.freeze(list.slice(0, cap))
	}

	merge(other: FrequencySketchInterface): void {
		const imported = other.top()
		const otherCount = other.count
		const localMin =
			this.#entries.size >= this.#capacity && this.#entries.size > 0 ? this.#minimumCount() : 0
		const otherMin =
			other.size >= other.capacity && imported.length > 0
				? imported.reduce((acc, entry) => Math.min(acc, entry.count), Number.POSITIVE_INFINITY)
				: 0
		const combined = new Map<string, readonly [count: number, error: number]>()
		for (const [key, pair] of this.#entries.entries()) {
			combined.set(key, [pair[0] + otherMin, pair[1] + otherMin])
		}
		for (const entry of imported) {
			const prior = combined.get(entry.key)
			if (prior !== undefined) {
				combined.set(entry.key, [
					prior[0] - otherMin + entry.count,
					prior[1] - otherMin + entry.error,
				])
			} else {
				combined.set(entry.key, [entry.count + localMin, entry.error + localMin])
			}
		}
		const ranked: FrequencyEntry[] = []
		for (const [key, pair] of combined.entries()) {
			ranked.push({ key, count: pair[0], error: pair[1] })
		}
		ranked.sort(
			(left, right) =>
				right.count - left.count ||
				left.error - right.error ||
				(left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
		)
		this.#entries.clear()
		const kept = Math.min(this.#capacity, ranked.length)
		for (let i = 0; i < kept; i += 1) {
			const entry = ranked[i]
			if (entry !== undefined) {
				this.#entries.set(entry.key, [entry.count, entry.error])
			}
		}
		this.#count += otherCount
	}

	clear(): void {
		this.#entries.clear()
		this.#count = 0
	}

	#pickVictim(): { readonly key: string; readonly count: number } {
		const state = { key: '', count: Number.POSITIVE_INFINITY, error: -1 }
		for (const [key, pair] of this.#entries.entries()) {
			const count = pair[0]
			const error = pair[1]
			const isLower = count < state.count
			const isTieMoreError = count === state.count && error > state.error
			const isTieKey = count === state.count && error === state.error && key > state.key
			if (isLower || isTieMoreError || isTieKey) {
				state.key = key
				state.count = count
				state.error = error
			}
		}
		return { key: state.key, count: state.count }
	}

	#minimumCount(): number {
		const state = { min: Number.POSITIVE_INFINITY }
		for (const pair of this.#entries.values()) {
			if (pair[0] < state.min) state.min = pair[0]
		}
		return state.min === Number.POSITIVE_INFINITY ? 0 : state.min
	}
}
