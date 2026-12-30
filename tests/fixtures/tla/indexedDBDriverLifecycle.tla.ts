// Traces: src/browser/drivers/IndexedDBDriver.ts:143-228
// Traces: src/browser/drivers/IndexedDBDriver.ts:624-654
// Traces: src/browser/drivers/IndexedDBDriver.ts:1166-1172

interface IndexedDBDriverLifecycleState {
	epoch: 0 | 1 | 2 | 3
	open1Phase: 'idle' | 'pending' | 'connected' | 'aborted'
	open1Epoch: 0 | 1 | 2 | 3
	open2Phase: 'idle' | 'pending' | 'connected' | 'aborted'
	open2Epoch: 0 | 1 | 2 | 3
	publishedFrom: 'none' | 'open1' | 'open2'
	epochAtPublish1: 0 | 1 | 2 | 3
	closed: 'no' | 'yes'
}

const state: IndexedDBDriverLifecycleState = {
	epoch: 0,
	open1Phase: 'idle',
	open1Epoch: 0,
	open2Phase: 'idle',
	open2Epoch: 0,
	publishedFrom: 'none',
	epochAtPublish1: 0,
	closed: 'no',
}

export function startOpen1(): void {
	if (state.open1Phase !== 'idle' || state.epoch !== 0) return
	state.epoch = 1
	state.open1Epoch = 1
	state.open1Phase = 'pending'
	state.closed = 'no'
}

export function startOpen2(): void {
	if (state.open2Phase !== 'idle' || state.open1Phase !== 'pending' || state.epoch !== 1) return
	state.epoch = 2
	state.open2Epoch = 2
	state.open2Phase = 'pending'
	state.closed = 'no'
}

export function closeDriver(): void {
	if (state.closed === 'yes') return
	if (state.epoch < 3) state.epoch += 1
	state.closed = 'yes'
	state.publishedFrom = 'none'
}

export function finishOpen1(): void {
	if (state.open1Phase !== 'pending') return
	if (state.epoch !== state.open1Epoch) {
		state.open1Phase = 'aborted'
		return
	}
	state.epochAtPublish1 = state.epoch
	state.publishedFrom = 'open1'
	state.open1Phase = 'connected'
}

export function finishOpen2(): void {
	if (state.open2Phase !== 'pending') return
	if (state.epoch !== state.open2Epoch) {
		state.open2Phase = 'aborted'
		return
	}
	state.publishedFrom = 'open2'
	state.open2Phase = 'connected'
}

export function noStaleEpochPublish(): boolean {
	return state.open1Phase !== 'connected' || state.epochAtPublish1 === state.open1Epoch
}

export function noPublishWhileClosed(): boolean {
	return state.closed !== 'yes' || state.publishedFrom === 'none'
}
