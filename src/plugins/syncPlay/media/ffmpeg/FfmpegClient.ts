import type { RunResult, WorkerRequest, WorkerResponse } from './protocol';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
type RequestBody = WorkerRequest extends infer R ? R extends { id: number } ? Omit<R, 'id'> : never : never;

export interface FfmpegAssetUrls {
    coreURL: string;
    wasmURL: string;
}

let assetBase: string | null = null;

/** Overrides where `ffmpeg-core.js` / `ffmpeg-core.wasm` are served from (default: `<app>/libraries/ffmpeg/`). */
export function setFfmpegAssetBase(url: string): void {
    assetBase = url.endsWith('/') ? url : `${url}/`;
}

export function ffmpegAssetUrls(): FfmpegAssetUrls {
    const base = assetBase ?? new URL('libraries/ffmpeg/', document.baseURI).href;
    return { coreURL: `${base}ffmpeg-core.js`, wasmURL: `${base}ffmpeg-core.wasm` };
}

/** How many trailing stderr lines go into the message; the rest stay in {@link FfmpegError.stderr}. */
const STDERR_IN_MESSAGE = 4;

export class FfmpegError extends Error {
    constructor(message: string, readonly stderr: string[] = []) {
        // What ffmpeg complained about belongs in the message. Whoever logs this error prints
        // `error.message`, and an exit code alone says nothing about which file upset it or why.
        super(stderr.length > 0 ?
            `${message}: ${stderr.slice(-STDERR_IN_MESSAGE).join(' | ')}` :
            message);
        this.name = 'FfmpegError';
    }
}

interface MountEntry {
    dir: string;
    path: string;
    refs: number;
}

/**
 * Main-thread handle of the ffmpeg.wasm worker. All calls are serialised (the core is single-threaded).
 * The 31 MB wasm is only fetched on the first call.
 */
export class FfmpegClient {
    private static instance: FfmpegClient | null = null;

    /** Process-wide shared client. */
    static shared(): FfmpegClient {
        if (!FfmpegClient.instance) FfmpegClient.instance = new FfmpegClient();
        return FfmpegClient.instance;
    }

    private worker: Worker | null = null;
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    private chain: Promise<unknown> = Promise.resolve();
    private loaded: Promise<void> | null = null;
    private readonly mounts = new Map<File, MountEntry>();
    private mountCounter = 0;

    private ensureWorker(): Worker {
        if (this.worker) return this.worker;
        const worker = new Worker(new URL('./ffmpegCoreWorker.ts', import.meta.url));
        worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
            const msg = ev.data;
            const p = this.pending.get(msg.id);
            if (!p) return;
            this.pending.delete(msg.id);
            if (msg.ok) p.resolve(msg.result);
            else p.reject(new FfmpegError(msg.error));
        };
        worker.onerror = (ev: ErrorEvent) => {
            const err = new FfmpegError(`ffmpeg worker error: ${ev.message || 'unknown'}`);
            this.failAll(err);
        };
        this.worker = worker;
        return worker;
    }

    private failAll(err: Error): void {
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        this.worker?.terminate();
        this.worker = null;
        this.loaded = null;
        this.mounts.clear();
    }

    private post<T>(body: RequestBody): Promise<T> {
        const worker = this.ensureWorker();
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
            worker.postMessage({ ...body, id } as WorkerRequest);
        });
    }

    /** Runs `fn` after every previously queued call. */
    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.chain.then(fn, fn);
        this.chain = next.catch(() => undefined);
        return next;
    }

    load(): Promise<void> {
        if (!this.loaded) {
            const urls = ffmpegAssetUrls();
            this.loaded = this.enqueue(() => this.post<boolean>({ type: 'load', ...urls })).then(() => undefined);
            this.loaded.catch(() => {
                this.loaded = null;
            });
        }
        return this.loaded;
    }

    /** Mounts `file` read-only (WORKERFS, no copy) and returns its path; reference counted. */
    async acquire(file: File): Promise<{ path: string; release: () => void }> {
        await this.load();
        let entry = this.mounts.get(file);
        if (!entry) {
            const dir = `/in${++this.mountCounter}`;
            const created: MountEntry = { dir, path: `${dir}/${file.name}`, refs: 0 };
            this.mounts.set(file, created);
            entry = created;
            try {
                await this.enqueue(() => this.post<boolean>({ type: 'mount', dir, file }));
            } catch (e) {
                this.mounts.delete(file);
                throw e;
            }
        }
        const mounted = entry;
        mounted.refs++;
        let released = false;
        return {
            path: mounted.path,
            release: () => {
                if (released) return;
                released = true;
                mounted.refs--;
                if (mounted.refs <= 0 && this.mounts.get(file) === mounted) {
                    this.mounts.delete(file);
                    this.enqueue(() => this.post<boolean>({ type: 'unmount', dir: mounted.dir })).catch(() => undefined);
                }
            }
        };
    }

    /** Runs ffmpeg (or ffprobe) and returns ret code, logs and the requested output files. */
    async run(tool: 'ffmpeg' | 'ffprobe', args: string[], outputs: string[] = [], timeoutMs = -1): Promise<RunResult> {
        await this.load();
        return this.enqueue(() => this.post<RunResult>({ type: 'run', tool, args, outputs, timeoutMs }));
    }

    /** Kills the worker (pending calls reject). A later call starts a fresh one. */
    terminate(): void {
        this.failAll(new FfmpegError('ffmpeg terminated'));
    }
}
