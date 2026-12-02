// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * The encoder's close policy.
 *
 * Destroying a `BrowserWindow` whose `loadURL` has not settled took the whole Electron process
 * down (STATUS_ACCESS_VIOLATION, then the "app quit unexpectedly" dialog), and stopping a
 * recording right after pressing record is exactly that race. This pins the two behaviours that
 * were measured against Electron 43: a close requested mid-load is deferred, and a failed load
 * does not become an unhandled rejection.
 */

import path from 'path';

const mockWebContents = {
    isLoading: jest.fn(() => false),
    once: jest.fn(),
    setBackgroundThrottling: jest.fn(),
    executeJavaScript: jest.fn(),
};

const mockWindow = {
    isDestroyed: jest.fn(() => false),
    destroy: jest.fn(),
    loadURL: jest.fn(() => Promise.resolve()),
    webContents: mockWebContents,
};

jest.mock('electron', () => ({
    app: {
        getPath: jest.fn(() => '/tmp'),
    },
    BrowserWindow: jest.fn(() => mockWindow),
    dialog: {},
}));

jest.mock('common/log', () => ({
    Logger: jest.fn(() => ({warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn()})),
}));

jest.mock('app/pageCompanion/pageCompanion', () => ({__esModule: true, default: {webuiUrl: () => undefined}}));
jest.mock('app/pageCompanion/cdpPort', () => ({readCdpPort: () => undefined}));
jest.mock('app/pageCompanion/mcpLaunch', () => ({companionRoots: () => []}));
jest.mock('app/pageCompanion/tabPick', () => ({webuiKey: () => ''}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {CanvasEncoder, playwrightEntryCandidates} = require('app/pageCompanion/pageRecorderHost');

describe('playwright loading', () => {
    /**
     * npm does not hoist `playwright-core` on every install: Stagehand peers it at `^1.55.1` while
     * `@playwright/mcp` pins a prerelease, so the two copies end up nested. Probing only the
     * hoisted path is what reported "Page recorder is not available" on an install that had
     * Playwright all along, so the order of the fallbacks is pinned here.
     */
    it('offers the hoisted core, then playwright, then the MCP copy', () => {
        const candidates = playwrightEntryCandidates('/opt/app/page-companion');
        const tree = path.join('/opt/app/page-companion', 'node_modules');
        expect(candidates).toEqual([
            {pkg: path.join(tree, 'playwright-core', 'package.json'), module: 'playwright-core'},
            {pkg: path.join(tree, 'playwright', 'package.json'), module: 'playwright'},
            {pkg: path.join(tree, '@playwright', 'mcp', 'package.json'), module: 'playwright-core'},
        ]);
    });

    it('never asks a candidate for a package it does not depend on', () => {
        const modules = playwrightEntryCandidates('/opt/app/page-companion').
            map((candidate) => candidate.module);
        expect(new Set(modules)).toEqual(new Set(['playwright-core', 'playwright']));
    });
});

describe('canvas encoder window', () => {
    beforeEach(() => {
        mockWebContents.isLoading.mockReturnValue(false);
        mockWindow.isDestroyed.mockReturnValue(false);
    });

    it('defers the destroy while the hidden page is still loading', async () => {
        mockWebContents.isLoading.mockReturnValue(true);
        const encoder = new CanvasEncoder();
        const stop = encoder.cancel();
        await stop;

        // The window must stay alive until the page settles: destroying it mid-load killed the
        // process, which is what the "app quit unexpectedly" dialog was reporting.
        expect(mockWindow.destroy).not.toHaveBeenCalled();
        expect(mockWebContents.once).toHaveBeenCalledWith('did-stop-loading', expect.any(Function));

        const afterLoad = mockWebContents.once.mock.calls.find(([event]) => event === 'did-stop-loading')[1];
        afterLoad();
        expect(mockWindow.destroy).toHaveBeenCalledTimes(1);
    });

    it('destroys straight away when the page is already loaded', async () => {
        const encoder = new CanvasEncoder();
        await encoder.cancel();

        expect(mockWebContents.once).not.toHaveBeenCalled();
        expect(mockWindow.destroy).toHaveBeenCalledTimes(1);
    });

    it('keeps a failed load from becoming an unhandled rejection', async () => {
        mockWindow.loadURL.mockImplementationOnce(() => Promise.reject(new Error('ERR_FAILED')));
        const encoder = new CanvasEncoder();

        // finish() is what the recorder calls when encoding cannot happen; an unhandled rejection
        // here is the dialog the user saw, so this must resolve with an empty clip instead.
        await expect(encoder.finish()).resolves.toEqual(Buffer.alloc(0));
    });
});
