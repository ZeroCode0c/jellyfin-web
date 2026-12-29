/** Container families recognised by the sniffers. */
export type ContainerKind = 'mp4' | 'mov' | 'matroska' | 'webm' | 'mpegts' | 'avi' | 'ogg' | 'flv' | 'unknown';

/** How a local file can be played in this browser. */
export type Playability = 'native' | 'remux' | 'remux-audio' | 'unsupported';

export interface TrackInfo {
    kind: 'video' | 'audio';
    /** Ordinal among tracks of the same kind (ffmpeg `0:v:N` / `0:a:N`). */
    ordinal: number;
    /** Normalised (ffmpeg-like) codec name: h264, hevc, av1, vp9, aac, ac3, eac3, dts, truehd, opus, vorbis, flac, mp3, … */
    codec: string;
    /** RFC 6381 codec string as it would appear in an MP4 (`avc1.64001f`, `mp4a.40.2`, …), when derivable. */
    codecString: string | null;
    /** Original container codec identifier (MKV CodecID, MP4 sample-entry fourcc, ffprobe codec_name). */
    sourceCodecId: string;
    isDefault: boolean;
    language?: string;
    width?: number;
    height?: number;
    channels?: number;
    sampleRate?: number;
}

/** Result of {@link probeLocalFile}. The first six fields are the spec contract; the rest are extras. */
export interface LocalFileReport {
    container: ContainerKind;
    videoCodec: string | null;
    audioCodec: string | null;
    durationMs: number | null;
    playable: Playability;
    reason?: string;
    /** All tracks found by the sniffer. */
    tracks: TrackInfo[];
    /** The video/audio tracks the decision was based on (default track, else first). */
    videoTrack: TrackInfo | null;
    audioTrack: TrackInfo | null;
    /** MIME type used for the native check, e.g. `video/mp4; codecs="avc1.64001f,mp4a.40.2"`. */
    mimeType: string | null;
    /** For `remux-audio`: the audio codec the file will be transcoded to. */
    targetAudioCodec?: 'aac' | 'opus';
    /** The probe source: the built-in sniffer or ffprobe (ffmpeg.wasm). */
    probedWith: 'sniffer' | 'ffprobe';
    /** Container start time (s). MPEG-TS usually starts at 1.4; 0 when unknown. */
    startS?: number;
    /** The MediaSource routes worth trying, best first. Empty when none can work. */
    plans?: MsePlan[];
    /** What the dry run rejected, in the order it tried them. Absent when it did not run. */
    rehearsals?: RehearsalFailure[];
}

/** A way of getting the file onto MediaSource: copy the audio, or convert it. */
export interface MsePlan {
    playable: 'remux' | 'remux-audio';
    targetAudioCodec?: 'aac' | 'opus';
}

/** A plan the dry run threw out, and which of the two engines threw it out. */
export interface RehearsalFailure {
    plan: MsePlan;
    /** `ffmpeg`: the muxer would not write it. `mediasource`: the browser would not take it. */
    stage: 'ffmpeg' | 'mediasource';
    reason: string;
}

export type PreparedMode = 'native' | 'remux' | 'remux-audio';

/** Media ready to be attached to a `<video>` element. */
export interface PreparedMedia {
    /**
     * Attaches to the element (may be called again after a previous attach; the old attachment is torn down).
     * Resolves once metadata (native) or the first remuxed chunk (remux modes) is loaded.
     * `startMs`: optional local start position.
     */
    attach(video: HTMLVideoElement, startMs?: number): Promise<void>;
    durationMs: number | null;
    mode: PreparedMode;
    /** Releases blob URLs, MediaSource and listeners. Safe to call more than once. */
    dispose(): void;
}

/** Browser capability probes, injectable for tests. */
export interface MediaCapabilities {
    /** `HTMLMediaElement.canPlayType` */
    canPlayType(mime: string): '' | 'maybe' | 'probably';
    /** `MediaSource.isTypeSupported`; `false` when MSE is unavailable. */
    isTypeSupported(mime: string): boolean;
}
