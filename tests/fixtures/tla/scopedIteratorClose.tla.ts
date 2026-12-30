// Traces: src/core/ScopedIterator.ts:50-89

interface ScopedIteratorCloseState {
	accepting: 'yes' | 'no'
	cleaned: 'no' | 'yes'
	nextPhase: 'idle' | 'waitingReady' | 'done' | 'stopped'
	sourceNextAt: 'none' | 'open' | 'cleaned'
	returnCalls: 0 | 1 | 2
}

const state: ScopedIteratorCloseState = {
	accepting: 'yes',
	cleaned: 'no',
	nextPhase: 'idle',
	sourceNextAt: 'none',
	returnCalls: 0,
}

export function startNext(): void {
	if (state.nextPhase !== 'idle') return
	if (state.accepting === 'no') {
		if (state.cleaned === 'no') {
			state.cleaned = 'yes'
			if (state.returnCalls === 0) state.returnCalls = 1
		}
		state.nextPhase = 'stopped'
		return
	}
	state.nextPhase = 'waitingReady'
}

export function finishReady(): void {
	if (state.nextPhase !== 'waitingReady') return
	const cleanedBefore = state.cleaned
	if (state.cleaned === 'yes') {
		state.nextPhase = 'stopped'
		return
	}
	state.sourceNextAt = cleanedBefore === 'no' ? 'open' : 'cleaned'
	state.nextPhase = 'done'
}

export function callReturn(): void {
	if (state.cleaned === 'yes') return
	state.cleaned = 'yes'
	if (state.returnCalls === 0) {
		state.returnCalls = 1
	} else if (state.returnCalls === 1) {
		state.returnCalls = 2
	}
}

export function closeAdmission(): void {
	if (state.accepting === 'no') return
	state.accepting = 'no'
}

export function noSourceNextAfterClean(): boolean {
	return state.sourceNextAt !== 'cleaned'
}

export function returnAtMostOnce(): boolean {
	return state.returnCalls !== 2
}
