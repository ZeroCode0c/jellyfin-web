/**
 * Maps positions between the member's local file and the group's content time.
 *   contentMs = localMs * Scale + Offset
 * Identity until a MemberSourceStatus is known.
 */
import type { MemberSourceStatus, SourceMatchStatus } from '../contracts';
import { ticksToMs } from '../util/env';

export class SourceMapper {
    private scaleValue = 1;
    private offsetMsValue = 0;
    private statusValue: MemberSourceStatus | null = null;

    get scale(): number {
        return this.scaleValue;
    }

    get offsetMs(): number {
        return this.offsetMsValue;
    }

    get status(): MemberSourceStatus | null {
        return this.statusValue;
    }

    get matchStatus(): SourceMatchStatus | null {
        return this.statusValue ? this.statusValue.Status : null;
    }

    /**
     * Local playback rate that makes content time advance at 1x
     * (e.g. a PAL speed-up file with Scale 25/23.976 must play at 23.976/25).
     */
    get baseRate(): number {
        return 1 / this.scaleValue;
    }

    /** Applies a status; returns true when the mapping changed. */
    update(status: MemberSourceStatus): boolean {
        const scale = status.Scale > 0 && isFinite(status.Scale) ? status.Scale : 1;
        const offset = ticksToMs(status.OffsetTicks || 0);
        const changed = scale !== this.scaleValue || offset !== this.offsetMsValue;
        this.scaleValue = scale;
        this.offsetMsValue = offset;
        this.statusValue = status;
        return changed;
    }

    reset(): void {
        this.scaleValue = 1;
        this.offsetMsValue = 0;
        this.statusValue = null;
    }

    toContent(localMs: number): number {
        return localMs * this.scaleValue + this.offsetMsValue;
    }

    toLocal(contentMs: number): number {
        return (contentMs - this.offsetMsValue) / this.scaleValue;
    }
}
