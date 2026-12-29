import type {
	CardinalitySketchInterface,
	CardinalitySketchOptions,
	CardinalitySketchSnapshot,
} from './types.js'
import {
	defaultOption,
	isNonNegativeInteger,
	isRecord,
	isString,
	optionalOption,
	resolveOptionFields,
} from '@orkestrel/contract'
import {
	DEFAULT_CARDINALITY_PRECISION,
	MAX_CARDINALITY_PRECISION,
	MIN_CARDINALITY_PRECISION,
} from './constants.js'
import { DatabaseError } from './errors.js'
import {
	computeCardinalityAlpha,
	hashCardinalityValue,
	isCardinalitySketchSnapshot,
} from './helpers.js'

/**
 * Estimates streaming distinct cardinality in bounded memory using HyperLogLog.
 *
 * @remarks
 * Uses a `Uint8Array` of `2^precision` byte registers with a deterministic 64-bit hash pair,
 * small-range LinearCounting, and associative element-wise max merges across sketches sharing
 * the same `precision`.
 *
 * @throws A `VALIDATION` {@link DatabaseError} on invalid options, snapshots, inputs, or merges
 *
 * @example
 * ```ts
 * const sketch = new CardinalitySketch({ precision: 12 })
 * sketch.add('row-1')
 * sketch.estimate()
 * ```
 */
export class CardinalitySketch implements CardinalitySketchInterface {
	readonly #precision: number
	readonly #registerCount: number
	readonly #alpha: number
	readonly #registers: Uint8Array
	readonly #encoder = new TextEncoder()
	#count = 0

	constructor(options?: CardinalitySketchOptions) {
		const hasExplicitPrecision =
			isRecord(options) && Object.hasOwn(options, 'precision') && options.precision !== undefined
		const resolved =
			options === undefined
				? { precision: DEFAULT_CARDINALITY_PRECISION, snapshot: undefined }
				: resolveOptionFields(
						options,
						{
							precision: defaultOption(
								(value): value is number =>
									isNonNegativeInteger(value) &&
									!Object.is(value, -0) &&
									value >= MIN_CARDINALITY_PRECISION &&
									value <= MAX_CARDINALITY_PRECISION,
								DEFAULT_CARDINALITY_PRECISION,
							),
							snapshot: optionalOption(isCardinalitySketchSnapshot),
						},
						{
							door: 'CardinalitySketch',
							refuse: (fault) => {
								const path = Array.isArray(fault.path) ? fault.path.join('.') : String(fault.path)
								return new DatabaseError(
									'VALIDATION',
									`Invalid CardinalitySketch option at ${path}`,
									{ fault },
								)
							},
						},
					)
		if (
			hasExplicitPrecision &&
			resolved.snapshot !== undefined &&
			resolved.precision !== resolved.snapshot.precision
		) {
			throw new DatabaseError(
				'VALIDATION',
				'CardinalitySketch precision does not match snapshot precision',
				{ expected: resolved.precision, received: resolved.snapshot.precision },
			)
		}
		const precision = resolved.snapshot?.precision ?? resolved.precision
		this.#precision = precision
		this.#registerCount = 2 ** precision
		this.#alpha = computeCardinalityAlpha(this.#registerCount)
		this.#registers = new Uint8Array(this.#registerCount)
		if (resolved.snapshot !== undefined) {
			this.#count = resolved.snapshot.count
			for (let index = 0; index < this.#registerCount; index += 1) {
				this.#registers[index] = resolved.snapshot.registers[index] ?? 0
			}
		}
	}

	get precision(): number {
		return this.#precision
	}

	get count(): number {
		return this.#count
	}

	get bytes(): number {
		return this.#registers.byteLength
	}

	add(value: string): void {
		if (!isString(value)) {
			throw new DatabaseError('VALIDATION', 'CardinalitySketch value must be a string', { value })
		}
		this.#count += 1
		const [hi, lo] = hashCardinalityValue(value, this.#encoder)
		const shift = 32 - this.#precision
		const bucket = hi >>> shift
		const remHi = (hi << this.#precision) >>> 0
		const leadingZeros =
			remHi !== 0 ? Math.clz32(remHi) : lo !== 0 ? shift + Math.clz32(lo) : 64 - this.#precision
		const rank = leadingZeros + 1
		const current = this.#registers[bucket] ?? 0
		if (rank > current) {
			this.#registers[bucket] = rank
		}
	}

	estimate(): number {
		if (this.#count === 0) return 0
		let harmonicSum = 0
		let zeros = 0
		for (let index = 0; index < this.#registerCount; index += 1) {
			const rank = this.#registers[index] ?? 0
			if (rank === 0) {
				zeros += 1
				harmonicSum += 1
			} else {
				harmonicSum += 2 ** -rank
			}
		}
		const raw = (this.#alpha * this.#registerCount * this.#registerCount) / harmonicSum
		if (raw <= 2.5 * this.#registerCount && zeros > 0) {
			return this.#registerCount * Math.log(this.#registerCount / zeros)
		}
		return raw
	}

	merge(other: CardinalitySketchInterface): void {
		const snap = other.snapshot()
		if (snap.precision !== this.#precision || snap.registers.length !== this.#registerCount) {
			throw new DatabaseError(
				'VALIDATION',
				'Cannot merge cardinality sketches with different precision values',
				{ expected: this.#precision, received: snap.precision },
			)
		}
		this.#count += snap.count
		for (let index = 0; index < this.#registerCount; index += 1) {
			const incoming = snap.registers[index] ?? 0
			const current = this.#registers[index] ?? 0
			if (incoming > current) {
				this.#registers[index] = incoming
			}
		}
	}

	clear(): void {
		this.#registers.fill(0)
		this.#count = 0
	}

	snapshot(): CardinalitySketchSnapshot {
		return Object.freeze({
			precision: this.#precision,
			count: this.#count,
			registers: Object.freeze(Array.from(this.#registers)),
		})
	}
}
