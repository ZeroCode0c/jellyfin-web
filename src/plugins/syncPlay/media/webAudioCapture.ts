import { SPFP1_FRAMES_PER_SECOND, computeSpfp1, featuresToArray, toSpfp1Rate } from '../shared/alignment/spfp1';

interface Graph {
    ctx: AudioContext;
    source: MediaElementAudioSourceNode;
}

/** One graph per element: createMediaElementSource can only be called once per element. */
const graphs = new WeakMap<HTMLMediaElement, Graph>();

/** Latest start (after the requested position) we still accept, in ms. */
const MAX_LATE_START_MS = 150;

async function getGraph(video: HTMLVideoElement): Promise<Graph | null> {
    const existing = graphs.get(video);
    if (existing) {
        if (existing.ctx.state !== 'running') await existing.ctx.resume().catch(() => undefined);
        return existing.ctx.state === 'running' ? existing : null;
    }
    // eslint-disable-next-line compat/compat -- feature-detected; null when missing
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    if (ctx.state !== 'running') {
        await Promise.race([ctx.resume().catch(() => undefined), new Promise(r => setTimeout(r, 500))]);
    }
    // Never route the element through a suspended context: that would mute playback.
    if (ctx.state !== 'running') {
        void ctx.close();
        return null;
    }
    const source = ctx.createMediaElementSource(video);
    source.connect(ctx.destination);
    const graph = { ctx, source };
    graphs.set(video, graph);
    return graph;
}

/**
 * Fallback SPFP1 capture: records the element's audio output in real time (Web Audio), starting at
 * local position `localStartMs`. Resolves null if playback pauses/seeks, starts too late, or Web Audio
 * is unavailable. Takes `seconds` of wall time while playing.
 */
export async function captureFromElement(video: HTMLVideoElement, localStartMs: number, seconds: number): Promise<number[] | null> {
    if (video.paused) return null;
    const graph = await getGraph(video);
    if (!graph) return null;
    const { ctx, source } = graph;
    const rate = ctx.sampleRate;
    const bufferSize = 4096;
    const wanted = Math.ceil(seconds * rate);
    const proc = ctx.createScriptProcessor(bufferSize, 2, 1);
    const chunks: Float32Array[] = [];
    let collected = 0;
    let started = false;

    return new Promise<number[] | null>(resolve => {
        let finished = false;
        const finish = (ok: boolean) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            proc.onaudioprocess = null;
            try {
                source.disconnect(proc);
                proc.disconnect();
            } catch {
                // already disconnected
            }
            video.removeEventListener('seeking', abort);
            video.removeEventListener('pause', abort);
            if (!ok) {
                resolve(null);
                return;
            }
            const pcm = new Float32Array(wanted);
            let o = 0;
            for (const c of chunks) {
                const n = Math.min(c.length, wanted - o);
                pcm.set(c.subarray(0, n), o);
                o += n;
            }
            const features = computeSpfp1(toSpfp1Rate(pcm, rate));
            const exact = Math.floor(seconds * SPFP1_FRAMES_PER_SECOND);
            resolve(featuresToArray(features.subarray(0, Math.min(exact, features.length))));
        };
        const abort = () => finish(false);
        const timeout = setTimeout(abort, (seconds + 15) * 1000);
        video.addEventListener('seeking', abort);
        video.addEventListener('pause', abort);

        proc.onaudioprocess = ev => {
            const input = ev.inputBuffer;
            const n = input.length;
            const mono = new Float32Array(n);
            for (let ch = 0; ch < input.numberOfChannels; ch++) {
                const data = input.getChannelData(ch);
                for (let i = 0; i < n; i++) mono[i] += data[i] / input.numberOfChannels;
            }
            // currentTime approximates the end of the block that just played out
            const blockStartMs = video.currentTime * 1000 - (n / rate) * 1000;
            if (!started) {
                const blockEndMs = blockStartMs + (n / rate) * 1000;
                if (blockEndMs <= localStartMs) return; // not there yet
                if (blockStartMs > localStartMs + MAX_LATE_START_MS) {
                    finish(false);
                    return;
                }
                started = true;
                const skip = Math.max(0, Math.round((localStartMs - blockStartMs) / 1000 * rate));
                const part = mono.subarray(Math.min(skip, n));
                chunks.push(part.slice());
                collected += part.length;
            } else {
                chunks.push(mono);
                collected += n;
            }
            if (collected >= wanted) finish(true);
        };
        source.connect(proc);
        proc.connect(ctx.destination);
    });
}
