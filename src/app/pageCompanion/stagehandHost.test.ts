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
    stdin: EventEmitter & {writable: boolean; write: (chunk: string) => void};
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
});
