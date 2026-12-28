/**
 * Minimal typed event emitter (DOM-free).
 */
export class Emitter<Events extends object> {
    private listeners: { [K in keyof Events]?: Array<(payload: Events[K]) => void> } = {};

    on<K extends keyof Events>(event: K, cb: (payload: Events[K]) => void): () => void {
        const list = this.listeners[event] || [];
        list.push(cb);
        this.listeners[event] = list;
        return () => this.off(event, cb);
    }

    off<K extends keyof Events>(event: K, cb: (payload: Events[K]) => void): void {
        const list = this.listeners[event];
        if (!list) return;
        const index = list.indexOf(cb);
        if (index !== -1) list.splice(index, 1);
    }

    emit<K extends keyof Events>(event: K, payload: Events[K]): void {
        const list = this.listeners[event];
        if (!list) return;
        for (const cb of list.slice(0)) {
            try {
                cb(payload);
            } catch (err) {
                // A misbehaving listener must not break the core.
                console.error('[HybridSyncPlay] listener error', event, err);
            }
        }
    }

    clear(): void {
        this.listeners = {};
    }
}
