// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';

import type { InboundMessage } from '../contracts';
import { FakeTimers, flushMicrotasks } from '../testing/fakes';
import { silentLogger } from '../util/env';
import { FetchTransport } from './FetchTransport';
import type { FetchInitLike, FetchLike, WebSocketLike, WebSocketMessageEventLike } from './http';

class FakeSocket implements WebSocketLike {
    static readonly instances: FakeSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    closed = false;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: WebSocketMessageEventLike) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(readonly url: string) {
        FakeSocket.instances.push(this);
    }
    send(data: string) {
        this.sent.push(data);
    }
    close() {
        this.closed = true;
        this.readyState = 3;
    }
    open() {
        this.readyState = 1;
        this.onopen?.({});
    }
    receive(msg: unknown) {
        this.onmessage?.({ data: JSON.stringify(msg) });
    }
    drop() {
        this.readyState = 3;
        this.onclose?.({});
    }
}

let timers: FakeTimers;
let calls: Array<[string, FetchInitLike]>;
let transport: FetchTransport;

const fetch: FetchLike = (url, init) => {
    calls.push([url, init]);
    let body: unknown = '';
    if (url.indexOf('/Sessions?deviceId=') !== -1) body = [{ Id: 'sess-1', DeviceId: 'dev 1' }];
    if (url.endsWith('/GetUtcTime')) body = { RequestReceptionTime: '2026-01-01T00:00:00.010Z', ResponseTransmissionTime: '2026-01-01T00:00:00.011Z' };
    return Promise.resolve({ ok: true, status: body === '' ? 204 : 200, statusText: '', text: () => Promise.resolve(body === '' ? '' : JSON.stringify(body)) });
};

beforeEach(() => {
    FakeSocket.instances.length = 0;
    timers = new FakeTimers(0);
    calls = [];
    transport = new FetchTransport({
        baseUrl: 'https://host/jf/', accessToken: 'tok', deviceId: 'dev 1', deviceName: 'mpv', client: 'syncplay-mpv', version: '0.1',
        fetch, WebSocket: FakeSocket, scheduler: timers, logger: silentLogger
    });
});

describe('FetchTransport', () => {
    it('sends authorized JSON requests and handles 204', async () => {
        await expect(transport.post('SyncPlay/Pause')).resolves.toBeUndefined();
        await transport.post('SyncPlay/Seek', { PositionTicks: 1 });
        expect(calls[1][0]).toBe('https://host/jf/SyncPlay/Seek');
        expect(calls[1][1].headers.Authorization).toBe('MediaBrowser Client="syncplay-mpv", Device="mpv", DeviceId="dev%201", Version="0.1", Token="tok"');
        expect(calls[1][1].body).toBe('{"PositionTicks":1}');
    });

    it('performs a time sample against GetUtcTime', async () => {
        const s = await transport.timeSample();
        expect(s.requestReceived.toISOString()).toBe('2026-01-01T00:00:00.010Z');
        expect(s.responseSent.getTime() - s.requestReceived.getTime()).toBe(1);
    });

    it('connects, looks up the session id and dispatches SyncPlay messages', async () => {
        const msgs: InboundMessage[] = [];
        transport.onMessage(m => msgs.push(m));
        const connected = transport.connect();
        const socket = FakeSocket.instances[0];
        expect(socket.url).toBe('wss://host/jf/socket?api_key=tok&deviceId=dev%201');
        socket.open();
        await connected;
        expect(transport.getSessionId()).toBe('sess-1');
        expect(calls.some(c => c[0] === 'https://host/jf/Sessions?deviceId=dev%201')).toBe(true);
        socket.receive({ MessageType: 'SyncPlayCommand', Data: { Command: 'Pause' } });
        socket.receive({ MessageType: 'Sessions', Data: [] });
        expect(msgs.length).toBe(1);
        expect(msgs[0].MessageType).toBe('SyncPlayCommand');
    });

    it('answers ForceKeepAlive every Data/2 seconds', async () => {
        void transport.connect();
        const socket = FakeSocket.instances[0];
        socket.open();
        await flushMicrotasks();
        socket.receive({ MessageType: 'ForceKeepAlive', Data: 60 });
        expect(socket.sent).toEqual(['{"MessageType":"KeepAlive"}']);
        await timers.advance(30000);
        expect(socket.sent.length).toBe(2);
        await timers.advance(30000);
        expect(socket.sent.length).toBe(3);
    });

    it('reconnects with exponential backoff and stops after close()', async () => {
        void transport.connect();
        FakeSocket.instances[0].drop();
        await timers.advance(999);
        expect(FakeSocket.instances.length).toBe(1);
        await timers.advance(1);
        expect(FakeSocket.instances.length).toBe(2);
        FakeSocket.instances[1].drop();
        await timers.advance(1999);
        expect(FakeSocket.instances.length).toBe(2);
        await timers.advance(1);
        expect(FakeSocket.instances.length).toBe(3);
        // A successful open resets the backoff.
        FakeSocket.instances[2].open();
        await flushMicrotasks();
        FakeSocket.instances[2].drop();
        await timers.advance(1000);
        expect(FakeSocket.instances.length).toBe(4);
        transport.close();
        expect(FakeSocket.instances[3].closed).toBe(true);
        await timers.advance(60000);
        expect(FakeSocket.instances.length).toBe(4);
        expect(transport.status).toBe('closed');
    });

    it('falls back to the user name in HybridState to find the session id (guests)', () => {
        transport = new FetchTransport({
            baseUrl: 'https://host', accessToken: 't', deviceId: 'd', deviceName: 'n', client: 'c', version: 'v', userName: 'Ana (2)',
            fetch: () => Promise.reject(new Error('403')), WebSocket: FakeSocket, scheduler: timers, logger: silentLogger
        });
        let seen: string | null = null;
        transport.onMessage(() => {
            seen = transport.getSessionId();
        });
        void transport.connect();
        const socket = FakeSocket.instances[0];
        socket.open();
        socket.receive({
            MessageType: 'SyncPlayGroupUpdate',
            Data: { Type: 'HybridState', Data: { Members: [{ SessionId: 'a', UserName: 'Ana' }, { SessionId: 'b', UserName: 'Ana (2)' }] } }
        });
        expect(seen).toBe('b');
    });
});
