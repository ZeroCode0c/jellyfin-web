import { type ContentDescriptor, TICKS_PER_MS } from '../shared/contracts';
import type { LocalFileReport } from './deps';
import { formatTime } from './format';

export type CompatSeverity = 'success' | 'info' | 'warning' | 'error';

export interface CompatMessage {
    severity: CompatSeverity;
    /** Translation key. */
    key: string;
    args?: Array<string | number>;
}

const FRAME_RATE_SCALES = [25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

/**
 * Client-side preview of what the server will decide for a local file (spec §6 source matching):
 * playability in this browser and duration against the group's item.
 */
export function describeCompatibility(report: LocalFileReport, content: ContentDescriptor | null): CompatMessage[] {
    const messages: CompatMessage[] = [];

    switch (report.playable) {
        case 'native':
            messages.push({ severity: 'success', key: 'HybridSyncPlayPlayableNative' });
            break;
        case 'remux':
            messages.push({ severity: 'info', key: 'HybridSyncPlayPlayableRemux' });
            break;
        case 'remux-audio':
            messages.push({ severity: 'info', key: 'HybridSyncPlayPlayableRemuxAudio' });
            break;
        default:
            messages.push({ severity: 'error', key: 'HybridSyncPlayPlayableUnsupported', args: [report.reason || '?'] });
    }

    if (content && content.RunTimeTicks > 0 && report.durationMs) {
        const runMs = content.RunTimeTicks / TICKS_PER_MS;
        const diff = Math.abs(report.durationMs - runMs);
        if (diff <= Math.max(0.02 * runMs, 10_000)) {
            messages.push({ severity: 'success', key: 'HybridSyncPlayDurationMatches' });
        } else if (FRAME_RATE_SCALES.some(s => Math.abs(report.durationMs! * s - runMs) <= 0.01 * runMs)) {
            messages.push({ severity: 'info', key: 'HybridSyncPlayDurationScaled' });
        } else {
            messages.push({ severity: 'warning', key: 'HybridSyncPlayDurationMismatch', args: [formatTime(diff)] });
        }
    }

    return messages;
}
