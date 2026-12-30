// Traces: src/core/DatabaseContext.ts:155-208
// Traces: src/core/DatabaseContext.ts:229-286
// Traces: src/core/DatabaseContext.ts:341-372
// Traces: src/core/DatabaseContext.ts:427-436

interface DatabaseContextLifecycleState {
	status: 'idle' | 'open' | 'closed'
	closing: 'idle' | 'draining' | 'done'
	secondClose: 'idle' | 'waiting' | 'done'
	secondCloseFinishedAt: 'none' | 'draining' | 'done'
	openPhase: 'idle' | 'opening' | 'opened' | 'rejected'
	openAcceptedAt: 'none' | 'idle' | 'open' | 'closed'
	reconcilePhase: 'idle' | 'checking' | 'applied' | 'aborted'
	reconcileAppliedAt: 'none' | 'idle' | 'open' | 'closed'
	txPhase: 'idle' | 'draining' | 'connecting' | 'inScope' | 'restoring' | 'committed' | 'aborted'
	txSignal: 'active' | 'aborted'
	txEnteredAt: 'none' | 'active' | 'aborted'
}

const state: DatabaseContextLifecycleState = {
	status: 'idle',
	closing: 'idle',
	secondClose: 'idle',
	secondCloseFinishedAt: 'none',
	openPhase: 'idle',
	openAcceptedAt: 'none',
	reconcilePhase: 'idle',
	reconcileAppliedAt: 'none',
	txPhase: 'idle',
	txSignal: 'active',
	txEnteredAt: 'none',
}

export function startOpen(): void {
	if (state.status !== 'idle' || state.openPhase !== 'idle') return
	state.openPhase = 'opening'
}

export function finishOpen(): void {
	if (state.openPhase !== 'opening') return
	if (state.status === 'closed') {
		state.openPhase = 'rejected'
		return
	}
	state.openAcceptedAt = state.status
	state.status = 'open'
	state.openPhase = 'opened'
	state.reconcilePhase = 'checking'
}

export function finishReconcile(): void {
	if (state.reconcilePhase !== 'checking') return
	if (state.status === 'closed') {
		state.reconcilePhase = 'aborted'
		return
	}
	state.reconcileAppliedAt = state.status
	state.reconcilePhase = 'applied'
}

export function startClose(): void {
	if (state.closing !== 'idle') return
	state.status = 'closed'
	state.closing = 'draining'
}

export function startSecondClose(): void {
	if (state.secondClose !== 'idle') return
	if (state.closing === 'draining') {
		state.secondClose = 'waiting'
		return
	}
	if (state.closing === 'done') {
		state.secondCloseFinishedAt = state.closing
		state.secondClose = 'done'
	}
}

export function finishClose(): void {
	if (state.closing !== 'draining') return
	state.closing = 'done'
	if (state.secondClose === 'waiting') {
		state.secondCloseFinishedAt = state.closing
		state.secondClose = 'done'
	}
}

export function startTx(): void {
	if (state.txPhase !== 'idle' || state.status === 'closed') return
	state.txPhase = 'draining'
}

export function abortTx(): void {
	if (state.txSignal === 'aborted') return
	state.txSignal = 'aborted'
}

export function finishDrain(): void {
	if (state.txPhase !== 'draining') return
	if (state.txSignal === 'aborted') {
		state.txPhase = 'aborted'
		return
	}
	state.txPhase = 'connecting'
}

export function finishConnect(): void {
	if (state.txPhase !== 'connecting') return
	if (state.txSignal === 'aborted') {
		state.txPhase = 'aborted'
		return
	}
	state.txEnteredAt = state.txSignal
	state.txPhase = 'inScope'
}

export function commitTx(): void {
	if (state.txPhase !== 'inScope') return
	state.txPhase = 'committed'
}

export function failScope(): void {
	if (state.txPhase !== 'inScope') return
	state.txPhase = 'restoring'
}

export function finishRestore(): void {
	if (state.txPhase !== 'restoring') return
	state.txPhase = 'aborted'
}

export function noEarlySecondClose(): boolean {
	return state.secondCloseFinishedAt !== 'draining'
}

export function noOpenAfterClose(): boolean {
	return state.openAcceptedAt !== 'closed'
}

export function noReconcileAfterClose(): boolean {
	return state.reconcileAppliedAt !== 'closed'
}

export function noTxEnterAfterAbort(): boolean {
	return state.txEnteredAt !== 'aborted'
}
