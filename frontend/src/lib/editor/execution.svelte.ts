import { onDestroy } from 'svelte';
import { createMutation } from '@tanstack/svelte-query';
import { Context } from 'runed';
import { getLogger } from '@logtape/logtape';
import {
    createExecutionApiV1ExecutePostMutation,
    executionEventsApiV1EventsExecutionsExecutionIdGet,
    EventType,
    ExecutionStatus,
    type ExecutionResponse,
    type ExecutionResult,
    type SseControlEvent,
} from '#lib/api/index.ts';

const log = getLogger(['integr8scode', 'editor']);

type ActiveStatus = Extract<ExecutionStatus, 'queued' | 'scheduled' | 'running'>;

export type ExecutionPhase = 'idle' | 'starting' | ActiveStatus;

const ACTIVE_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
    ExecutionStatus.QUEUED,
    ExecutionStatus.SCHEDULED,
    ExecutionStatus.RUNNING,
]);

const FAILURE_MESSAGES: Partial<Record<EventType | SseControlEvent, string>> = {
    [EventType.EXECUTION_FAILED]: 'Execution failed.',
    [EventType.EXECUTION_TIMEOUT]: 'Execution timed out.',
    [EventType.RESULT_FAILED]: 'Failed to store execution results.',
};

function isActivePhase(s: ExecutionStatus): s is ActiveStatus {
    return ACTIVE_STATUSES.has(s);
}

// The generated SSE reader yields decoded JSON (including null) without checking its shape.
function hasEventType(value: unknown): boolean {
    return typeof value === 'object' && value !== null && 'event_type' in value;
}

class ExecutionState {
    #phase = $state<Exclude<ExecutionPhase, 'starting'>>('idle');
    result = $state<ExecutionResult | null>(null);
    #streamError = $state<string | null>(null);
    #controller: AbortController | null = null;
    readonly #start = createMutation(() => createExecutionApiV1ExecutePostMutation());

    get phase(): ExecutionPhase {
        return this.#start.isPending ? 'starting' : this.#phase;
    }

    get error(): string | null {
        if (this.#streamError) return this.#streamError;
        return this.#start.error?.detail ?? null;
    }

    get isExecuting() {
        return this.phase !== 'idle';
    }

    reset() {
        this.abort();
        this.result = null;
        this.#streamError = null;
        this.#start.reset();
    }

    abort() {
        this.#controller?.abort();
        this.#controller = null;
        this.#phase = 'idle';
    }

    async execute(script: string, lang: string, langVersion: string): Promise<void> {
        this.reset();
        const controller = new AbortController();
        this.#controller = controller;

        // A failed start shows through this.error, and the query client has already toasted it
        const started = await this.#start
            .mutateAsync({ body: { script, lang, lang_version: langVersion } })
            .catch(() => null);
        if (controller.signal.aborted) return;
        try {
            if (started) await this.#follow(started, controller.signal);
        } finally {
            if (this.#controller === controller) {
                this.#controller = null;
                this.#phase = 'idle';
            }
        }
    }

    async #follow(data: ExecutionResponse, signal: AbortSignal): Promise<void> {
        this.#phase = isActivePhase(data.status) ? data.status : ExecutionStatus.QUEUED;

        const { stream } = await executionEventsApiV1EventsExecutionsExecutionIdGet({
            path: { execution_id: data.execution_id },
            signal,
            onSseError: (error) => {
                if (!signal.aborted)
                    log.warning('Event stream for execution {executionId} lost its connection: {error}', {
                        executionId: data.execution_id,
                        error,
                    });
            },
            sseMaxRetryAttempts: 3,
        });

        let terminalReceived = false;
        for await (const ev of stream) {
            if (signal.aborted) return;
            if (!hasEventType(ev)) continue;
            if (ev.status && isActivePhase(ev.status)) {
                this.#phase = ev.status;
            }

            if (ev.event_type === EventType.RESULT_STORED) {
                this.result = ev.result;
                terminalReceived = true;
                break;
            }

            const failure = FAILURE_MESSAGES[ev.event_type];
            if (failure) {
                this.result = ev.result;
                this.#streamError = failure;
                terminalReceived = true;
                break;
            }
        }

        if (!terminalReceived && !signal.aborted) {
            log.warning('Event stream for execution {executionId} ended before its result', {
                executionId: data.execution_id,
            });
            this.#streamError = 'Connection to server lost.';
        }
    }
}

export function createExecutionState() {
    const execution = new ExecutionState();
    onDestroy(() => {
        execution.abort();
    });
    return execution;
}

/** The page's execution, for the components that replace the script to clear its output */
export const executionContext = new Context<ExecutionState>('execution');

export type { ExecutionState };
