// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {readCdpPort} from './cdpPort';
import pageCompanion from './pageCompanion';
import stagehandHost from './stagehandHost';

type FrozenAction = {
    description?: string;
    method?: string;
    selector?: string;
    arguments?: string[];
    seq?: number;
    /**
     * Marks carried next to the selector for the repair path, not executed: the column
     * (instanceName), the button name, and an icon button's visible title. Kept in this type so a
     * reader of the replay body does not think they may be dropped on the way in.
     */
    column?: string;
    button?: string;
    title?: string;
};

type PageReport = {
    ok: boolean;
    title?: string;
    text?: string;
    error?: string;
    message?: string;
    actions?: FrozenAction[];
    steps?: Array<{seq: number; ok: boolean; description?: string; error?: string}>;
    extractError?: string;
    /** Steps that had no stable control and were left out of the recording. */
    dropped?: string[];
    /** True when the last edit removed an unstable action from the page. */
    stopped?: boolean;
};

export type ReplayBody = {
    actions: FrozenAction[];
    variables?: Record<string, string>;
};

function preferredUrl(): string {
    // The tab reader is bound by the main process, so this module does not import TabManager and
    // does not add a second edge to the pageCompanion -> tabManager cycle.
    try {
        return pageCompanion.webuiUrl() || '';
    } catch {
        return '';
    }
}

/**
 * One host reply, as a page report.
 * <p>
 * A reply that is not an object is not "a step failed" — nothing was attempted. Saying so would
 * send the operator to re-record a template whose steps never ran, so the wording is about the
 * call, and the host's own text is kept when it sent one.
 */
function asReport(value: unknown): PageReport {
    if (value === null || value === undefined) {
        return {ok: false, error: 'the desktop companion did not answer'};
    }
    if (typeof value !== 'object') {
        return {ok: false, error: `the desktop companion sent an unreadable reply: ${String(value).slice(0, 200)}`};
    }
    return value as PageReport;
}

/**
 * One attach replays every frozen action and returns the window caption and grid rows.
 * The main process does not load Stagehand, and a replay never calls a model.
 *
 * @param body      the frozen actions and the slot values
 * @param onProgress called between steps; the subscription is removed when the run ends, so a
 *                   caller does not have to remember to detach it
 */
export async function replayFrozen(body: ReplayBody, onProgress?: (params: unknown) => void): Promise<PageReport> {
    const port = readCdpPort();
    if (!port) {
        return {ok: false, error: 'cdp is not open'};
    }
    const detach = onProgress ? stagehandHost.onProgress(onProgress) : () => undefined;
    try {
        const result = await stagehandHost.call('stagehand.run', {
            actions: body.actions || [],
            variables: body.variables || {},
            port,
            preferredUrl: preferredUrl(),
        });
        return asReport(result);
    } finally {
        // The next run must not inherit this one's listener: the page that started it may already
        // be gone, and its callback would touch a detached card.
        detach();
    }
}

/**
 * Record the steps the user performs in the open webui window.
 * <p>
 * No model is involved: the page reports the controls that were touched and this returns them
 * as frozen actions. The plugin decides whether they may be saved.
 */
export async function recordSteps(body: {durationMs?: number; slot?: string; endpoint?: string; token?: string}): Promise<PageReport> {
    const port = readCdpPort();
    if (!port) {
        return {ok: false, error: 'cdp is not open', actions: []};
    }
    const result = await stagehandHost.call('stagehand.record', {
        port,
        preferredUrl: preferredUrl(),
        durationMs: body && body.durationMs ? body.durationMs : undefined,
        slot: body && body.slot ? body.slot : '',
        // Present only when the panel minted a capture token: the host then makes one observation
        // after the stop for the steps that had no stable mark.
        endpoint: body && body.endpoint ? body.endpoint : '',
        token: body && body.token ? body.token : '',
    });
    return asReport(result);
}

/**
 * End a recording that is already running.
 * <p>
 * Without this the only way out was the page's own banner or the recording deadline, so a user who
 * finished the steps had nothing to press and the panel kept saying "recording" until the deadline.
 * A page with no recording is not an error: it usually means the recording ended on its own a
 * moment earlier.
 */
export async function stopRecordSteps(): Promise<PageReport> {
    const port = readCdpPort();
    if (!port) {
        return {ok: false, error: 'cdp is not open'};
    }
    const result = await stagehandHost.call('stagehand.record.stop', {
        port,
        preferredUrl: preferredUrl(),
    });
    return asReport(result);
}

export type ObserveBody = {
    instruction: string;

    /** Absolute URL of the plugin endpoint that runs the one capture inference. */
    endpoint: string;

    /** Short-lived session token for this capture. Never logged. */
    token: string;
};

/**
 * One observe of the open webui page.
 * <p>
 * The inference runs on the server, so the model key never enters this process: the request carries
 * the caller's short-lived token instead, and the server uses the credential it already holds. The
 * host builds the page's accessibility tree here and sends only text.
 */
export async function observeSurface(body: ObserveBody): Promise<PageReport> {
    const port = readCdpPort();
    if (!port) {
        return {ok: false, error: 'cdp is not open'};
    }
    if (!body || !body.endpoint || !body.token) {
        return {ok: false, error: 'capture model is not configured'};
    }
    const result = await stagehandHost.call('stagehand.observe', {
        instruction: body.instruction,
        port,
        preferredUrl: preferredUrl(),
        endpoint: body.endpoint,
        token: body.token,
    });
    return asReport(result);
}
