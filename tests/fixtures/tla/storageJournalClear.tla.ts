// Traces: src/core/StorageJournal.ts:139-181
// Traces: src/core/StorageJournal.ts:202-234

interface StorageJournalClearState {
	store: 'v1' | 'v2' | 'empty'
	writePhase: 'idle' | 'reading' | 'ready' | 'done'
	prior: 'none' | 'v1' | 'empty'
	priorObservedAt: 'none' | 'empty' | 'live'
	clearPhase: 'idle' | 'captured' | 'cleared'
	captured: 'none' | 'v1' | 'v2'
	restored: 'no' | 'yes'
	restoredValue: 'none' | 'v1' | 'v2' | 'empty'
}

const state: StorageJournalClearState = {
	store: 'v1',
	writePhase: 'idle',
	prior: 'none',
	priorObservedAt: 'none',
	clearPhase: 'idle',
	captured: 'none',
	restored: 'no',
	restoredValue: 'none',
}

export function beginWrite(): void {
	if (state.writePhase !== 'idle' || state.clearPhase === 'cleared') return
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

export function applyWrite(): void {
	if (state.writePhase !== 'ready') return
	state.store = 'v2'
	state.writePhase = 'done'
}

export function captureTable(): void {
	if (state.clearPhase !== 'idle' || state.store === 'empty') return
	state.captured = state.store
	state.clearPhase = 'captured'
}

export function applyClear(): void {
	if (state.clearPhase !== 'captured') return
	if (state.writePhase === 'reading') return
	state.store = 'empty'
	state.clearPhase = 'cleared'
}

export function executeRestore(): void {
	if (
		state.restored === 'yes' ||
		state.writePhase === 'reading' ||
		state.clearPhase === 'captured'
	) {
		return
	}
	if (state.writePhase === 'idle' && state.clearPhase === 'idle') return
	if (state.clearPhase === 'cleared' && state.captured !== 'none') state.store = state.captured
	if (state.prior === 'v1') state.store = 'v1'
	if (state.prior === 'empty') state.store = 'empty'
	state.restoredValue = state.store
	state.restored = 'yes'
}

export function priorNeverSeesPostClear(): boolean {
	return state.priorObservedAt !== 'empty'
}

export function restorePreservesPreTxRow(): boolean {
	return state.restored === 'no' || state.restoredValue === 'v1'
}
