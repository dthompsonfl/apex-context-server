export interface WorkerStatus {
    root: string;
    phase: string;
    error?: string | null;
    [key: string]: unknown;
}
export class WorkerClient {
    constructor(root: string, options?: {
        onStatus?: (status: WorkerStatus) => void;
        env?: NodeJS.ProcessEnv;
        node?: string;
    });
    readonly root: string;
    status: WorkerStatus;
    call(method: 'status' | 'refresh' | 'search' | 'map' | 'outline' | 'refactor' | 'control', args?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>;
    close(): Promise<void>;
}
