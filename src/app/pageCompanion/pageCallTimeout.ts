// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * How long the main process waits for one page-companion call.
 *
 * The numbers mirror `resources/page-companion/stagehandRules.js` and
 * `BrowserTemplateRunner` in the iDempiere plugin. A single flat timeout used to sit below what
 * the host itself allows for one act, so a slow model or a long template was reported as
 * "step failed" by the caller while the host was still working.
 */

export const PAGE_OPEN_SECONDS = 25;
export const PAGE_STEP_SECONDS = 20;
export const PAGE_MAX_ACTIONS = 20;
export const PAGE_OBSERVE_SECONDS = 120;

/** Slack for process start, close, and writing the reply. */
const CALL_MARGIN_MS = 15000;

function actionsOf(actionCount: number): number {
    if (!Number.isFinite(actionCount) || actionCount <= 0) {
        return PAGE_MAX_ACTIONS;
    }
    return Math.min(Math.floor(actionCount), PAGE_MAX_ACTIONS);
}

function secondsToMs(seconds: number): number {
    return (seconds * 1000) + CALL_MARGIN_MS;
}

/** Whole seconds a replay may take: the open, every act, and the closing extract. */
export function replaySeconds(actionCount: number): number {
    const steps = actionsOf(actionCount);
    return PAGE_OPEN_SECONDS + (PAGE_STEP_SECONDS * steps) + PAGE_STEP_SECONDS;
}

/** Whole seconds one observe may take: the open, connect, the model call, and close. */
export function observeSeconds(): number {
    return PAGE_OPEN_SECONDS + PAGE_OBSERVE_SECONDS;
}

/**
 * Longest a recording may run.
 * <p>
 * Recording is bounded by the user, not by a step budget: the host stops at this deadline and
 * returns whatever was captured so far. It is deliberately generous — a person filling three
 * fields and clicking refresh is not the same as an unattended call — and the plugin's own
 * action cap still refuses more than {@code PAGE_MAX_ACTIONS} steps.
 */
export const PAGE_RECORD_SECONDS = 600;

/** Milliseconds to wait for one host call. Unknown methods get the shortest budget. */
export function callTimeoutMs(method: string, actionCount = 0): number {
    if (method === 'stagehand.run') {
        return secondsToMs(replaySeconds(actionCount));
    }
    if (method === 'stagehand.observe') {
        return secondsToMs(observeSeconds());
    }
    if (method === 'stagehand.record') {
        // The recording deadline plus the connect and close around it.
        return secondsToMs(PAGE_RECORD_SECONDS + PAGE_OPEN_SECONDS);
    }
    if (method === 'stagehand.record.stop') {
        // One page lookup and one evaluate; the host gives up on the socket after 5 seconds.
        return secondsToMs(10);
    }
    return secondsToMs(PAGE_OPEN_SECONDS);
}
