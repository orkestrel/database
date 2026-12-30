// Traces: src/core/Cursor.ts:53-59

interface CursorInitialState {
	initial: 'yes' | 'no'
	c1Phase: 'idle' | 'running' | 'failed' | 'done'
	c2Phase: 'idle' | 'running' | 'done'
	initialBypasses: 0 | 1 | 2
	failedBeforeRetry: 'no' | 'yes'
	untrackedAfterFailure: 'no' | 'yes'
}

const state: CursorInitialState = {
	initial: 'yes',
	c1Phase: 'idle',
	c2Phase: 'idle',
	initialBypasses: 0,
	failedBeforeRetry: 'no',
	untrackedAfterFailure: 'no',
}

export function beginC1(): void {
	if (state.c1Phase !== 'idle') return
	if (state.initial === 'yes') {
		state.initial = 'no'
		if (state.initialBypasses < 2) state.initialBypasses += 1
		state.c1Phase = 'running'
		return
	}
	state.c1Phase = 'running'
}

export function failC1(): void {
	if (state.c1Phase !== 'running') return
	state.failedBeforeRetry = 'yes'
	state.c1Phase = 'failed'
}

export function finishC1(): void {
	if (state.c1Phase !== 'running') return
	state.c1Phase = 'done'
}

export function beginC2(): void {
	if (state.c2Phase !== 'idle') return
	const initialBefore = state.initial
	const failedBefore = state.failedBeforeRetry
	if (state.initial === 'yes') {
		state.initial = 'no'
		if (state.initialBypasses < 2) state.initialBypasses += 1
		if (failedBefore === 'yes' && initialBefore === 'yes') {
			state.untrackedAfterFailure = 'yes'
		}
	}
	state.c2Phase = 'running'
}

export function finishC2(): void {
	if (state.c2Phase !== 'running') return
	state.c2Phase = 'done'
}

export function atMostOneInitialBypass(): boolean {
	return state.initialBypasses <= 1
}

export function failedInitialStaysConsumed(): boolean {
	return state.untrackedAfterFailure === 'no'
}
