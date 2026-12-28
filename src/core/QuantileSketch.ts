import type {
	QuantileSketchInterface,
	QuantileSketchOptions,
	QuantileSketchSnapshot,
} from './types.js'
import {
	defaultOption,
	isFiniteNumber,
	isNonNegativeInteger,
	resolveOptionFields,
} from '@orkestrel/contract'
import { DEFAULT_QUANTILE_ACCURACY, DEFAULT_QUANTILE_BINS } from './constants.js'
import { DatabaseError } from './errors.js'

/**
 * Estimates streaming quantiles with guaranteed relative accuracy over bounded memory.
 *
 * @remarks
 * Implements DDSketch with split positive and negative logarithmic `Uint32Array` stores,
 * a zero bucket, lowest-rank bin collapse at `bins`, and associative merges across sketches
 * sharing the same `relativeAccuracy`.
 *
 * @throws A `VALIDATION` {@link DatabaseError} on invalid options, non-finite inputs, or incompatible merges
 *
 * @example
 * ```ts
 * const sketch = new QuantileSketch({ relativeAccuracy: 0.01 })
 * sketch.add(10)
 * sketch.add(20)
 * sketch.quantile(0.5)
 * ```
 */
export class QuantileSketch implements QuantileSketchInterface {
	readonly #relativeAccuracy: number
	readonly #bins: number
	readonly #gamma: number
	readonly #logGamma: number
	#positiveCounts = new Uint32Array(0)
	#positiveOffset = 0
	#positiveLength = 0
	#negativeCounts = new Uint32Array(0)
	#negativeOffset = 0
	#negativeLength = 0
	#zero = 0
	#count = 0
	#min: number | undefined = undefined
	#max: number | undefined = undefined

	constructor(options?: QuantileSketchOptions) {
		const resolved =
			options === undefined
				? { relativeAccuracy: DEFAULT_QUANTILE_ACCURACY, bins: DEFAULT_QUANTILE_BINS }
				: resolveOptionFields(
						options,
						{
							relativeAccuracy: defaultOption(
								(value): value is number =>
									isFiniteNumber(value) && !Object.is(value, -0) && value > 0 && value < 1,
								DEFAULT_QUANTILE_ACCURACY,
							),
							bins: defaultOption(
								(value): value is number =>
									isNonNegativeInteger(value) && !Object.is(value, -0) && value >= 2,
								DEFAULT_QUANTILE_BINS,
							),
						},
						{
							door: 'QuantileSketch',
							refuse: (fault) => {
								const path = Array.isArray(fault.path) ? fault.path.join('.') : String(fault.path)
								return new DatabaseError('VALIDATION', `Invalid QuantileSketch option at ${path}`, {
									fault,
								})
							},
						},
					)
		this.#relativeAccuracy = resolved.relativeAccuracy
		this.#bins = resolved.bins
		this.#gamma = (1 + resolved.relativeAccuracy) / (1 - resolved.relativeAccuracy)
		this.#logGamma = Math.log(this.#gamma)
	}

	get count(): number {
		return this.#count
	}

	get min(): number | undefined {
		return this.#min
	}

	get max(): number | undefined {
		return this.#max
	}

	get bytes(): number {
		return this.#positiveCounts.byteLength + this.#negativeCounts.byteLength + 32
	}

	add(value: number): void {
		if (!isFiniteNumber(value)) {
			throw new DatabaseError('VALIDATION', 'QuantileSketch observation must be a finite number', {
				value,
			})
		}
		const sample = value === 0 ? 0 : value
		this.#count += 1
		if (this.#min === undefined || sample < this.#min) this.#min = sample
		if (this.#max === undefined || sample > this.#max) this.#max = sample
		if (sample === 0) {
			this.#zero += 1
			return
		}
		const index = Math.ceil(Math.log(Math.abs(sample)) / this.#logGamma)
		this.#insertBin(sample > 0, index, 1)
	}

	quantile(q: number): number | undefined {
		if (!isFiniteNumber(q) || q < 0 || q > 1) {
			throw new DatabaseError('VALIDATION', 'Quantile target must be a finite number in [0, 1]', {
				q,
			})
		}
		if (this.#count === 0 || this.#min === undefined || this.#max === undefined) {
			return undefined
		}
		if (q === 0) return this.#min
		if (q === 1) return this.#max
		const target = q * (this.#count - 1)
		const cursor = { seen: 0 }
		for (let slot = this.#negativeLength - 1; slot >= 0; slot -= 1) {
			const bucket = this.#negativeCounts[slot] ?? 0
			if (bucket === 0) continue
			cursor.seen += bucket
			if (cursor.seen > target) {
				const raw = -(2 * Math.pow(this.#gamma, this.#negativeOffset + slot)) / (this.#gamma + 1)
				return this.#clamp(raw)
			}
		}
		if (this.#zero > 0) {
			cursor.seen += this.#zero
			if (cursor.seen > target) return this.#clamp(0)
		}
		for (let slot = 0; slot < this.#positiveLength; slot += 1) {
			const bucket = this.#positiveCounts[slot] ?? 0
			if (bucket === 0) continue
			cursor.seen += bucket
			if (cursor.seen > target) {
				const raw = (2 * Math.pow(this.#gamma, this.#positiveOffset + slot)) / (this.#gamma + 1)
				return this.#clamp(raw)
			}
		}
		return this.#max
	}

	merge(other: QuantileSketchInterface): void {
		const snap = other.snapshot()
		if (snap.relativeAccuracy !== this.#relativeAccuracy) {
			throw new DatabaseError(
				'VALIDATION',
				'Cannot merge quantile sketches with different relativeAccuracy values',
				{ expected: this.#relativeAccuracy, received: snap.relativeAccuracy },
			)
		}
		if (snap.count === 0) return
		this.#count += snap.count
		this.#zero += snap.zero
		if (snap.min !== undefined && (this.#min === undefined || snap.min < this.#min)) {
			this.#min = snap.min
		}
		if (snap.max !== undefined && (this.#max === undefined || snap.max > this.#max)) {
			this.#max = snap.max
		}
		for (let i = 0; i < snap.negative.length; i += 1) {
			const delta = snap.negative[i] ?? 0
			if (delta > 0) this.#insertBin(false, snap.negativeOffset + i, delta)
		}
		for (let i = 0; i < snap.positive.length; i += 1) {
			const delta = snap.positive[i] ?? 0
			if (delta > 0) this.#insertBin(true, snap.positiveOffset + i, delta)
		}
	}

	clear(): void {
		this.#positiveCounts = new Uint32Array(0)
		this.#positiveOffset = 0
		this.#positiveLength = 0
		this.#negativeCounts = new Uint32Array(0)
		this.#negativeOffset = 0
		this.#negativeLength = 0
		this.#zero = 0
		this.#count = 0
		this.#min = undefined
		this.#max = undefined
	}

	snapshot(): QuantileSketchSnapshot {
		return Object.freeze({
			relativeAccuracy: this.#relativeAccuracy,
			bins: this.#bins,
			count: this.#count,
			zero: this.#zero,
			min: this.#min,
			max: this.#max,
			positiveOffset: this.#positiveOffset,
			positive: Object.freeze(
				this.#positiveLength === 0
					? []
					: Array.from(this.#positiveCounts.subarray(0, this.#positiveLength)),
			),
			negativeOffset: this.#negativeOffset,
			negative: Object.freeze(
				this.#negativeLength === 0
					? []
					: Array.from(this.#negativeCounts.subarray(0, this.#negativeLength)),
			),
		})
	}

	#clamp(value: number): number {
		if (this.#min !== undefined && value < this.#min) return this.#min
		if (this.#max !== undefined && value > this.#max) return this.#max
		return value
	}

	#writeStore(
		positive: boolean,
		counts: Uint32Array<ArrayBuffer>,
		offset: number,
		length: number,
	): void {
		if (positive) {
			this.#positiveCounts = counts
			this.#positiveOffset = offset
			this.#positiveLength = length
			return
		}
		this.#negativeCounts = counts
		this.#negativeOffset = offset
		this.#negativeLength = length
	}

	#insertBin(positive: boolean, index: number, delta: number): void {
		if (delta <= 0) return
		const counts = positive ? this.#positiveCounts : this.#negativeCounts
		const offset = positive ? this.#positiveOffset : this.#negativeOffset
		const length = positive ? this.#positiveLength : this.#negativeLength
		const cap = this.#bins
		if (length === 0) {
			const buf = new Uint32Array(Math.min(cap, 16))
			buf[0] = delta
			this.#writeStore(positive, buf, index, 1)
			return
		}
		const end = offset + length - 1
		if (index >= offset && index <= end) {
			const slot = index - offset
			counts[slot] = (counts[slot] ?? 0) + delta
			return
		}
		if (index < offset) {
			const span = end - index + 1
			if (span > cap) {
				counts[0] = (counts[0] ?? 0) + delta
				return
			}
			const shift = offset - index
			if (span <= counts.length) {
				counts.copyWithin(shift, 0, length)
				counts.fill(0, 0, shift)
				counts[0] = (counts[0] ?? 0) + delta
				this.#writeStore(positive, counts, index, span)
				return
			}
			const grown = new Uint32Array(Math.min(cap, Math.max(span, counts.length * 2)))
			grown.set(counts.subarray(0, length), shift)
			grown[0] = (grown[0] ?? 0) + delta
			this.#writeStore(positive, grown, index, span)
			return
		}
		const span = index - offset + 1
		if (span <= cap) {
			const target =
				span <= counts.length
					? counts
					: new Uint32Array(Math.min(cap, Math.max(span, counts.length * 2)))
			if (target !== counts) target.set(counts.subarray(0, length), 0)
			const slot = index - offset
			target[slot] = (target[slot] ?? 0) + delta
			this.#writeStore(positive, target, offset, span)
			return
		}
		const overflow = span - cap
		if (overflow >= length) {
			let collapsed = 0
			for (let i = 0; i < length; i += 1) collapsed += counts[i] ?? 0
			const target = counts.length === cap ? counts : new Uint32Array(cap)
			target.fill(0)
			target[0] = collapsed
			target[cap - 1] = delta
			this.#writeStore(positive, target, index - cap + 1, cap)
			return
		}
		let collapsed = 0
		for (let i = 0; i <= overflow; i += 1) collapsed += counts[i] ?? 0
		const kept = length - overflow
		const target = counts.length === cap ? counts : new Uint32Array(cap)
		target.set(counts.subarray(overflow, length), 0)
		target.fill(0, kept)
		target[0] = collapsed
		target[cap - 1] = delta
		this.#writeStore(positive, target, offset + overflow, cap)
	}
}
