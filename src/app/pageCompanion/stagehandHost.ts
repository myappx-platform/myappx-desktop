// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {spawn, type ChildProcessWithoutNullStreams} from 'child_process';

import {Logger} from 'common/log';

import {companionRoots, resolveNodeHost, resolveStagehandHost, stagehandLaunch} from './mcpLaunch';
import {callTimeoutMs} from './pageCallTimeout';

const log = new Logger('StagehandHost');

type Pending = {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
};

function scrub(text: string): string {
    return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').slice(0, 400);
}

function messageOf(error: unknown, fallback: string): string {
    return scrub(error instanceof Error ? error.message : fallback);
}

/**
 * Methods that must not wait behind the call in front of them.
 * <p>
 * A recording keeps one call open for its whole lifetime: the page function is parked inside a
 * single `evaluate` until the deadline, the action cap, or the stop hook. Queueing the stop on the
 * same chain meant it was written to the host only after the recording had already ended, so the
 * user's press did nothing and the panel showed "recording" until the deadline. The host answers a
 * stop out of band on purpose (a raw CDP socket, not a second session), so it belongs out of band
 * here too.
 */
const OUT_OF_BAND = new Set(['stagehand.record.stop']);

export class StagehandHost {
    private child: ChildProcessWithoutNullStreams | undefined;
    private buffer = Buffer.alloc(0);
    private nextId = 1;
    private pending = new Map<number, Pending>();
    private tail: Promise<void> = Promise.resolve();

    call = (method: string, params: Record<string, unknown>): Promise<unknown> => {
        // Replies are matched by their own JSON-RPC id and the host dispatches each line without
        // waiting for the previous one, so an out-of-band call cannot resolve the wrong waiter.
        if (OUT_OF_BAND.has(method)) {
            return this.callOnce(method, params);
        }
        const next = this.tail.then(() => this.callOnce(method, params), () => this.callOnce(method, params));
        this.tail = next.then(() => undefined, () => undefined);
        return next;
    };

    stop = (): void => {
        this.failPending('stopped');
        if (this.child && !this.child.killed) {
            this.child.kill();
        }
        this.child = undefined;
        this.buffer = Buffer.alloc(0);
    };

    private async callOnce(method: string, params: Record<string, unknown>): Promise<unknown> {
        const started = await this.ensureStarted();
        if (!started) {
            return {ok: false, error: 'the desktop companion is not available'};
        }
        try {
            return await this.request(method, params);
        } catch (error) {
            const message = messageOf(error, 'step failed');

            // A request that never reached the host is not a page failure. Saying so keeps the
            // card from claiming the selector was missing.
            return {ok: false, error: message === 'timeout' ? 'step failed' : message};
        }
    }

    private async ensureStarted(): Promise<boolean> {
        if (this.child && !this.child.killed) {
            return true;
        }
        const roots = companionRoots(process.resourcesPath, __dirname);
        const script = resolveStagehandHost(roots);
        const nodeHost = resolveNodeHost(roots);
        if (!script || !nodeHost) {
            log.warn('Stagehand host is not bundled');
            return false;
        }
        const launch = stagehandLaunch(script, nodeHost, process.env);
        let spawned: ChildProcessWithoutNullStreams;
        try {
            spawned = spawn(launch.command, launch.args, {
                cwd: launch.cwd,
                env: launch.env,
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'] as const,
            });
        } catch (error) {
            log.warn(`Stagehand host did not start: ${messageOf(error, 'error')}`);
            return false;
        }
        this.child = spawned;

        // A child that never started emits 'error' asynchronously. Without a listener that is an
        // uncaught exception in the main process, not a failed page call.
        spawned.on('error', (error: Error) => {
            log.warn(`Stagehand host failed: ${scrub(error.message)}`);
            if (this.child === spawned) {
                this.child = undefined;
                this.buffer = Buffer.alloc(0);
            }

            // The process never started, so the caller should read it as "unavailable" and not
            // as a page that closed mid-call.
            this.failPending('the desktop companion is not available');
        });
        spawned.on('exit', (code) => {
            if (this.child !== spawned) {
                return;
            }
            this.child = undefined;
            this.buffer = Buffer.alloc(0);

            // Waiters otherwise sat here until their full budget expired, long after the host
            // had gone. The page call has to fail when the process that answers it is gone.
            this.failPending('the desktop companion closed', code);
        });

        // Writes to a dead child surface as an 'error' on stdin, which is unhandled by default.
        spawned.stdin.on('error', (error: Error) => {
            log.warn(`Stagehand host stdin: ${scrub(error.message)}`);
        });
        spawned.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
        spawned.stderr.on('data', (chunk: Buffer) => {
            const line = scrub(chunk.toString('utf8').trim());
            if (line) {
                log.warn(`stagehand-host: ${line}`);
            }
        });
        return true;
    }

    /** Every outstanding call fails now, with one message, instead of waiting for its timer. */
    private failPending(reason: string, code?: number | null): void {
        if (this.pending.size === 0) {
            return;
        }
        const suffix = code === undefined || code === null ? '' : ` (exit ${code})`;
        for (const waiter of this.pending.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(`${reason}${suffix}`));
        }
        this.pending.clear();
    }

    private request(method: string, params: Record<string, unknown>): Promise<unknown> {
        const id = this.nextId++;
        const actions = Array.isArray(params.actions) ? params.actions.length : 0;
        const budget = callTimeoutMs(method, actions);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('timeout'));
            }, budget);
            this.pending.set(id, {resolve, reject, timer});
            try {
                this.send({jsonrpc: '2.0', id, method, params});
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(new Error(messageOf(error, 'the desktop companion is not available')));
            }
        });
    }

    private send(message: unknown): void {
        if (!this.child || !this.child.stdin.writable) {
            throw new Error('the desktop companion is not available');
        }
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    private onData(chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        let newline = this.buffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.buffer.slice(0, newline).toString('utf8').replace(/\r$/, '');
            this.buffer = this.buffer.slice(newline + 1);
            if (line) {
                this.onMessage(line);
            }
            newline = this.buffer.indexOf('\n');
        }
    }

    private onMessage(body: string): void {
        let message: {id?: number; result?: unknown; error?: {message?: string}};
        try {
            message = JSON.parse(body);
        } catch {
            return;
        }
        if (message.id == null) {
            return;
        }
        const waiter = this.pending.get(message.id);
        if (!waiter) {
            return;
        }
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) {
            waiter.reject(new Error(scrub(message.error.message || 'step failed')));
            return;
        }
        waiter.resolve(message.result);
    }
}

const stagehandHost = new StagehandHost();
export default stagehandHost;
