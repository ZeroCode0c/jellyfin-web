/** Messages between {@link FfmpegClient} and the ffmpeg.wasm worker. */
export type WorkerRequest =
    | { id: number; type: 'load'; coreURL: string; wasmURL: string }
    | { id: number; type: 'mount'; dir: string; file: File }
    | { id: number; type: 'unmount'; dir: string }
    | { id: number; type: 'run'; tool: 'ffmpeg' | 'ffprobe'; args: string[]; outputs: string[]; timeoutMs: number };

export interface RunResult {
    ret: number;
    stdout: string[];
    /** Last stderr lines (bounded). */
    stderr: string[];
    /** Output files that existed after the run (removed from the wasm FS). */
    files: Record<string, Uint8Array>;
}

export type WorkerResponse =
    | { id: number; ok: true; result?: RunResult | boolean }
    | { id: number; ok: false; error: string };
