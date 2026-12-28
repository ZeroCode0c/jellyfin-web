/**
 * Pure ffmpeg/ffprobe argument builders (unit-tested against the real ffmpeg.wasm core).
 *
 * Remux chunks keep the source timestamps (`-copyts`) and shift them by {@link TS_OFFSET_S} so that
 * negative DTS (B-frames) stay representable; `frag_discont` + `-use_editlist 0` +
 * `-avoid_negative_ts disabled` make movenc write those absolute times into `tfdt`, so every chunk
 * lands at its real position in the MSE timeline with `timestampOffset = −(TS_OFFSET_S + startTime)`.
 *
 * ffmpeg.wasm keeps fftools *global* options (e.g. `-copyts`) between `exec` calls, so every
 * command that must not use them says so explicitly (`-nocopyts`).
 */

export const TS_OFFSET_S = 10;
/** Start seeking slightly before the wanted time so the chunk's first keyframe is ≤ it. */
export const SEEK_LEAD_S = 0.05;

export type AudioTarget = 'copy' | 'aac' | 'opus' | 'none';

export interface RemuxChunkOptions {
    input: string;
    output: string;
    /** Local position (s, relative to the file start) the chunk must cover. */
    startS: number;
    /** Chunk length in seconds. */
    durationS: number;
    /** Container start_time (s) as reported by ffprobe (0 for most MKV/MP4). */
    fileStartS: number;
    /** `0:a:N` ordinal, null = no audio. */
    audioOrdinal: number | null;
    audio: AudioTarget;
}

export function fmtSeconds(s: number): string {
    return (Math.round(s * 1e6) / 1e6).toFixed(6);
}

export function remuxChunkArgs(o: RemuxChunkOptions): string[] {
    const seek = Math.max(0, o.startS - SEEK_LEAD_S);
    const args = [
        '-hide_banner', '-nostats', '-loglevel', 'error',
        '-noaccurate_seek', '-ss', fmtSeconds(seek), '-copyts',
        '-i', o.input,
        '-map', '0:v:0'
    ];
    if (o.audioOrdinal !== null && o.audio !== 'none') args.push('-map', `0:a:${o.audioOrdinal}`);
    args.push('-c:v', 'copy');
    if (o.audioOrdinal !== null && o.audio !== 'none') {
        if (o.audio === 'copy') args.push('-c:a', 'copy');
        else if (o.audio === 'aac') args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');
        else args.push('-c:a', 'libopus', '-b:a', '160k', '-ac', '2', '-ar', '48000');
    }
    args.push(
        '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
        '-to', fmtSeconds(o.fileStartS + o.startS + o.durationS),
        '-output_ts_offset', String(TS_OFFSET_S),
        '-avoid_negative_ts', 'disabled',
        '-use_editlist', '0',
        '-max_muxing_queue_size', '4096',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont',
        '-f', 'mp4', o.output
    );
    return args;
}

/** MSE `timestampOffset` for chunks produced by {@link remuxChunkArgs}. */
export function chunkTimestampOffset(fileStartS: number): number {
    return -(TS_OFFSET_S + fileStartS);
}

/** Extra decode time so short-decoding codecs (AAC) still yield `seconds·40` features. */
export const ALIGNMENT_EXTRA_S = 0.5;

/**
 * Decodes `[startS, startS + seconds + 0.5)` of audio as 8 kHz mono float32 (SPFP1 input).
 * Without `audioOrdinal`, ffmpeg's default stream selection is used (same as the server).
 */
export function alignmentDecodeArgs(input: string, output: string, startS: number, seconds: number, audioOrdinal?: number | null): string[] {
    const args = ['-hide_banner', '-nostats', '-loglevel', 'error', '-nocopyts', '-ss', fmtSeconds(Math.max(0, startS)), '-i', input,
        '-t', fmtSeconds(seconds + ALIGNMENT_EXTRA_S)];
    if (audioOrdinal !== null && audioOrdinal !== undefined) args.push('-map', `0:a:${audioOrdinal}`);
    args.push('-vn', '-sn', '-dn', '-ac', '1', '-ar', '8000', '-f', 'f32le', output);
    return args;
}

export function ffprobeJsonArgs(input: string): string[] {
    return ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input];
}
