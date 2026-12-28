/* eslint-disable no-restricted-globals */
/**
 * Classic web worker hosting the single-thread ffmpeg.wasm core (@ffmpeg/core, UMD build).
 * No SharedArrayBuffer needed. Input files are mounted with WORKERFS, so they are read lazily
 * with FileReaderSync slices instead of being copied into wasm memory.
 */
import type { RunResult, WorkerRequest, WorkerResponse } from './protocol';

interface CoreFS {
    mkdir(path: string): void;
    rmdir(path: string): void;
    mount(type: unknown, options: unknown, mountpoint: string): void;
    unmount(mountpoint: string): void;
    readFile(path: string): Uint8Array;
    unlink(path: string): void;
    analyzePath(path: string): { exists: boolean };
    filesystems: Record<string, unknown>;
}

interface FfmpegCore {
    FS: CoreFS;
    ret: number;
    exec(...args: string[]): number;
    ffprobe(...args: string[]): number;
    reset(): void;
    setTimeout(ms: number): void;
    setLogger(fn: (log: { type: string; message: string }) => void): void;
}

interface WorkerScope {
    importScripts(...urls: string[]): void;
    createFFmpegCore?: (opts: Record<string, unknown>) => Promise<FfmpegCore>;
    postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
    onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
}

const scope = self as unknown as WorkerScope;
const MAX_STDERR = 200;

let core: FfmpegCore | null = null;
let stdout: string[] = [];
let stderr: string[] = [];

async function load(coreURL: string, wasmURL: string): Promise<boolean> {
    if (core) return false;
    scope.importScripts(coreURL);
    if (!scope.createFFmpegCore) throw new Error('ffmpeg core failed to load');
    core = await scope.createFFmpegCore({
        // @ffmpeg/core's locateFile reads the wasm URL from the hash of mainScriptUrlOrBlob.
        mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL: '' }))}`
    });
    core.setLogger(({ type, message }) => {
        if (type === 'stdout') {
            stdout.push(message);
        } else {
            stderr.push(message);
            if (stderr.length > MAX_STDERR) stderr.shift();
        }
    });
    return true;
}

function requireCore(): FfmpegCore {
    if (!core) throw new Error('ffmpeg core not loaded');
    return core;
}

function run(tool: 'ffmpeg' | 'ffprobe', args: string[], outputs: string[], timeoutMs: number): RunResult {
    const c = requireCore();
    stdout = [];
    stderr = [];
    c.setTimeout(timeoutMs);
    if (tool === 'ffmpeg') c.exec(...args);
    else c.ffprobe(...args);
    const ret = c.ret;
    c.reset();
    const files: Record<string, Uint8Array> = {};
    for (const p of outputs) {
        if (c.FS.analyzePath(p).exists) {
            files[p] = c.FS.readFile(p);
            c.FS.unlink(p);
        }
    }
    return { ret, stdout, stderr, files };
}

scope.onmessage = ({ data }) => {
    const reply = async (): Promise<void> => {
        try {
            switch (data.type) {
                case 'load':
                    scope.postMessage({ id: data.id, ok: true, result: await load(data.coreURL, data.wasmURL) });
                    return;
                case 'mount': {
                    const c = requireCore();
                    if (!c.FS.analyzePath(data.dir).exists) c.FS.mkdir(data.dir);
                    c.FS.mount(c.FS.filesystems.WORKERFS, { files: [data.file] }, data.dir);
                    scope.postMessage({ id: data.id, ok: true, result: true });
                    return;
                }
                case 'unmount': {
                    const c = requireCore();
                    c.FS.unmount(data.dir);
                    c.FS.rmdir(data.dir);
                    scope.postMessage({ id: data.id, ok: true, result: true });
                    return;
                }
                case 'run': {
                    const result = run(data.tool, data.args, data.outputs, data.timeoutMs);
                    const transfer = Object.keys(result.files).map(k => result.files[k].buffer as ArrayBuffer);
                    scope.postMessage({ id: data.id, ok: true, result }, transfer);
                    return;
                }
                default:
                    throw new Error('unknown request');
            }
        } catch (e) {
            scope.postMessage({ id: data.id, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
    };
    void reply();
};
/* eslint-enable no-restricted-globals */
