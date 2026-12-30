// Traces: src/core/StorageJournal.ts:139-181
// Traces: src/core/StorageJournal.ts:202-234

interface StorageJournalClearState {
	store: 'v1' | 'v2' | 'empty'
	writePhase: 'idle' | 'reading' | 'ready' | 'done'
	prior: 'none' | 'v1' | 'empty'
	priorObservedAt: 'none' | 'empty' | 'live'
	clearPhase: 'idle' | 'capturing' | 'captured' | 'cleared'
	captured: 'none' | 'v1' | 'v2'
	restorePhase: 'idle' | 'waiting' | 'done'
	restoredValue: 'none' | 'v1' | 'v2' | 'empty'
}

const state: StorageJournalClearState = {
	store: 'v1',
	writePhase: 'idle',
	prior: 'none',
	priorObservedAt: 'none',
	clearPhase: 'idle',
	captured: 'none',
	restorePhase: 'idle',
	restoredValue: 'none',
}

export function beginWrite(): void {
	if (
		state.writePhase !== 'idle' ||
		state.clearPhase === 'cleared' ||
		state.restorePhase !== 'idle'
	) {
		return
	}
	state.writePhase = 'reading'
}

export function finishPriorRead(): void {
	if (state.writePhase !== 'reading') return
	if (state.store === 'empty') {
		state.priorObservedAt = 'empty'
		state.prior = 'empty'
		state.writePhase = 'ready'
		return
	}
	state.priorObservedAt = 'live'
	state.prior = 'v1'
	state.writePhase = 'ready'
}

export function priorReadFail(): void {
	if (state.writePhase !== 'reading') return
	state.writePhase = 'idle'
}

export function applyWrite(): void {
	if (state.writePhase !== 'ready' || state.restorePhase !== 'idle') return
	state.store = 'v2'
	state.writePhase = 'done'
}

export function captureTable(): void {
	if (state.clearPhase !== 'idle' || state.store === 'empty' || state.restorePhase !== 'idle') {
		return
	}
	state.clearPhase = 'capturing'
}

export function captureSucceed(): void {
	if (state.clearPhase !== 'capturing' || state.store === 'empty') return
	state.captured = state.store
	state.clearPhase = 'captured'
}

export function captureFail(): void {
	if (state.clearPhase !== 'capturing') return
	state.clearPhase = 'idle'
}

export function applyClear(): void {
	if (state.clearPhase !== 'captured') return
	if (state.writePhase === 'reading') return
	state.store = 'empty'
	state.clearPhase = 'cleared'
}

export function startRestoreWhileReading(): void {
	if (state.restorePhase !== 'idle' || state.writePhase !== 'reading') return
	if (state.clearPhase === 'capturing' || state.clearPhase === 'captured') return
	state.restorePhase = 'waiting'
}

export function executeRestore(): void {
	if (state.restorePhase === 'done' || state.writePhase === 'reading') return
	if (state.clearPhase === 'capturing' || state.clearPhase === 'captured') return
	if (state.restorePhase === 'idle' && state.writePhase === 'idle' && state.clearPhase === 'idle') {
		return
	}
	if (state.clearPhase === 'cleared' && state.captured !== 'none') state.store = state.captured
	if (state.prior === 'v1') state.store = 'v1'
	if (state.prior === 'empty') state.store = 'empty'
	state.restoredValue = state.store
	state.restorePhase = 'done'
}

export function priorNeverSeesPostClear(): boolean {
	return state.priorObservedAt !== 'empty'
}

export function restorePreservesPreTxRow(): boolean {
	return state.restorePhase !== 'done' || state.restoredValue === 'v1'
}
