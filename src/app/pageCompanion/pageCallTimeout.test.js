// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    callTimeoutMs,
    observeSeconds,
    PAGE_MAX_ACTIONS,
    PAGE_OBSERVE_SECONDS,
    PAGE_OPEN_SECONDS,
    PAGE_STEP_SECONDS,
    replaySeconds,
} from 'app/pageCompanion/pageCallTimeout';

const hostRules = require('../../../resources/page-companion/stagehandRules.js');

describe('page companion call timeouts', () => {
    it('keeps the same budgets as the host', () => {
        // The main process and the host run in different runtimes. A budget that drifts is a
        // timeout reported while the host is still working.
        expect(hostRules.PAGE_MAX_ACTIONS).toBe(PAGE_MAX_ACTIONS);
        expect(hostRules.PAGE_STEP_SECONDS).toBe(PAGE_STEP_SECONDS);
        expect(hostRules.PAGE_OBSERVE_SECONDS).toBe(PAGE_OBSERVE_SECONDS);
    });

    it('budgets a replay per action so a multi-step template is not cut short', () => {
        const twoSteps = (PAGE_OPEN_SECONDS + (3 * PAGE_STEP_SECONDS)) * 1000;
        expect(callTimeoutMs('stagehand.run', 2)).toBeGreaterThan(twoSteps);
        expect(callTimeoutMs('stagehand.run', 2)).toBeLessThan(twoSteps + 20000);
        expect(callTimeoutMs('stagehand.run', 10)).toBeGreaterThan(callTimeoutMs('stagehand.run', 2));
    });

    it('never budgets beyond the action cap, and an unknown count uses the cap', () => {
        expect(replaySeconds(PAGE_MAX_ACTIONS + 50)).toBe(replaySeconds(PAGE_MAX_ACTIONS));
        expect(replaySeconds(0)).toBe(replaySeconds(PAGE_MAX_ACTIONS));
    });

    it('gives observe more room than one act, and a plain call the least', () => {
        expect(callTimeoutMs('stagehand.observe')).toBeGreaterThan((observeSeconds() * 1000) - 1);
        expect(callTimeoutMs('stagehand.close')).toBeLessThan(callTimeoutMs('stagehand.observe'));
    });
});
