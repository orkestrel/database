import type { TransactionScopeInterface } from './types.js'
import type { Result } from '@orkestrel/contract'
import { attempt } from '@orkestrel/contract'
import { DatabaseError } from './errors.js'
import { ScopedIterator } from './ScopedIterator.js'

/**
 * Forms the internal lifetime boundary for one database transaction callback.
 *
 * @remarks
 * Promise operations enter synchronously through {@link track}. Closing stops new
 * work while {@link drain} contains every operation already accepted, including
 * work the callback started without awaiting. {@link stream} applies the same
 * boundary to each iterator continuation without retaining an idle iterator.
 *
 * @example
 * ```ts
 * const scope = new TransactionScope()
 * await scope.track(async () => 42) // 42
 * scope.stop()
 * scope.accepting // false
 * await scope.drain()
 * ```
 */
export class TransactionScope implements TransactionScopeInterface {
	readonly #operations = new Set<Promise<unknown>>()
	#accepting = true
	#failure: Result<never> | undefined

	get accepting(): boolean {
		return this.#accepting
	}

	check(): void {
		if (!this.#accepting) {
			throw new DatabaseError('CONFLICT', 'Transaction scope has settled')
		}
	}

	track<R>(operation: () => Promise<R>): Promise<R> {
		try {
			this.check()
		} catch (error) {
			return Promise.reject(error)
		}
		const outcome = attempt(operation)
		const promise = outcome.success ? outcome.value : Promise.reject<R>(outcome.error)
		this.#operations.add(promise)
		promise.then(
			() => {
				this.#operations.delete(promise)
			},
			(error: unknown) => {
				this.#operations.delete(promise)
				this.#failure ??= { success: false, error }
			},
		)
		return promise
	}

	stream<T>(source: AsyncIterable<T>): AsyncIterable<T> {
		return new ScopedIterator(source, { admission: this, ready: () => Promise.resolve() })
	}

	stop(): void {
		this.#accepting = false
	}

	async drain(): Promise<void> {
		while (this.#operations.size > 0) {
			await Promise.allSettled(this.#operations)
		}
		if (this.#failure !== undefined && !this.#failure.success) throw this.#failure.error
	}
}
