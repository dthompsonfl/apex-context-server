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
        settings?: Record<string, string> | null;
    });
    readonly root: string;
    status: WorkerStatus;
    settings: Record<string, string> | null;
    call(method: 'status' | 'refresh' | 'search' | 'map' | 'outline' | 'refactor' | 'control' | 'settings' | 'models' | 'modelStatus' | 'probe', args?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>;
    close(): Promise<void>;
}
