// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {EventEmitter} from 'events';

const mockSpawn = jest.fn();

jest.mock('child_process', () => ({
    __esModule: true,
    spawn: (...args: unknown[]) => mockSpawn(...args),
}));

jest.mock('app/pageCompanion/mcpLaunch', () => ({
    __esModule: true,
    companionRoots: () => ['/companion'],
    resolveNodeHost: () => '/companion/host/node',
    resolveStagehandHost: () => '/companion/stagehand-host.mjs',
    stagehandLaunch: () => ({command: 'node', args: ['/companion/stagehand-host.mjs'], cwd: '/companion', env: {}}),
}));

type FakeChild = EventEmitter & {
    stdin: EventEmitter & {writable: boolean; write: jest.Mock};
    stdout: EventEmitter;
    stderr: EventEmitter;
    killed: boolean;
    kill: () => void;
};

function fakeChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.stdin = Object.assign(new EventEmitter(), {writable: true, write: jest.fn()});
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
        child.killed = true;
    };
    return child;
}

/** The host spawns inside an awaited call, so listeners are attached a microtask later. */
function nextTick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

describe('stagehand host client', () => {
    beforeEach(() => {
        jest.resetModules();
        mockSpawn.mockReset();
    });

    it('fails an outstanding call as soon as the host exits', async () => {
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const started = Date.now();
        const pending = host.call('stagehand.run', {actions: []}) as Promise<{ok: boolean; error: string}>;
        await nextTick();
        child.emit('exit', 1);

        const result = await pending;
        expect(result.ok).toBe(false);
        expect(result.error).toContain('closed');
        expect(Date.now() - started).toBeLessThan(2000);
        host.stop();
    });

    it('turns a spawn error into a failed call instead of an uncaught exception', async () => {
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const pending = host.call('stagehand.observe', {instruction: 'x', endpoint: 'https://host/ai/v1/capture/observe', token: '1234567890abcdef'}) as Promise<{ok: boolean; error: string}>;
        await nextTick();
        child.emit('error', new Error('spawn ENOENT'));
        const result = await pending;
        expect(result.ok).toBe(false);
        expect(result.error).toContain('not available');
        host.stop();
    });

    it('scrubs a key out of a host error', async () => {
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const pending = host.call('stagehand.observe', {instruction: 'x', endpoint: 'https://host/ai/v1/capture/observe', token: '1234567890abcdef'}) as Promise<{ok: boolean; error: string}>;
        await nextTick();
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: {message: 'bad key sk-abcdefghijklmnop'},
        })}\n`));
        const result = await pending;
        expect(result.ok).toBe(false);
        expect(result.error).toBe('bad key sk-***');
        host.stop();
    });

    it('sends a stop while a recording call is still pending', async () => {
        // The recording call only answers when the page recording ends, which is exactly the
        // state a stop is pressed in. Queueing it behind that call made the press a no-op and the
        // panel kept showing "recording" until the deadline.
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const recording = host.call('stagehand.record', {port: '9222'}) as Promise<{ok: boolean}>;
        await nextTick();
        const stop = host.call('stagehand.record.stop', {port: '9222'}) as Promise<{ok: boolean; stopped: boolean}>;
        await nextTick();

        const written = child.stdin.write.mock.calls.map(([line]) => JSON.parse(String(line)));
        const stopLine = written.find((message) => message.method === 'stagehand.record.stop');
        expect(stopLine).toBeDefined();
        expect(written.filter((message) => message.method === 'stagehand.record')).toHaveLength(1);

        // Each reply resolves its own waiter, in either order.
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({jsonrpc: '2.0', id: stopLine.id, result: {ok: true, stopped: true}})}\n`));
        await expect(stop).resolves.toEqual({ok: true, stopped: true});
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({jsonrpc: '2.0', id: 1, result: {ok: true, actions: []}})}\n`));
        await expect(recording).resolves.toEqual({ok: true, actions: []});
        host.stop();
    });

    it('receives step progress without waiting for the replay to finish', async () => {
        // Progress arrives while the run is still outstanding. A notification has no id, so a
        // client that ignores the method has to look exactly like before: the reply still lands.
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const seen: unknown[] = [];

        const running = host.call(
            'stagehand.run',
            {port: '9222', actions: [{description: 'Refresh'}]},
            (params: unknown) => seen.push(params),
        ) as Promise<{ok: boolean}>;
        await nextTick();
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'stagehand.progress',
            params: {seq: 10, index: 1, total: 2, description: 'Refresh'},
        })}\n`));
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'stagehand.progress',
            params: {phase: 'reading', total: 2},
        })}\n`));

        child.stdout.emit('data', Buffer.from(`${JSON.stringify({jsonrpc: '2.0', id: 1, result: {ok: true, steps: []}})}\n`));
        await expect(running).resolves.toEqual({ok: true, steps: []});

        // Both events arrived: a phase change is not swallowed by the step throttle.
        expect(seen).toEqual([
            {seq: 10, index: 1, total: 2, description: 'Refresh'},
            {phase: 'reading', total: 2},
        ]);

        host.stop();
    });

    it('does not give a waiting run the progress of the run in front of it', async () => {
        // The listener used to be registered when the call was queued. The run still executing
        // then painted its step numbers onto the card that had not started.
        const child = fakeChild();
        mockSpawn.mockReturnValue(child);
        const {default: host} = require('app/pageCompanion/stagehandHost');

        const firstSeen: unknown[] = [];
        const secondSeen: unknown[] = [];
        const first = host.call('stagehand.run', {actions: [{description: 'A'}]}, (params: unknown) => {
            firstSeen.push(params);
        }) as Promise<{ok: boolean}>;
        const second = host.call('stagehand.run', {actions: [{description: 'B'}]}, (params: unknown) => {
            secondSeen.push(params);
        }) as Promise<{ok: boolean}>;
        await nextTick();

        const step = {seq: 10, index: 1, total: 1, description: 'A'};
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            jsonrpc: '2.0', method: 'stagehand.progress', params: step,
        })}\n`));
        expect(firstSeen).toEqual([step]);
        expect(secondSeen).toEqual([]);

        child.stdout.emit('data', Buffer.from(`${JSON.stringify({jsonrpc: '2.0', id: 1, result: {ok: true}})}\n`));
        await expect(first).resolves.toEqual({ok: true});
        await nextTick();

        const next = {seq: 20, index: 1, total: 1, description: 'B'};
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            jsonrpc: '2.0', method: 'stagehand.progress', params: next,
        })}\n`));
        expect(firstSeen).toEqual([step]);
        expect(secondSeen).toEqual([next]);

        child.stdout.emit('data', Buffer.from(`${JSON.stringify({jsonrpc: '2.0', id: 2, result: {ok: true}})}\n`));
        await expect(second).resolves.toEqual({ok: true});
        host.stop();
    });
});
