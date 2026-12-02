// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import fs from 'fs';
import * as nodeModule from 'module';
import path from 'path';

import {app, BrowserWindow, dialog} from 'electron';

import {Logger} from 'common/log';

import {readCdpPort} from './cdpPort';
import {companionRoots} from './mcpLaunch';
import pageCompanion from './pageCompanion';
import {PageRecorder, type ClipEncoder, type RecordReport, RECORDER_UNAVAILABLE, type ScreencastSession} from './pageRecorder';
import {webuiKey} from './tabPick';

const log = new Logger('PageRecorder');

const CLIP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ENCODER_HTML = `<!doctype html><html><body><canvas id="c"></canvas><script>
var canvas = document.getElementById('c');
var ctx = canvas.getContext('2d');
var rec, stream, track, chunks = [], last = Promise.resolve(), mime = 'video/webm';
function stamp() {
  if (track && track.requestFrame) track.requestFrame();
}
window.recFrame = function (b64) {
  last = last.then(function () {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        if (!img.width || !img.height) { resolve(); return; }
        if (!rec) {
          canvas.width = img.width;
          canvas.height = img.height;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 0, 0);
          stream = canvas.captureStream(0);
          track = stream.getVideoTracks()[0];
          stamp();
          mime = (window.MediaRecorder && MediaRecorder.isTypeSupported('video/webm;codecs=vp8'))
            ? 'video/webm;codecs=vp8' : 'video/webm';
          rec = new MediaRecorder(stream, {mimeType: mime, videoBitsPerSecond: 8000000});
          rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
          rec.start(250);
          resolve();
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        stamp();
        resolve();
      };
      img.onerror = function () { resolve(); };
      img.src = 'data:image/jpeg;base64,' + b64;
    });
  });
  return last;
};
window.recStop = function () {
  return last.then(function () {
    if (!rec || rec.state === 'inactive') return '';
    return new Promise(function (resolve) {
      rec.onstop = function () {
        var blob = new Blob(chunks, {type: mime});
        var reader = new FileReader();
        reader.onload = function () {
          var text = String(reader.result || '');
          var cut = text.indexOf(',');
          resolve(cut >= 0 ? text.slice(cut + 1) : '');
        };
        reader.onerror = function () { resolve(''); };
        reader.readAsDataURL(blob);
        if (stream) stream.getTracks().forEach(function (item) { item.stop(); });
      };
      try {
        if (typeof rec.requestData === 'function') rec.requestData();
        rec.stop();
      } catch (e) { resolve(''); }
    });
  });
};
</script></body></html>`;

type CdpPage = {
    url: () => string;
    context: () => {newCDPSession: (page: CdpPage) => Promise<CdpSession>};
};

type CdpSession = {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    on: (event: 'Page.screencastFrame', handler: (event: {data?: string; sessionId: number}) => void) => void;
    detach: () => Promise<void>;
};

type CdpBrowser = {
    contexts: () => Array<{pages: () => CdpPage[]}>;
    on: (event: 'disconnected', handler: () => void) => void;
    close: () => Promise<void>;
};

type ChromiumLike = {
    connectOverCDP: (endpoint: string) => Promise<CdpBrowser>;
};

let connected: {endpoint: string; browser: CdpBrowser} | undefined;

type PlaywrightCandidate = {

    /** `package.json` whose directory the module is resolved and loaded from. */
    pkg: string;

    /** Package that exports `chromium`. */
    module: string;
};

/**
 * Where a bundled Playwright may live, best first.
 * <p>
 * `playwright-core` is a peer of Stagehand and a dependency of `@playwright/mcp`, and the two
 * disagree on the version (`^1.55.1` against a prerelease), so npm does not always hoist it to the
 * top of `node_modules`. Asking only for the hoisted copy is what made the recorder report "not
 * available" on an install that had Playwright all along: `playwright` stays at the top and
 * exports the same `chromium`, and the MCP copy is always beside the CLI we already launch.
 */
export function playwrightEntryCandidates(root: string): PlaywrightCandidate[] {
    const tree = path.join(root, 'node_modules');
    return [
        {pkg: path.join(tree, 'playwright-core', 'package.json'), module: 'playwright-core'},
        {pkg: path.join(tree, 'playwright', 'package.json'), module: 'playwright'},
        {pkg: path.join(tree, '@playwright', 'mcp', 'package.json'), module: 'playwright-core'},
    ];
}

function codedError(code: string, message: string): Error {
    const error = new Error(message);
    (error as Error & {code?: string}).code = code;
    return error;
}

function loadChromium(): ChromiumLike {
    const roots = companionRoots(process.resourcesPath, __dirname);
    const misses: string[] = [];
    for (const root of roots) {
        for (const candidate of playwrightEntryCandidates(root)) {
            if (!fs.existsSync(candidate.pkg)) {
                misses.push(`${candidate.pkg} (no such file)`);
                continue;
            }
            try {
                // Webpack rewrites a direct createRequire() call to undefined when the
                // path is not a literal. Look the factory up so the bundle keeps it.
                const factory = (nodeModule as unknown as Record<string, (from: string) => NodeRequire>).createRequire;
                const loaded = factory(candidate.pkg)(candidate.module) as {chromium?: ChromiumLike};
                if (loaded.chromium) {
                    return loaded.chromium;
                }
                misses.push(`${candidate.pkg} (no chromium export)`);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'error';
                misses.push(`${candidate.pkg} (${message.slice(0, 120)})`);
            }
        }
    }
    log.warn(`Playwright was not found. Tried ${misses.join(' | ')}`);
    throw codedError('playwright-missing', 'playwright missing');
}

async function connect(endpoint: string): Promise<CdpBrowser> {
    if (connected?.endpoint === endpoint) {
        return connected.browser;
    }
    let chromium: ChromiumLike;
    try {
        chromium = loadChromium();
    } catch {
        // The recorder cannot work on this install. Report it as its own failure so the panel
        // does not tell the user to try again on a page whose only problem is a missing library.
        throw codedError(RECORDER_UNAVAILABLE, 'recorder unavailable');
    }

    // Keep this socket for the life of the app. browser.close() on a
    // connectOverCDP session can close the attached Electron browser.
    const browser = await withTimeout(chromium.connectOverCDP(endpoint), 8000);
    connected = {endpoint, browser};
    browser.on('disconnected', () => {
        if (connected?.browser === browser) {
            connected = undefined;
        }
    });
    return browser;
}

function sameDocument(left: string, right: string): boolean {
    if (left === right) {
        return true;
    }
    try {
        const a = new URL(left);
        const b = new URL(right);
        const pathOf = (url: URL) => (url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname);
        return a.origin === b.origin && pathOf(a) === pathOf(b) && a.search === b.search;
    } catch {
        return false;
    }
}

function pickPage(browser: CdpBrowser, pageUrl: string): CdpPage | undefined {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const exact = pages.find((page) => sameDocument(page.url(), pageUrl));
    if (exact) {
        return exact;
    }
    const key = webuiKey(pageUrl);
    if (!key) {
        return undefined;
    }
    const soft = pages.filter((page) => webuiKey(page.url()) === key);
    return soft.length === 1 ? soft[0] : undefined;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), ms);
        work.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error: unknown) => {
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error('error'));
        });
    });
}

async function openCdpSession(endpoint: string, pageUrl: string): Promise<ScreencastSession | undefined> {
    const browser = await connect(endpoint);
    const page = pickPage(browser, pageUrl);
    if (!page) {
        return undefined;
    }
    const session = await page.context().newCDPSession(page);
    let onFrame: ((jpeg: Buffer) => void) | undefined;
    let stopped = false;
    session.on('Page.screencastFrame', (event) => {
        session.send('Page.screencastFrameAck', {sessionId: event.sessionId}).catch(() => undefined);
        if (!event.data || !onFrame) {
            return;
        }
        onFrame(Buffer.from(event.data, 'base64'));
    });
    return {
        start: async (cb) => {
            onFrame = cb;
            await session.send('Page.enable').catch(() => undefined);
            await session.send('Page.startScreencast', {
                format: 'jpeg',
                quality: 85,
                maxWidth: 2560,
                maxHeight: 1440,
                everyNthFrame: 1,
                fromSurface: false,
            });
        },
        stop: async () => {
            onFrame = undefined;
            if (stopped) {
                return;
            }
            stopped = true;
            await session.send('Page.stopScreencast').catch(() => undefined);
        },
        close: async () => {
            onFrame = undefined;
            if (!stopped) {
                stopped = true;
                await session.send('Page.stopScreencast').catch(() => undefined);
            }
            await session.detach().catch(() => undefined);
        },
    };
}

/**
 * The hidden `BrowserWindow` that turns screencast frames into a webm. Exported for its close
 * policy: destroying a window whose page is still loading killed the whole process.
 */
export class CanvasEncoder implements ClipEncoder {
    private win: BrowserWindow | undefined;
    private closed = false;
    private pending = 0;
    private chain: Promise<void> = Promise.resolve();
    private readonly ready: Promise<void>;

    constructor() {
        // `open()` can fail (the hidden page is not reachable for any reason). The failure is kept
        // in `ready`, which every push and finish awaits: a rejected load that nobody awaits is an
        // unhandled rejection, and that is what surfaced as the "app quit unexpectedly" dialog.
        this.ready = this.open().catch((error: Error) => {
            log.warn(`Encoder window could not be opened: ${error?.message ?? error}`);
            this.destroy();
        });
    }

    push(jpeg: Buffer): void {
        if (this.closed || this.pending >= 4 || !jpeg.length) {
            return;
        }
        this.pending += 1;
        const payload = JSON.stringify(jpeg.toString('base64'));
        this.chain = this.chain.then(async () => {
            try {
                await this.ready;
                if (this.closed || !this.win || this.win.isDestroyed()) {
                    return;
                }
                await this.win.webContents.executeJavaScript(`window.recFrame(${payload})`);
            } finally {
                this.pending -= 1;
            }
        }).then(() => undefined, () => undefined);
    }

    async finish(): Promise<Buffer> {
        try {
            await this.ready;
            await this.chain;
            if (this.closed || !this.win || this.win.isDestroyed()) {
                return Buffer.alloc(0);
            }
            const data = await this.win.webContents.executeJavaScript('window.recStop()');
            return typeof data === 'string' && data ? Buffer.from(data, 'base64') : Buffer.alloc(0);
        } finally {
            this.destroy();
        }
    }

    async cancel(): Promise<void> {
        this.destroy();
    }

    /**
     * Close the hidden window, but never while its page is still loading.
     * <p>
     * Destroying a `BrowserWindow` whose `loadURL` has not settled takes the whole Electron process
     * down: loading a `data:` page, then destroying the window before it finished, exited with
     * STATUS_ACCESS_VIOLATION and left the "app quit unexpectedly" dialog behind. Stopping a
     * recording right after pressing record is exactly that race, because the encoder window is
     * still loading. Deferring to `did-stop-loading` was measured to be safe, so a close requested
     * mid-load waits for the page instead of pulling the window from under it.
     */
    private destroy(): void {
        this.closed = true;
        const win = this.win;
        this.win = undefined;
        if (!win || win.isDestroyed()) {
            return;
        }
        if (win.webContents.isLoading()) {
            win.webContents.once('did-stop-loading', () => {
                if (!win.isDestroyed()) {
                    win.destroy();
                }
            });
            return;
        }
        win.destroy();
    }

    private async open(): Promise<void> {
        const win = new BrowserWindow({
            show: false,
            focusable: false,
            skipTaskbar: true,
            paintWhenInitiallyHidden: true,
            width: 1280,
            height: 720,
            webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                backgroundThrottling: false,
                offscreen: true,
            },
        });
        this.win = win;
        win.webContents.setBackgroundThrottling(false);
        if (this.closed) {
            this.destroy();
            return;
        }
        await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(ENCODER_HTML)}`);
        if (this.closed) {
            this.destroy();
        }
    }
}

function recordingsDir(): string {
    return path.join(app.getPath('userData'), 'page-recordings');
}

function clipFile(id: string): string | undefined {
    if (!CLIP_ID.test(id)) {
        return undefined;
    }
    return path.join(recordingsDir(), `${id}.webm`);
}

function saveClip(id: string, body: Buffer): {bytes: number} {
    const file = clipFile(id);
    if (!file) {
        throw new Error('bad id');
    }
    fs.mkdirSync(recordingsDir(), {recursive: true});
    fs.writeFileSync(file, body);
    return {bytes: body.length};
}

function readClip(id: string): Buffer | undefined {
    const file = clipFile(id);
    if (!file || !fs.existsSync(file)) {
        return undefined;
    }
    return fs.readFileSync(file);
}

function clearClips(): void {
    const dir = recordingsDir();
    if (!fs.existsSync(dir)) {
        return;
    }
    for (const name of fs.readdirSync(dir)) {
        if (!name.toLowerCase().endsWith('.webm')) {
            continue;
        }
        try {
            fs.unlinkSync(path.join(dir, name));
        } catch (error) {
            log.warn('Could not delete recording', name, error);
        }
    }
}

function suggestedRecordingName(now: Date): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const clock = `${pad(now.getHours())}${pad(now.getMinutes())}`;
    return `page-recording-${day}-${clock}.webm`;
}

async function exportClip(id: string): Promise<RecordReport> {
    const file = clipFile(id);
    if (!file || !fs.existsSync(file)) {
        return {ok: false, kind: 'record', error: 'missing'};
    }
    const options = {
        title: 'Save recording',
        defaultPath: path.join(app.getPath('downloads'), suggestedRecordingName(new Date())),
        filters: [{name: 'WebM video', extensions: ['webm']}],
    };
    const parent = BrowserWindow.getFocusedWindow();
    const chosen = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (chosen.canceled || !chosen.filePath) {
        return {ok: false, kind: 'record', error: 'cancelled'};
    }
    const target = chosen.filePath.toLowerCase().endsWith('.webm') ? chosen.filePath : `${chosen.filePath}.webm`;
    try {
        await fs.promises.copyFile(file, target);
    } catch (error) {
        log.warn('Could not copy the recording', error);
        return {ok: false, kind: 'record', error: 'save-failed'};
    }
    return {ok: true, kind: 'record', id};
}

const recorder = new PageRecorder({
    readPort: () => readCdpPort(),
    activeUrl: () => pageCompanion.webuiUrl(),
    openSession: (endpoint, pageUrl) => openCdpSession(endpoint, pageUrl),
    openEncoder: () => new CanvasEncoder(),
    save: saveClip,
    read: readClip,
    exportFile: exportClip,
    clearFiles: clearClips,
    now: () => Date.now(),
    schedule: (ms, fn) => {
        const timer = setTimeout(() => {
            Promise.resolve(fn()).catch(() => undefined);
        }, ms);
        return {cancel: () => clearTimeout(timer)};
    },
});

export async function shutdownPageRecorder(): Promise<void> {
    await recorder.handle({op: 'stop'}).catch(() => undefined);
    await recorder.handle({op: 'clear'}).catch(() => undefined);
}

export async function clearPageRecordings(): Promise<void> {
    await recorder.handle({op: 'clear'}).catch(() => undefined);
}

export default recorder;
