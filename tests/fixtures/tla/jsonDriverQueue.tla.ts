// Traces: src/server/drivers/JSONDriver.ts:258-261
// Traces: src/server/drivers/JSONDriver.ts:379-403
// Traces: src/server/drivers/JSONDriver.ts:489-493
// Traces: src/server/drivers/JSONDriver.ts:619-652

interface JSONDriverQueueState {
	chainBusy: 'no' | 'yes'
	txActive: 'no' | 'yes'
	txPhase: 'idle' | 'queued' | 'running' | 'done'
	writePhase: 'idle' | 'queued' | 'running' | 'committed' | 'aborted'
	writeSignal: 'active' | 'aborted'
	writerStartedAt: 'none' | 'no' | 'yes'
	rootDuringTx: 'none' | 'no' | 'yes'
	committedAfterAbort: 'no' | 'yes'
}

const state: JSONDriverQueueState = {
	chainBusy: 'no',
	txActive: 'no',
	txPhase: 'idle',
	writePhase: 'idle',
	writeSignal: 'active',
	writerStartedAt: 'none',
	rootDuringTx: 'none',
	committedAfterAbort: 'no',
}

export function enqueueTx(): void {
	if (state.txPhase !== 'idle') return
	state.txPhase = 'queued'
}

export function startTx(): void {
	if (state.txPhase !== 'queued') return
	if (state.chainBusy === 'yes') return
	state.writerStartedAt = state.chainBusy
	state.chainBusy = 'yes'
	state.txActive = 'yes'
	state.txPhase = 'running'
}

export function finishTx(): void {
	if (state.txPhase !== 'running') return
	state.txActive = 'no'
	state.chainBusy = 'no'
	state.txPhase = 'done'
}

export function enqueueWrite(): void {
	if (state.writePhase !== 'idle' || state.txActive === 'yes') return
	state.writePhase = 'queued'
}

export function abortWrite(): void {
	if (state.writeSignal === 'aborted' || state.writePhase !== 'queued') return
	state.writeSignal = 'aborted'
}

export function startWrite(): void {
	if (state.writePhase !== 'queued') return
	if (state.chainBusy === 'yes') return
	state.rootDuringTx = state.txActive
	if (state.writeSignal === 'aborted') {
		state.writePhase = 'aborted'
		return
	}
	state.writerStartedAt = state.chainBusy
	state.chainBusy = 'yes'
	state.writePhase = 'running'
}

export function commitWrite(): void {
	if (state.writePhase !== 'running') return
	state.committedAfterAbort = state.writeSignal === 'aborted' ? 'yes' : 'no'
	state.chainBusy = 'no'
	state.writePhase = 'committed'
}

export function noConcurrentWriters(): boolean {
	return state.writerStartedAt !== 'yes'
}

export function noRootDuringTx(): boolean {
	return state.rootDuringTx !== 'yes'
}

export function noCommitAfterPreAbort(): boolean {
	return state.committedAfterAbort === 'no'
}
