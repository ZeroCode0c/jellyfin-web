// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { FakeTimers, FakeTransport } from '../testing/fakes';
import { silentLogger } from '../util/env';
import { Measurement, TimeSync } from './TimeSync';

function sample(sent: number, recv: number, resp: number, back: number) {
    return { requestSent: new Date(sent), requestReceived: new Date(recv), responseSent: new Date(resp), responseReceived: new Date(back) };
}

describe('Measurement', () => {
    it('computes NTP offset, delay and ping', () => {
        // server is 5000 ms ahead; 20 ms each way; 2 ms processing
        const m = new Measurement(sample(1000, 6020, 6022, 1042));
        expect(m.offsetMs).toBe(5000);
        expect(m.delayMs).toBe(40);
        expect(m.pingMs).toBe(20);
    });
});

describe('TimeSync', () => {
    it('picks the minimum delay measurement and converts both ways', () => {
        const timers = new FakeTimers(0);
        const ts = new TimeSync(new FakeTransport(timers), timers, silentLogger, timers);
        expect(ts.isReady).toBe(false);
        expect(ts.localToServer(100)).toBe(100);
        ts.addSample(sample(0, 5100, 5100, 200)); // delay 200, offset 5000
        ts.addSample(sample(1000, 6010, 6010, 1020)); // delay 20, offset 5000
        ts.addSample(sample(2000, 7300, 7300, 2400)); // delay 400, offset 5100 (asymmetric)
        expect(ts.isReady).toBe(true);
        expect(ts.rttMs).toBe(20);
        expect(ts.offsetMs).toBe(5000);
        expect(ts.localToServer(10)).toBe(5010);
        expect(ts.serverToLocal(5010)).toBe(10);
        expect(ts.serverNow()).toBe(5000);
    });

    it('computes jitter as the standard deviation of round trips', () => {
        const timers = new FakeTimers(0);
        const ts = new TimeSync(new FakeTransport(timers), timers, silentLogger, timers);
        ts.addSample(sample(0, 0, 0, 10));
        expect(ts.jitterMs).toBe(0);
        ts.addSample(sample(0, 0, 0, 30));
        expect(ts.jitterMs).toBeCloseTo(10, 6);
    });

    it('keeps only the last 8 measurements', () => {
        const timers = new FakeTimers(0);
        const ts = new TimeSync(new FakeTransport(timers), timers, silentLogger, timers);
        ts.addSample(sample(0, 0, 0, 2)); // best, will be evicted
        for (let i = 0; i < 8; i++) ts.addSample(sample(0, 0, 0, 50));
        expect(ts.rttMs).toBe(50);
    });

    it('polls immediately, greedy 1 s x3, then every 60 s', async () => {
        const timers = new FakeTimers(0);
        const transport = new FakeTransport(timers);
        transport.serverOffsetMs = 1234;
        let count = 0;
        const orig = transport.timeSample.bind(transport);
        transport.timeSample = () => {
            count++;
            return orig();
        };
        const ts = new TimeSync(transport, timers, silentLogger, timers);
        const updates: number[] = [];
        ts.on('update', u => updates.push(u.offsetMs));
        ts.start();
        await timers.advance(0);
        expect(count).toBe(1);
        expect(updates).toEqual([1234]);
        await timers.advance(3000);
        expect(count).toBe(4);
        await timers.advance(1000);
        expect(count).toBe(4);
        await timers.advance(59000);
        expect(count).toBe(5);
        ts.forceUpdate();
        await timers.advance(0);
        expect(count).toBe(6);
        await timers.advance(1000);
        expect(count).toBe(7);
        ts.stop();
        await timers.advance(120000);
        expect(count).toBe(7);
    });
});
