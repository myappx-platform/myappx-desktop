// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createInterface} from 'readline';

import {
    actionProblem,
    classifyObserveError,
    clipMark,
    controlSelector,
    GRID_SETTLE_MS,
    GRID_SETTLE_POLL_MS,
    gridSettleDecision,
    isPositionSelector,
    selectorMatchesMark,
    alignVariables,
    isShell,
    missingSlots,
    observeStop,
    PAGE_MAX_ACTIONS,
    PAGE_OBSERVE_SECONDS,
    PAGE_STEP_SECONDS,
    RECEIPT_BUSY_SELECTOR,
    RECEIPT_CELL_SELECTOR,
    RECEIPT_COLUMN_SELECTOR,
    RECEIPT_GRID_SELECTOR,
    RECEIPT_PLAIN_CELL_SELECTOR,
    RECEIPT_ROW_SELECTOR,
    ROW_EDITOR_SELECTOR,
    OPTION_ROW_SELECTOR,
    pickOption,
    pickTargetWindow,
    pickWebuiPage,
    receiptSelector,
    receiptTable,
    receiptTitle,
    recordedDescription,
    recordedMethod,
    recordedTextSlot,
    recordedSelectSlot,
    rememberSelect,
    scopeSelector,
    withoutFocusClicks,
    scrub,
    selectDescription,
    stableSelector,
    stagehandMethod,
    stopRequestFresh,
} from './stagehandRules.js';
import {inferenceOptions, ServerLlmClient} from './serverLlmClient.js';

/** The label Stagehand records in metrics and caches. The client itself answers every call. */
const MODEL_NAME = 'openai/deepseek-flash';

/**
 * Whether a recording call is running right now.
 * <p>
 * A stop is only meaningful for a recording that has not answered yet. Without this a press that
 * arrives just after the reply is posted would still reach the page and leave a stop behind for
 * the next recording.
 */
let recordingInFlight = false;

/**
 * The close of a run's CDP session, once that run has already answered.
 * <p>
 * A replay is finished when its receipt is read, but detaching is several round trips with nothing
 * left to read. The close is started in the run's `finally` and awaited here, so the next run starts
 * from a released session without the finished card paying for the teardown.
 */
let pendingClose = Promise.resolve();

/**
 * The server gives up on the model call after 120s. The client must not abort first, or every
 * failure reads as a local timeout and the server's own sentence (key rejected, rate limited,
 * HTTP 500) never reaches the user.
 */
const CAPTURE_TIMEOUT_SLACK_MS = 15000;

/** Replay never calls a model. The stub exists so init does not load a provider key. */
const replayClient = {
    type: 'openai',
    modelName: 'replay',
    clientOptions: {},
    hasVision: false,
    getLanguageModel() {
        throw new Error('replay does not call a model');
    },
};

/**
 * The capture client: one model call, forwarded to the server.
 *
 * A capture makes exactly one inference. Sending it to the server means the DeepSeek key never
 * leaves the server, so this process needs no credential of any kind. The token is a short-lived
 * session JWT supplied by the panel for this capture only; it is never written anywhere.
 */
function modelOptions(params) {
    const endpoint = typeof params === 'object' && params && params.endpoint ? String(params.endpoint).trim() : '';
    const token = typeof params === 'object' && params && params.token ? String(params.token).trim() : '';
    if (!endpoint || !token) {
        return undefined;
    }
    return new ServerLlmClient({
        endpoint,
        token,
        timeoutMs: (PAGE_OBSERVE_SECONDS * 1000) + CAPTURE_TIMEOUT_SLACK_MS,
    });
}

async function browserSocket(port) {
    let response;
    try {
        response = await fetch(`http://127.0.0.1:${port}/json/version`);
    } catch (error) {
        throw new Error('the browser is not reachable');
    }
    if (!response.ok) {
        throw new Error('the browser is not reachable');
    }
    const body = await response.json();
    if (!body.webSocketDebuggerUrl) {
        throw new Error('cdp browser websocket missing');
    }
    return body.webSocketDebuggerUrl;
}

async function openSession(port, withModel, params) {
    return openSessionWith(port, withModel ? modelOptions(params) : undefined);
}

/**
 * Attach to the running browser.
 *
 * Stagehand only honours a custom inference client through `llmClient`; a value in `model` is read
 * as a model name plus client options and, for an object, ends up asking the environment for a
 * provider key. `model` is passed only as a label so metrics and caches keep the real model name.
 */
async function openSessionWith(port, client) {
    const cdpUrl = await browserSocket(port);
    const imported = await import('@browserbasehq/stagehand');
    const options = {
        env: 'LOCAL',
        disableAPI: true,
        selfHeal: false,
        verbose: 0,
        disablePino: true,
        logInferenceToFile: false,
        logger: () => undefined,
        localBrowserLaunchOptions: {
            cdpUrl,
            connectTimeoutMs: 20000,
        },
    };
    const inference = client || replayClient;
    // The label, not the client, goes in `model`. Replay keeps its own name so a log line still
    // says the call never reached a provider.
    Object.assign(options, inferenceOptions(inference, client ? MODEL_NAME : replayClient.modelName));
    const stagehand = new imported.Stagehand(options);
    await stagehand.init();
    return stagehand;
}

function pageUrl(page) {
    try {
        return page.url();
    } catch {
        return '';
    }
}

/** Whether this page is the ZK webui a replay may act in. */
function isWebuiPage(page) {
    const url = pageUrl(page);
    return Boolean(url) && url.includes('/webui') && !isShell(url);
}

/**
 * How long a replay may reuse the CDP session it left attached.
 *
 * Short on purpose: the session outlives the run only long enough for a second press on the same
 * chip, which is what a retry or a "run it again" click looks like. Anything longer holds a
 * connection to a page the operator has moved away from.
 */
const REPLAY_SESSION_IDLE_MS = 5 * 60 * 1000;

/** The session the last run left attached, so the next one does not pay for `init()`. */
let replaySession = null;

/**
 * How long to wait for a combobox's option list to appear, and how often to look.
 *
 * ZK builds the list on the client from the widget's own item data, so there is no request to wait
 * on: the popup is there a frame or two after the press. Polling covers a slow machine without
 * making a fast one wait, and the budget is small enough to stay well inside a step's twenty
 * seconds even when the popup never opens at all.
 */
const SELECT_POPUP_OPEN_MS = 1200;

/**
 * How long the option rows have to keep the same text before they are read.
 *
 * A plain combobox renders all its rows at once, so this returns on the first stable look. A
 * filter-style dropdown redraws as the user types: it shows the old rows first, and reading those
 * would look like "the option is not there" while the new list was still on its way. One quiet
 * interval is what separates "these are the rows" from "these are last frame's rows".
 */
const SELECT_POPUP_SETTLE_MS = 2500;

/** How often either wait above looks at the page. */
const SELECT_POPUP_INTERVAL_MS = 50;

/**
 * The classes a ZK option row carries when it is disabled.
 *
 * `Comboitem.domClass_` appends `.z-comboitem-disabled` for `setDisabled(true)`, and a disabled row
 * does nothing when pressed — `doClick_` returns before selecting. A row like that is not a value
 * this template can choose, so the reader leaves it out of the list entirely: the step then reports
 * the stored value as unavailable, which is the truth, instead of pressing the row and calling the
 * choice done while the field kept its old value.
 */
const OPTION_DISABLED_CLASSES = 'z-comboitem-disabled z-listitem-disabled';

/**
 * Whether a cached replay session can act again.
 * <p>
 * Stagehand's Page has `url()` and `close()`, not Playwright's `isClosed()`.
 * Calling that missing method threw on the second run and failed it before the first click. A
 * page Stagehand has closed is simply absent from `context.pages()`. Any throw here means
 * the cache is stale: the caller drops it and opens a fresh session, so a failed check never
 * fails the run.
 *
 * @param {object|null} cached the session the previous run left attached
 * @param {string} port the browser this run is attaching to
 * @returns {boolean}
 */
function replaySessionReusable(cached, port) {
    try {
        if (!cached || cached.port !== port || !cached.stagehand || !cached.page) {
            return false;
        }
        if (Date.now() - cached.at > REPLAY_SESSION_IDLE_MS) {
            return false;
        }
        const open = cached.stagehand.context.pages();
        if (!Array.isArray(open) || !open.includes(cached.page)) {
            return false;
        }
        return isWebuiPage(cached.page);
    } catch {
        return false;
    }
}

/**
 * Take the CDP session a replay should act in, reusing the previous one when it is still good.
 * <p>
 * `openSession` runs `browserSocket` plus `stagehand.init()`, several round trips that the card
 * shows as "reading the result" before the first click even starts. A run that already has a
 * session on the same browser and the same page has nothing to set up.
 * <p>
 * Only a run that finished cleanly leaves its session behind: any failure closes it, so a template
 * that broke the page cannot poison the next run. The check here is not a repair — a stale session
 * is dropped and a fresh one opened, never silently retried.
 *
 * @returns {Promise<{port: string, stagehand: object, page: object, at: number}>}
 */
async function acquireReplaySession(port, preferredUrl) {
    const cached = replaySession;
    replaySession = null;
    if (replaySessionReusable(cached, port)) {
        return cached;
    }
    // The cache was taken out above. Closing it and attaching again without waiting leaves two
    // CDP clients on the same browser: the old socket is still detaching while init() attaches.
    if (cached && cached.stagehand) {
        closeInBackground(cached.stagehand);
        await pendingClose;
    }
    const stagehand = await openSession(port, false);
    return {port, stagehand, page: choosePage(stagehand, preferredUrl), at: Date.now()};
}

function choosePage(stagehand, preferredUrl) {
    const pages = stagehand.context.pages().map((page) => ({page, url: pageUrl(page)}));
    const picked = pickWebuiPage(pages, preferredUrl);
    return picked ? picked.page : null;
}

/**
 * The roots a recording or a replay may act inside.
 * <p>
 * `.z-window` covers a form and an info window, which are ZK Windows. It does not cover a standard
 * data window (its content is a Vlayout) or a workflow panel (a Borderlayout), so those two
 * surfaces had no candidate at all and every recording there failed with "the window did not
 * appear". A tab panel is the other place a surface lives, so it is a candidate too.
 * <p>
 * Passed into each `evaluate` rather than read from the module scope: the page cannot see this
 * file's constants.
 */
const ACTIVE_ROOT_SELECTOR = '.z-window, .z-tabpanel';

/**
 * Mark the window the user is working in and answer its caption plus a token.
 * <p>
 * The marker is what scopes replay and recording. Choosing by document order made a lookup dialog
 * the active window whenever one was open, so the marker landed on the dialog and every click on
 * the form fell outside it. {@link pickTargetWindow} prefers a window that has editable fields.
 * <p>
 * A tab panel showing a background tab is kept in the DOM with `display: none`, so the visibility
 * check that already skipped hidden windows skips it too.
 */
async function activeWindow(page) {
    const candidates = await page.evaluate((rootSelector) => {
        // The selected tab's label lives under `.z-tabs`, a sibling of `.z-tabpanels`, so it is
        // never a descendant of the panel that holds it. Walking out to the tabbox is the only way
        // a surface with no window caption gets its name. Defined inside the evaluate because the
        // page cannot import; activeWindow uses the same spelling twice.
        const tabCaptionOf = (node) => {
            if (!node) {
                return '';
            }
            const panel = node.closest ? (node.closest('.z-tabpanel') || node) : node;
            const tabbox = panel.closest ? panel.closest('.z-tabbox') : null;
            const own = node.querySelector ? node.querySelector('.z-tab-selected .z-tab-text') : null;
            const fromBox = tabbox ? tabbox.querySelector('.z-tabs .z-tab-selected .z-tab-text') : null;
            const el = own || fromBox;
            return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
        };
        return Array.from(document.querySelectorAll(rootSelector)).map((el, index) => {
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            if (style.display === 'none' || style.visibility === 'hidden' || !el.getClientRects().length) {
                return {index, visible: false};
            }
            const captionEl = el.querySelector('.z-caption-content, .z-window-header');

            // A tab panel has no window caption; its tab label is the name the operator reads.
            const tabCaption = tabCaptionOf(el);
            return {
                index,
                visible: true,
                caption: captionEl ? (captionEl.textContent || '').replace(/\s+/g, ' ').trim() : tabCaption,
                fields: el.querySelectorAll('input[instanceName], textarea[instanceName]').length,
                zIndex: Number(style.zIndex) || 0,
                area: Math.round(rect.width) * Math.round(rect.height),
            };
        });
    }, ACTIVE_ROOT_SELECTOR);
    const visible = (candidates || []).filter((entry) => entry && entry.visible);
    const chosen = pickTargetWindow(visible);
    if (chosen < 0) {
        return {caption: '', token: '', fields: 0};
    }
    const index = visible[chosen].index;
    const token = `myappx-window-${Date.now()}`;
    const marked = await page.evaluate((payload) => {
        const tabCaptionOf = (node) => {
            if (!node) {
                return '';
            }
            const panel = node.closest ? (node.closest('.z-tabpanel') || node) : node;
            const tabbox = panel.closest ? panel.closest('.z-tabbox') : null;
            const own = node.querySelector ? node.querySelector('.z-tab-selected .z-tab-text') : null;
            const fromBox = tabbox ? tabbox.querySelector('.z-tabs .z-tab-selected .z-tab-text') : null;
            const el = own || fromBox;
            return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
        };
        document.querySelectorAll('[data-myappx-active]').forEach((el) => {
            el.removeAttribute('data-myappx-active');
        });
        const found = Array.from(document.querySelectorAll(payload.rootSelector))[payload.index];
        if (!found) {
            return '';
        }

        // A tab panel that holds a ZK Window is a form or an info window: mark that window, not
        // the panel, so the marker stays on the surface whose caption the operator reads.
        const inner = found.firstElementChild;
        const holdsWindow = inner && inner.classList.contains('z-window');
        const target = found.classList.contains('z-tabpanel') && holdsWindow ? inner : found;
        target.setAttribute('data-myappx-active', payload.token);
        const captionEl = target.querySelector('.z-caption-content, .z-window-header');
        if (captionEl) {
            return (captionEl.textContent || '').replace(/\s+/g, ' ').trim();
        }
        return tabCaptionOf(target);
    }, {index, token, rootSelector: ACTIVE_ROOT_SELECTOR});
    return {caption: marked || '', token, fields: visible[chosen].fields || 0};
}

async function waitForWindow(page) {
    const deadline = Date.now() + 8000;
    let last = {caption: '', token: ''};
    while (Date.now() < deadline) {
        last = await activeWindow(page);
        if (last.token) {
            return last;
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
    }
    return last;
}

/**
 * Rewrite each observed action to a selector taken from the control it actually hit.
 * <p>
 * The model often answers with `/html[1]/…`. That path is refused on replay, so keeping it would
 * approve a template that cannot run. The node inside this round's window is read for its own
 * marks, and a step with none is dropped. `outside` counts actions that never touched the window,
 * so the caller can still say "no control in the open window" when that is the whole result.
 */
async function stableObserved(page, actions, token) {
    const selectors = actions.map((action) => action.selector || '');
    const facts = await page.evaluate((payload) => {
        function nodes(selector) {
            if (!selector) {
                return [];
            }
            const expr = selector.startsWith('xpath=') ? selector.slice('xpath='.length) : selector;
            if (selector.startsWith('xpath=') || expr.startsWith('/')) {
                try {
                    const snapshot = document.evaluate(
                        expr, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
                    const found = [];
                    for (let i = 0; i < snapshot.snapshotLength; i += 1) {
                        found.push(snapshot.snapshotItem(i));
                    }
                    return found;
                } catch {
                    return [];
                }
            }
            try {
                return Array.from(document.querySelectorAll(expr));
            } catch {
                return [];
            }
        }
        function carrier(el) {
            if (!el || !el.closest) {
                return el;
            }
            return el.closest('[instanceName],button,.z-button,.z-toolbarbutton') || el;
        }
        function labelOf(el) {
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (text) {
                return text.slice(0, 80);
            }
            const title = (el.getAttribute('title') || '').trim();
            if (title) {
                return title.slice(0, 80);
            }
            const aria = (el.getAttribute('aria-label') || '').trim();
            return aria ? aria.slice(0, 80) : '';
        }
        const active = document.querySelector(`[data-myappx-active="${payload.token}"]`);
        if (!active) {
            return payload.selectors.map(() => null);
        }
        return payload.selectors.map((selector) => {
            const matches = nodes(selector).filter((el) => el && active.contains(el));
            if (matches.length === 0) {
                return null;
            }
            const visible = matches.find((el) => el.getClientRects && el.getClientRects().length > 0);
            const node = carrier(visible || matches[0]);
            if (!node || node.nodeType !== 1) {
                return null;
            }
            // The uuid comes from the ZK widget, not an attribute: ZK renders none. See the note in
            // the recorder's factsOf; without this the volatile-id rule can never fire.
            const widget = window.zk && zk.Widget ? zk.Widget.$(node) : null;
            return {
                instanceName: (node.getAttribute('instanceName') || '').trim(),
                id: (node.id || '').trim(),
                uuid: widget && widget.uuid ? String(widget.uuid) : '',
                buttonName: (node.getAttribute('name') || '').trim(),
                title: (node.getAttribute('title') || '').trim(),
                label: labelOf(node),
            };
        });
    }, {selectors, token});
    if (!Array.isArray(facts)) {
        return {actions: [], outside: actions.length};
    }
    const rewritten = [];
    let outside = 0;
    facts.forEach((row, index) => {
        if (!row) {
            outside += 1;
            return;
        }
        const selector = stableSelector(row);
        if (!selector) {
            return;
        }
        rewritten.push({...frozenOf(actions[index]), selector});
    });
    return {actions: rewritten, outside};
}

/**
 * Read the table under the marked window, once the page has finished repainting.
 *
 * Clicking a ZK button answers immediately but the grid is redrawn later, from the server's push.
 * Reading straight after the act therefore saw either the old rows or a half-rendered table, and
 * the run looked slow because the card was still waiting on an extract that had already finished.
 * A short settle wait costs less than teaching every caller to poll.
 *
 * @param page  the browser page
 * @param token this round's marker
 * @returns {Promise<{title: string, text: string, settled: boolean}>}
 */
async function readReceipt(page, token) {
    const selector = receiptSelector(token);
    if (!selector) {
        return {title: '', text: '', settled: false};
    }
    const settled = await waitForGridSettled(page, selector);
    const facts = await page.evaluate((sel) => {
        const active = document.querySelector(sel.root);
        if (!active) {
            return null;
        }
        const visible = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
        const captionEl = active.querySelector('.z-caption-content, .z-window-header');

        // The selected tab's label lives under `.z-tabs`, which is a sibling of `.z-tabpanels`,
        // not a descendant of the window or of the tabpanel that holds it. Walking up to the
        // tabbox is the only way a surface with no window caption gets its name.
        const panel = active.closest ? (active.closest('.z-tabpanel') || active) : active;
        const tabbox = panel.closest ? panel.closest('.z-tabbox') : null;
        const tabEl = tabbox ? tabbox.querySelector('.z-tabs .z-tab-selected .z-tab-text') : null;

        // Raw facts only: which rows carry editors, and what each cell says. The rules that decide
        // what counts as a data row live in receiptTable, where they can be tested without a DOM.
        // One selector per element the two ZK containers actually render. A Listbox row holds
        // `.z-listcell` children, a Grid row holds `.z-cell`. Without the listcell half a Listbox
        // reported every row with no cells, and receiptTable then dropped all of them -- an empty
        // receipt on exactly the container most Info Windows use. `td` is the fallback for a plain
        // table, and is only consulted when neither ZK class matched: a Grid cell is `td.z-cell`,
        // so listing both at once would print every Grid cell twice.
        //
        // Hidden tabs stay in the document with `display: none`. Taking every row in the window
        // filled the receipt with the tab that is not on screen, often before the visible one.
        //
        // The header is read too. The panel summarises the table by column name, and a name is
        // the only thing that says which of the fourteen cells is the quantity. A filter panel has
        // no `.z-columns`, so this also tells the two grids apart without counting rows.
        const grids = Array.from(active.querySelectorAll(sel.grids)).filter(visible).map((grid) => ({
            listbox: Boolean(grid.matches && grid.matches('.z-listbox')),
            columns: Array.from(grid.querySelectorAll(sel.columns)).filter(visible).
                map((cell) => cell.textContent || ''),
            rows: Array.from(grid.querySelectorAll(sel.rows)).filter(visible).map((row) => {
                let cells = Array.from(row.querySelectorAll(sel.cells));
                if (cells.length === 0) {
                    cells = Array.from(row.querySelectorAll(sel.plainCells));
                }
                return {
                    hasEditor: Boolean(row.querySelector(sel.editor)),
                    cells: cells.map((cell) => cell.textContent || ''),
                };
            }),
        }));
        return {
            caption: captionEl ? captionEl.textContent || '' : '',
            tab: tabEl ? tabEl.textContent || '' : '',
            grids,
        };
    }, {
        root: selector,
        grids: RECEIPT_GRID_SELECTOR,
        rows: RECEIPT_ROW_SELECTOR,
        cells: RECEIPT_CELL_SELECTOR,
        plainCells: RECEIPT_PLAIN_CELL_SELECTOR,
        columns: RECEIPT_COLUMN_SELECTOR,
        editor: ROW_EDITOR_SELECTOR,
    });
    if (!facts) {
        return {title: '', text: '', columns: [], rows: [], settled};
    }
    const table = receiptTable(facts.grids);
    return {
        title: receiptTitle(facts),
        // The printed lines stay for a reader that does not know the structured fields.
        text: table.lines.join('\n'),
        columns: table.columns,
        rows: table.rows,
        // How many data rows the page held, not how many fitted on the card. The panel reports the
        // same number the grid's own counter shows, and says when it is showing only some of them.
        rowCount: table.totalRows,
        settled,
    };
}

/**
 * One look at the visible data rows inside the marked window.
 *
 * Hidden tabs are excluded the same way the extract excludes them: a row ZK has not laid out has
 * no client rect. Filter rows are excluded too, by the shared rule, so the signature tracks the
 * table and not the parameter panel that sits above it and never changes.
 *
 * The signature is the result grid only: the visible listbox or grid that has a header and the
 * most data rows, which is the grid {@link receiptTableOf} will read. A detail panel under it
 * loads on its own request; folding its rows into the signature kept a finished main table
 * looking like it was still redrawing. A window with grids but no header keeps the old signature
 * over every grid. No grid at all is reported as none, and the decision then settles at once.
 *
 * The busy mask is read on that same grid. `Clients.showBusy` on the rest of the desktop is not
 * this table painting. The mask is still only a hint: ZK draws it after `zk.procDelay` (900ms by
 * default), so an early look will not see one and the quiet window has to cover that gap.
 *
 * @returns {Promise<{at: number, grids: number, signature: string, mask: boolean}>}
 */
async function sampleGrid(page, selector) {
    const at = Date.now();
    const sample = await page.evaluate((args) => {
        const visible = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
        const active = document.querySelector(args.root);
        // What the ZK client says about its own request queue. `zAu.processing()` is true from the
        // moment a client event is queued until its response has been applied, so it is the page's
        // own answer to "are the rows on screen final", available before `zk.procDelay` (900ms)
        // paints a mask. `undefined` on a page that is not ZK: the settle rule then falls back to
        // its timed floor rather than trusting silence.
        const zkBusy = typeof zAu !== 'undefined' && zAu && typeof zAu.processing === 'function'
            ? Boolean(zAu.processing()) : undefined;
        if (!active) {
            return {grids: 0, signature: '', mask: false, zkBusy};
        }
        // Mirrors isDataRow in stagehandSettle.js: a listbox row is data even when it carries a
        // checkbox, a grid row with a text editor is a filter row. The page cannot import, so the
        // two spellings are kept in step by a test that runs both over the same rows.
        const isData = (row, listbox) => (listbox
            ? true
            : !row.querySelector(args.editor));
        const dataRows = (grid) => {
            const listbox = Boolean(grid.matches && grid.matches('.z-listbox'));
            return Array.from(grid.querySelectorAll(args.row)).filter((row) => visible(row) && isData(row, listbox));
        };
        const grids = Array.from(active.querySelectorAll(args.grids)).filter(visible);
        // Same pick as receiptTableOf: a header marks the result, and the data-row count breaks
        // a tie. The first such grid wins when the counts match.
        let chosen = null;
        let chosenRows = -1;
        grids.forEach((grid) => {
            const headers = Array.from(grid.querySelectorAll(args.columns)).filter(visible);
            if (headers.length === 0) {
                return;
            }
            const count = dataRows(grid).length;
            if (count > chosenRows) {
                chosen = grid;
                chosenRows = count;
            }
        });
        const rows = [];
        const scoped = chosen ? [chosen] : grids;
        scoped.forEach((grid) => {
            dataRows(grid).forEach((row) => rows.push(row));
        });
        const textOf = (row) => (row && row.textContent ? row.textContent : '').
            replace(/\s+/g, ' ').
            trim().
            slice(0, 80);
        const first = rows.length > 0 ? textOf(rows[0]) : '';
        const last = rows.length > 0 ? textOf(rows[rows.length - 1]) : '';
        const maskRoot = chosen || document;
        return {
            grids: chosen ? 1 : grids.length,
            signature: `${rows.length}\n${first}\n${last}`,
            mask: Array.from(maskRoot.querySelectorAll(args.mask)).some(visible),
            zkBusy,
        };
    }, {
        root: selector,
        grids: RECEIPT_GRID_SELECTOR,
        row: RECEIPT_ROW_SELECTOR,
        columns: RECEIPT_COLUMN_SELECTOR,
        mask: RECEIPT_BUSY_SELECTOR,
        editor: ROW_EDITOR_SELECTOR,
    });
    return {...sample, at};
}

/**
 * Wait until the marked window's visible grid has finished redrawing, or a short budget runs out.
 *
 * Two equal row counts are not a settle: the old rows are still there until the server push lands,
 * and a search that returns the same number of rows used to be reported as the new result. The
 * decision itself lives in {@link gridSettleDecision}. The page's own `zAu.processing()` is what
 * ends it fastest: a click that returns the same rows is done as soon as the client has applied the
 * response, instead of holding for the timed floor that exists only for pages without that flag.
 *
 * @returns {Promise<boolean>} true when the grid settled, false when the budget ran out
 */
async function waitForGridSettled(page, selector) {
    const deadline = Date.now() + GRID_SETTLE_MS;
    const samples = [];
    while (Date.now() < deadline) {
        let sample;
        try {
            sample = await sampleGrid(page, selector);
        } catch {
            return false;
        }
        if (sample == null) {
            return false;
        }
        samples.push(sample);
        if (gridSettleDecision(samples) === 'settled') {
            return true;
        }
        await new Promise((resolve) => {
            setTimeout(resolve, GRID_SETTLE_POLL_MS);
        });
    }
    return false;
}

function frozenOf(action) {
    return {
        description: action.description || '',
        method: action.method || '',
        selector: action.selector || '',
        arguments: Array.isArray(action.arguments) ? action.arguments.map((value) => String(value)) : [],
        ...(action.seq != null ? {seq: action.seq} : {}),
    };
}

/**
 * Record what the user does inside the one window this round marked.
 * <p>
 * A capture asks the model to guess the steps from one look at the page. That works only while
 * every control is on screen when the page opens; a control that appears after the previous
 * click has to be guessed, and a wrong guess is frozen into the template. Recording does not
 * need the model at all: the user performs the steps and the page reports what was touched.
 * <p>
 * Only the marked window is listened to, so a click on the menu, on the copilot panel or in
 * another tab is not a step. The selector comes from what the control is (instance name, id),
 * never from its position in the document: the published template relied on `/html[1]/…/input[1]`
 * and failed on the next open.
 *
 * @param {object} params  port, preferredUrl, durationMs, slot
 */
async function record(params) {
    const port = String(params.port || '');
    if (!port) {
        return {ok: false, error: 'cdp is not open', actions: []};
    }
    const durationMs = Number(params.durationMs) > 0 ? Number(params.durationMs) : 120000;
    const slot = String(params.slot || '').trim();
    let stagehand;
    let page;
    // A stop pressed while this call was still attaching is honoured once, by the recording that
    // is starting now. The page keeps only a timestamp; the age is judged here so a stale flag
    // cannot end a later recording before the user has done anything.
    recordingInFlight = true;
    try {
        stagehand = await openSession(port, Boolean(modelOptions(params)), params);
        page = choosePage(stagehand, params.preferredUrl);
        if (!page) {
            return {ok: false, error: 'the webui page was not found', actions: []};
        }
        const windowInfo = await waitForWindow(page);
        if (!windowInfo.token) {
            return {ok: false, error: 'the window did not appear', actions: []};
        }
        // Read and clear in one evaluate. Splitting them would lose a stop that landed between the
        // two calls, and leaving the flag behind would let an old one end this recording.
        const requestedAt = await page.evaluate(() => {
            const value = window.__myappxRecordStopRequested;
            try {
                delete window.__myappxRecordStopRequested;
            } catch {
                window.__myappxRecordStopRequested = 0;
            }
            return typeof value === 'number' ? value : 0;
        });
        const raw = await page.evaluate(recordInWindow, {
            token: windowInfo.token,
            durationMs,
            maxActions: PAGE_MAX_ACTIONS,
            stopRequested: stopRequestFresh(requestedAt),
        });
        const recorded = await fillUnmarked(stagehand, page, keepRecorded(raw && raw.events, slot), params);
        const actions = recorded.actions;
        if (actions.length === 0) {
            // A person ended it before touching anything. Saying "nothing was recorded" blames the
            // page for a stop that arrived first; events that were dropped for having no slot are
            // a different case and keep the original sentence.
            const empty = !raw || !Array.isArray(raw.events) || raw.events.length === 0;
            const message = empty && raw && raw.stopped
                ? 'the recording was stopped before anything was captured'
                : 'nothing was recorded';
            return {ok: false, error: message, actions: [], dropped: recorded.dropped};
        }
        return {ok: true, actions, caption: (raw && raw.caption) || '', dropped: recorded.dropped};
    } catch (error) {
        return {ok: false, error: scrub(error && error.message ? error.message : error), actions: []};
    } finally {
        recordingInFlight = false;
        // The page function clears the flag when it runs. A session that never reached it must not
        // leave the flag up either, or the next recording would end the moment it started.
        if (page) {
            try {
                await page.evaluate(() => {
                    try {
                        delete window.__myappxRecordStopRequested;
                    } catch (ignored) {
                        window.__myappxRecordStopRequested = 0;
                    }
                });
            } catch {
                // The page may already be gone with the session.
            }
        }
        if (stagehand) {
            try {
                await stagehand.close();
            } catch {
                // close must leave the Electron window up
            }
        }
    }
}

/**
 * Runs inside the page. Collects raw control facts for each click and committed text change,
 * then stops at the deadline, at the action cap, or when something outside calls the stop hook.
 * <p>
 * The hook is installed on `window` because the host's second `evaluate` cannot reach this
 * closure. A stop that arrives before the hook exists is judged by the host from the timestamp in
 * `__myappxRecordStopRequested`, and arrives here as {@code stopRequested}; that is why the flag is
 * not read inside this function.
 * <p>
 * The result says whether the recording was ended by a person rather than by the deadline. Without
 * it a stop pressed before the first click came back as "nothing was recorded", which reads as a
 * failure of the page rather than of the timing.
 * <p>
 * The facts are read from the control that owns the click, not from the inner span the pointer
 * happened to land on: a ZK button's instance name sits on the button, and the span's id changes
 * the next time the page opens.
 */
async function recordInWindow(spec) {
    const {token, durationMs, maxActions, stopRequested} = spec;
    const events = [];

    // A combobox renders its option list inside its own widget, so `textContent` on it returns
    // every option at once. The field's `title` is the name the operator reads, and it is what the
    // recorded step is matched by.
    const isCombobox = (el) => {
        const cls = el && typeof el.className === 'string' ? el.className : '';
        return cls.indexOf('z-combobox') >= 0 || cls.indexOf('z-bandbox') >= 0;
    };

    // The nodes ZK renders for one choice in a dropdown. A native `<select>` needs none of this:
    // Chromium draws its list outside the document, so the choice arrives as a change instead.
    // A Bandbox opens a `.z-bandpopup` panel and its rows are plain listbox items, so they only
    // count inside that panel — an unscoped `.z-listitem` would make every list row on the page
    // look like a dropdown option.
    const OPTION_SELECTOR = '.z-comboitem, .z-bandpopup .z-listitem';

    // The widget a combobox node belongs to. A ZK combobox renders a wrapper span, an input and a
    // button, and `instanceName` / `title` sit on the wrapper in one render and on the input in
    // another. Everything that reads a combobox starts from this node, so both shapes work.
    const widgetOf = (el) => {
        if (!el || !el.closest) {
            return el;
        }
        return el.closest('.z-combobox, .z-bandbox') || el;
    };

    // The node `controlSelector` can freeze for a combobox wrapper: the descendant that carries the
    // instanceName when the wrapper itself does not.
    const namedOf = (wrapper) => {
        if (!wrapper) {
            return null;
        }
        if (wrapper.getAttribute && wrapper.getAttribute('instanceName')) {
            return wrapper;
        }
        return (wrapper.querySelector && wrapper.querySelector('[instanceName]')) || wrapper;
    };

    // The control a choice belongs to.
    // <p>
    // The option list is not always a descendant of the combobox: ZK gives it a virtual parent when
    // the list opens, and `makeVParent` ends with `document.body.appendChild(popup)`. After that a
    // `closest('.z-combobox')` is null for every option, which is why this walks outward in the
    // order that survives the move:
    //   1. an ancestor that still carries the instanceName (a list rendered inside the widget);
    //   2. the wrapper that points at this list with `aria-owns` — plain DOM, unaffected by the move;
    //   3. the ZK widget tree, which knows the owner but reads private fields.
    // With none of them there is nothing stable to freeze, and the caller drops the choice rather
    // than storing the option's own text as a selector that would match any label with those words.
    const ownerOf = (option) => {
        if (!option || !option.closest) {
            return null;
        }
        const nested = option.closest('.z-combobox, .z-bandbox');
        if (nested) {
            return namedOf(nested);
        }
        const named = option.closest('[instanceName]');
        if (named) {
            return named;
        }

        // `aria-owns` points from the wrapper at the id of the popup it opened, so walking the
        // option's ancestors and asking who owns each of them finds the field without the widget
        // tree. The popup is `<uuid>-pp`, and the wrapper is `<span aria-owns="<uuid>-pp">`.
        let node = option;
        while (node && node !== document.body && node.nodeType === 1) {
            const owner = node.id ? document.querySelector(`[aria-owns="${node.id.replace(/"/g, '\\"')}"]`) : null;
            if (owner) {
                return namedOf(widgetOf(owner));
            }
            node = node.parentElement;
        }

        // The widget tree knows the owner even when the DOM does not. Read through `window.zk` so
        // this does not depend on the bare global, which only exists inside the page.
        const api = typeof window !== 'undefined' && window.zk ? window.zk.Widget : null;
        try {
            let owner = api && typeof api.$ === 'function' ? api.$(option) : null;
            while (owner) {
                const widgetNode = typeof owner.$n === 'function' ? owner.$n() : null;
                if (widgetNode && widgetNode.getAttribute && widgetNode.getAttribute('instanceName')) {
                    return widgetNode;
                }
                owner = owner.parent;
            }
        } catch {
            // No widget tree to walk either. The choice is dropped by the caller.
        }
        return null;
    };
    const text = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    const labelOf = (el) => {
        if (isCombobox(el)) {
            const widget = widgetOf(el);
            const titled = [el, widget].map((each) => text(each.getAttribute('title'))).find(Boolean);
            if (titled) {
                return titled.slice(0, 80);
            }
            const shown = widget.querySelector('.z-combobox-input, .z-bandbox-input');
            const chosen = text(shown ? shown.value : '');
            if (chosen) {
                return chosen.slice(0, 80);
            }
        }
        const content = text(el.textContent);
        if (content) {
            return content.slice(0, 80);
        }
        const title = text(el.getAttribute('title'));
        if (title) {
            return title.slice(0, 80);
        }
        const aria = text(el.getAttribute('aria-label'));
        return aria ? aria.slice(0, 80) : '';
    };
    const carrierOf = (el) => {
        if (!el || !el.closest) {
            return el;
        }

        // The mark may sit on the control itself or on the ZK widget that owns it: a button wraps
        // its label in a span, and a field may be an input inside a div that carries the
        // instanceName. `uuid` is the last resort because every ZK widget renders one. Spelled out
        // rather than read from CARRIER_SELECTOR: this function is serialized into the page, where
        // the module scope does not exist.
        return el.closest('[instanceName], button, .z-button, .z-toolbarbutton, [uuid], [name]') || el;
    };
    const factsOf = (el) => {
        const node = carrierOf(el);
        if (!node || node.nodeType !== 1) {
            return {instanceName: '', id: '', uuid: '', buttonName: '', title: '', label: '', tag: '', combobox: false};
        }
        // ZK does not render a `uuid` attribute: 0 of 12285 elements on a live form carry one.
        // The value lives on the client-side widget, and it is what tells an auto-generated id
        // from an author-assigned one (id === uuid means nobody assigned it). Reading the
        // attribute always produced '', which silently disabled that rule outside the unit tests.
        const widget = typeof window !== 'undefined' && window.zk && zk.Widget
            ? zk.Widget.$(node) : null;
        return {
            instanceName: (node.getAttribute('instanceName') || '').trim(),
            id: (node.id || '').trim(),
            uuid: widget && widget.uuid ? String(widget.uuid) : '',
            buttonName: (node.getAttribute('name') || '').trim(),
            // An icon button has no text at all; `title` is the only visible name it has, and it
            // survives the next open while the id does not.
            title: (node.getAttribute('title') || '').trim(),
            label: labelOf(node),
            tag: (node.tagName || '').toLowerCase(),
            // A combobox is named by its title, never by its text: the option list is a descendant,
            // so `textContent` on it is every option at once.
            combobox: isCombobox(node),
        };
    };
    const root = () => document.querySelector(`[data-myappx-active="${token}"]`);
    const inside = (el) => {
        const active = root();
        return !!(active && el && active.contains(el));
    };
    return new Promise((resolve) => {
        let finished = false;
        let timer;

        // A banner the user can press to end the recording. Without it the only ways out were the
        // deadline or the action cap, and the user has no idea either exists.
        const banner = document.createElement('div');
        banner.setAttribute('data-myappx-record-stop', '1');
        banner.textContent = '停止录制 / Stop recording';
        banner.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;' +
            'padding:8px 14px;border-radius:999px;background:#dc2626;color:#fff;' +
            'font:600 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.25);';
        const push = (event, el, extra) => {
            if (finished || events.length >= maxActions) {
                finish();
                return;
            }

            // The banner is this function's own control, never a recorded step.
            if (el && el.closest && el.closest('[data-myappx-record-stop]')) {
                return;
            }
            if (!inside(el)) {
                return;
            }
            events.push({event, ...factsOf(el), ...extra});
        };
        const onClick = (event) => {
            const target = event.target;
            if (target && target.closest && target.closest('[data-myappx-record-stop]')) {
                finish(true);
                return;
            }
            // A choice from a dropdown is the option that was pressed, not the click that opened the
            // list. ZK renders the option list inside the combobox widget, so both land on the same
            // control and the second one used to be dropped as a repeated click — which threw away
            // exactly the step that carried the value.
            const option = target && target.closest ? target.closest(OPTION_SELECTOR) : null;
            if (option) {
                const owner = ownerOf(option);
                // With no owning control there is nothing stable to act on: the option's own text
                // would freeze as a selector matching any label with those words.
                if (owner) {
                    push('select', owner, {value: text(option.textContent), combobox: true});
                }
                return;
            }
            push('click', target);
        };
        const onDouble = (event) => {
            push('dblclick', event.target);
        };
        const onChange = (event) => {
            const el = event.target;
            push('change', el, {value: el && el.value != null ? String(el.value) : ''});
        };
        // `stopped` is true only when a person ended the recording: the banner, the hook, or a stop
        // that arrived during attach. The deadline and the action cap are not a person's choice.
        const finish = (stopped) => {
            if (finished) {
                return;
            }
            finished = true;
            const active = root();
            const captionEl = active ? active.querySelector('.z-caption-content, .z-window-header') : null;
            const caption = captionEl ? (captionEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            document.removeEventListener('click', onClick, true);
            document.removeEventListener('dblclick', onDouble, true);
            document.removeEventListener('change', onChange, true);
            clearTimeout(timer);
            if (banner.parentNode) {
                banner.parentNode.removeChild(banner);
            }
            // The panel's stop request and this page must not leave a hook or a flag behind.
            try {
                delete window.__myappxRecordStop;
            } catch {
                window.__myappxRecordStop = null;
            }
            try {
                delete window.__myappxRecordStopRequested;
            } catch {
                window.__myappxRecordStopRequested = 0;
            }
            resolve({events, caption, stopped: stopped === true});
        };
        // The hook is what the panel presses, so it always counts as a person's stop. A stop that
        // landed before this function ran was read and cleared by the host, and arrives as a
        // boolean. A stop landing after that clear leaves a fresh timestamp here, which is this
        // recording's stop because the host cleared everything older.
        window.__myappxRecordStop = () => finish(true);
        const liveStop = Number(window.__myappxRecordStopRequested) || 0;
        if (stopRequested || liveStop > 0) {
            finish(true);
            return;
        }
        document.addEventListener('click', onClick, true);
        document.addEventListener('dblclick', onDouble, true);
        document.addEventListener('change', onChange, true);
        document.body.appendChild(banner);
        timer = setTimeout(finish, durationMs);
    });
}

/**
 * End the recording that is running on the page, without waiting for its deadline.
 * <p>
 * This talks to the page over a raw CDP connection instead of opening a second Stagehand session:
 * the recording session is parked inside one `evaluate`, and starting another full session beside
 * it costs a browser attach and a teardown for a single function call. The page carries an end
 * hook on `window`; this presses it, and stamps a timestamp for the case where the hook is not up
 * yet because the recording call is still attaching.
 * <p>
 * A stop is only sent while a recording call is in flight. Without that check a press arriving just
 * after the reply was posted would still reach the page and leave a stop behind, and the next
 * recording would end before the user did anything. Nothing in flight is not an error: the panel
 * may be stopping a recording that ended a moment earlier, so this answers `stopped: false`.
 */
async function recordStop(params) {
    const port = String((params && params.port) || '');
    if (!port) {
        return {ok: false, stopped: false, error: 'cdp is not open'};
    }
    if (!recordingInFlight) {
        return {ok: true, stopped: false};
    }
    let socket;
    let timer;
    try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (!list.ok) {
            return {ok: false, stopped: false, error: 'the browser is not reachable'};
        }
        const targets = await list.json();
        const wanted = String((params && params.preferredUrl) || '').trim();
        const pages = (targets || []).filter((target) => target && target.type === 'page'
            && String(target.url || '').includes('/webui') && !isShell(target.url));
        const picked = (wanted && pages.find((target) => target.url === wanted)) || pages[0];
        if (!picked || !picked.webSocketDebuggerUrl) {
            return {ok: false, stopped: false, error: 'the webui page was not found'};
        }
        const imported = await import('ws');
        const WebSocketClient = imported.WebSocket || imported.default;
        const stopped = await new Promise((resolve) => {
            let settled = false;
            const done = (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(value);
            };
            try {
                socket = new WebSocketClient(picked.webSocketDebuggerUrl, {perMessageDeflate: false});
            } catch {
                done(false);
                return;
            }
            timer = setTimeout(() => done(false), 5000);
            socket.on('open', () => {
                socket.send(JSON.stringify({
                    id: 1,
                    method: 'Runtime.evaluate',
                    params: {
                        // The timestamp is what the next recording judges for freshness. Writing a
                        // plain `true` left no way to tell a stop meant for the recording that is
                        // attaching from one left over by the previous recording.
                        expression: '(window.__myappxRecordStopRequested=Date.now(),'
                            + '(typeof window.__myappxRecordStop==="function"'
                            + '?(window.__myappxRecordStop(),true):false))',
                        returnByValue: true,
                    },
                }));
            });
            socket.on('message', (raw) => {
                let reply;
                try {
                    reply = JSON.parse(String(raw));
                } catch {
                    return;
                }
                if (reply.id !== 1) {
                    return;
                }
                const value = reply.result && reply.result.result ? reply.result.result.value : false;
                done(value === true);
            });
            socket.on('error', () => done(false));
        });
        return {ok: true, stopped};
    } catch (error) {
        return {ok: false, stopped: false, error: scrub(error && error.message ? error.message : error)};
    } finally {
        clearTimeout(timer);
        try {
            if (socket) {
                socket.close();
            }
        } catch {
            // The socket may already be gone; nothing to do.
        }
    }
}

/**
 * One look at the page for steps that have a label but no stable selector.
 * <p>
 * The mark is the column, then the button name, then the title. An icon button has only the
 * last of those (`刷新`, `OK`). Leaving title out dropped the step at stop time, even though
 * the repair path can re-observe by that same title once it is stored.
 */
async function fillUnmarked(stagehand, page, actions, params) {
    const list = Array.isArray(actions) ? actions : [];
    const missing = list.filter((action) => !action.selector);
    if (!missing.length || !modelOptions(params) || !stagehand || !page) {
        return {actions: list.filter((action) => action.selector), dropped: missing.map((action) => action.description)};
    }
    try {
        const observed = await stagehand.observe(
            'List the controls that can be clicked or filled. Prefer instanceName, button name, and title.',
            {page, timeout: 20000},
        );
        const found = Array.isArray(observed) ? observed : [];
        for (const action of missing) {
            const mark = String(action.column || action.button || action.title || '').trim();
            const match = found.find((item) => selectorMatchesMark(item && item.selector, mark));
            if (match) {
                action.selector = String(match.selector);
                delete action.needsMark;
            }
        }
    } catch {
        // Steps that already have a mark are still returned.
    }
    const kept = list.filter((action) => action.selector);
    const dropped = list.filter((action) => !action.selector).map((action) => action.description);
    return {actions: kept, dropped};
}

/**
 * Turn the raw page facts into frozen actions, dropping what a replay must not carry.
 * <p>
 * Each non-empty text field is its own slot, named after that field's column. A name supplied
 * when recording started is not used: it would rename only the first field.
 *
 * @param {Array<object>} events raw page events
 * @param {string} slot unused; kept so callers that still pass a name do not change
 */
function keepRecorded(events, slot) {
    const actions = [];
    const taken = {};
    const fillIndex = {};
    const selectIndex = {};
    // Each field is named after its own column. The argument stays so a caller that still passes
    // a name does not have to change; that name is not applied.
    void slot;

    // A click that only focused a field is dropped when the change on that same field is kept.
    for (const item of withoutFocusClicks(events, '', {firstFillSlots: true})) {
        const method = recordedMethod(item.event);
        if (!method) {
            continue;
        }
        const selector = controlSelector(item);

        // A combobox is named by its title: its text is the option list it contains, so a recorded
        // description read as a run of every warehouse at once.
        const description = clipMark(recordedDescription(item), 'description');
        if (!description) {
            continue;
        }
        const column = clipMark(item.instanceName || '', 'column');
        const button = clipMark(item.buttonName || '', 'button');
        const marks = {};
        if (column) {
            marks.column = column;
        }
        if (button) {
            marks.button = button;
        }

        // The visible name of an icon button. It is what the repair path can re-observe when the
        // frozen selector misses, the same way column and button are carried for replay's retry.
        const title = clipMark(item.title || '', 'title');
        if (title) {
            marks.title = title;
        }
        if (method === 'fill') {
            // Every committed text field is a slot. The sample is the text the operator typed; it
            // is the default, and it is stripped before the action is stored. The same field keeps
            // one step and the later sample replaces the earlier one.
            const text = recordedTextSlot(item, taken);
            if (!text) {
                continue;
            }
            const prior = fillIndex[text.slot];
            if (prior != null) {
                actions[prior].sample = text.sample;
                continue;
            }
            taken[text.slot] = text.selector;
            const action = {
                description,
                method: 'fill',
                selector: text.selector,
                arguments: [`%${text.slot}%`],
                sample: text.sample,
                ...marks,
            };
            if (!text.selector) {
                action.needsMark = true;
            }
            fillIndex[text.slot] = actions.length;
            actions.push(action);
            continue;
        }
        if (method === 'select') {
            // A dropdown is a slot when the field can be named. The argument is the placeholder and
            // the sample is the option, so the run card can offer a dropdown instead of replaying
            // one frozen choice. The description stays the field name: the option is chosen per run.
            // A control that cannot be named keeps the option text in the argument, which is what a
            // choice was before it became a slot.
            const value = clipMark(item.value || '', 'description');
            if (!value) {
                continue;
            }
            const picked = recordedSelectSlot(item, taken);
            if (picked) {
                rememberSelect(actions, selectIndex, taken, picked, description, marks);
                continue;
            }
            const chosen = clipMark(selectDescription(description, value), 'description');
            if (!selector) {
                actions.push({description: chosen, method: 'select', selector: '', arguments: [value], needsMark: true, ...marks});
                continue;
            }
            actions.push({description: chosen, method: 'select', selector, arguments: [value], ...marks});
            continue;
        }
        if (!selector) {
            actions.push({description, method, selector: '', arguments: [], needsMark: true, ...marks});
            continue;
        }
        actions.push({description, method, selector, arguments: [], ...marks});
    }
    return actions.map((action, index) => ({...action, seq: (index + 1) * 10}));
}

async function observe(params) {
    // A capture needs the server endpoint and this capture's session token, nothing else. There is
    // no local key: the server holds it. Built once: the same object answers the one inference.
    const client = modelOptions(params);
    if (!client) {
        return {ok: false, error: 'capture model is not configured'};
    }
    const instruction = (params.instruction || '').trim();
    if (!instruction) {
        return {ok: false, error: 'capture instruction is empty'};
    }
    const port = String(params.port || '');
    if (!port) {
        return {ok: false, error: 'cdp is not open'};
    }
    let stagehand;
    try {
        stagehand = await openSessionWith(port, client);
        const page = choosePage(stagehand, params.preferredUrl);
        if (!page) {
            return {ok: false, error: 'the webui page was not found'};
        }
        const windowInfo = await waitForWindow(page);
        const blocked = observeStop(windowInfo.token);
        if (blocked) {
            return {ok: false, error: blocked};
        }
        const observed = await stagehand.observe(instruction, {
            page,
            timeout: PAGE_OBSERVE_SECONDS * 1000,
            serverCache: false,
        });
        const withSelector = (observed || []).filter((action) => action && action.selector).map(frozenOf);
        if (withSelector.length === 0) {
            return {ok: false, error: 'observe returned no selector'};
        }
        const stable = await stableObserved(page, withSelector, windowInfo.token);
        if (stable.actions.length === 0) {
            const error = stable.outside === withSelector.length
                ? 'no control in the open window'
                : 'the capture did not name a stable control; record this template again';
            return {ok: false, error};
        }
        return {ok: true, actions: stable.actions};
    } catch (error) {
        // The client was built above, so a missing configuration is not the failure here.
        return {ok: false, error: classifyObserveError(error, true)};
    } finally {
        if (stagehand) {
            try {
                await stagehand.close();
            } catch {
                // close must leave the Electron window up
            }
        }
    }
}

/**
 * Read the option rows a dropdown has rendered, in document order.
 * <p>
 * A row ZK has not laid out is not on screen: a closed popup keeps its rows in the DOM with
 * `display:none`, and pressing one of those would choose nothing.
 * <p>
 * Each row is read as the text it shows. That is the same quantity the recorder froze when the step
 * was made (`option.textContent`), so the two ends compare the same thing and a step recorded as
 * `HQ Transit` matches that row exactly — without the guesswork a "contains" match would need.
 * <p>
 * Two waits happen inside the page, so the caller pays one round trip instead of polling from here:
 * first for any row to appear (the popup is built on the client from the widget's own item data),
 * then for the rows to stop changing. The second matters on a filter-style dropdown, which shows
 * the previous rows first — reading those would look like "the option is not there" while the real
 * list was still arriving.
 */
async function readOptions(page) {
    try {
        return await page.evaluate((payload) => {
            const flat = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
            const laid = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
            const rows = () => Array.from(document.querySelectorAll(payload.selector)).filter(laid).filter((row) => {
                // A disabled row cannot be chosen: `Comboitem.doClick_` returns before selecting, so
                // leaving it in the list would let a step press it and report the choice as done.
                if (payload.disabledClass.split(' ').some((cls) => row.classList && row.classList.contains(cls))) {
                    return false;
                }
                return row.getAttribute('aria-disabled') !== 'true';
            }).map((row) => flat(row.textContent));
            const signature = (list) => list.join('\u0001');
            const later = (ms) => new Promise((resolve) => {
                setTimeout(resolve, ms);
            });

            const waitForRows = (deadline) => {
                const found = rows();
                if (found.length > 0 || Date.now() >= deadline) {
                    return Promise.resolve(found);
                }
                return later(payload.interval).then(() => waitForRows(deadline));
            };
            const waitForStill = (list, deadline) => {
                const settled = signature(list);
                const tick = (current) => {
                    if (Date.now() >= deadline) {
                        return Promise.resolve(current);
                    }
                    return later(payload.interval).then(() => {
                        const next = rows();
                        return signature(next) === settled ? next : waitForStill(next, deadline);
                    });
                };
                return tick(list);
            };

            const openDeadline = Date.now() + payload.openBudget;
            return waitForRows(openDeadline).then((found) => {
                // A popup that never opened has no rows to settle; returning the empty list keeps
                // the caller's "not open" decision separate from "no such option".
                if (found.length === 0) {
                    return found;
                }
                return waitForStill(found, Date.now() + payload.settleBudget);
            });
        }, {
            selector: OPTION_ROW_SELECTOR,
            disabledClass: OPTION_DISABLED_CLASSES,
            openBudget: SELECT_POPUP_OPEN_MS,
            settleBudget: SELECT_POPUP_SETTLE_MS,
            interval: SELECT_POPUP_INTERVAL_MS,
        });
    } catch {
        return [];
    }
}

/**
 * Press the option row the reader chose.
 * <p>
 * The row is re-read rather than trusted: ZK may re-render the popup between the look and this
 * press, and pressing by position alone would then choose a neighbour. The row at the index wins
 * when it still shows the same text, otherwise the first row that does.
 * <p>
 * Disabled rows are skipped here exactly as the reader skipped them. Without that the two lists
 * disagree about what index means, and a choice made against the filtered list could press a
 * different row — the same class of silent wrong value the exact match exists to prevent.
 *
 * @param {number} index the position the reader picked, in the same filtered list
 * @param {string} chosen the text of the row the reader picked
 * @returns {Promise<boolean>} true when a row was pressed
 */
async function pressOption(page, index, chosen) {
    try {
        return await page.evaluate((payload) => {
            const flat = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
            const laid = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
            const usable = Array.from(document.querySelectorAll(payload.selector)).filter(laid).filter((row) => {
                if (payload.disabledClass.split(' ').some((cls) => row.classList && row.classList.contains(cls))) {
                    return false;
                }
                return row.getAttribute('aria-disabled') !== 'true';
            });
            const want = flat(payload.chosen);
            const shows = (row) => flat(row.textContent) === want;
            const at = usable[payload.index] && shows(usable[payload.index]) ? usable[payload.index] : null;
            const row = at || usable.find(shows);
            if (!row) {
                return false;
            }
            row.click();
            return true;
        }, {
            selector: OPTION_ROW_SELECTOR,
            disabledClass: OPTION_DISABLED_CLASSES,
            index,
            chosen: String(chosen == null ? '' : chosen),
        });
    } catch {
        return false;
    }
}

/**
 * Close an open dropdown.
 * <p>
 * A popup left open is `position:absolute` on `body` at the highest z-index, so it covers the next
 * step's target: that click lands on the popup instead of the control, and the run reports a
 * selector that cannot be found while the page looks fine.
 * <p>
 * Escape is tried first because it is the keystroke a person would use, but it only works when the
 * keydown resolves to the combobox: `ComboWidget._doKeyDown` closes on ESC only if it is open and
 * the event reached it, and the marked node may be the `<a tabindex="-1">` button, which is not
 * focusable. A synthetic click on the body does not help either — ZK closes on `onFloatUp`, fired
 * from the document `mousedown`/`mouseup` path, and a scripted `click()` dispatches neither. So the
 * widget's own `close()` is the fallback, and it is the only one that always works.
 */
async function closePopup(page, wrapperSelector) {
    try {
        await page.keyPress('Escape');
    } catch {
        // A closed page or a frame without focus: the widget close below still covers it.
    }
    try {
        await page.evaluate((selector) => {
            const marked = document.querySelector('[data-myappx-target="1"]');
            const root = (marked && marked.closest && marked.closest(selector)) || marked;
            const api = typeof window !== 'undefined' && window.zk ? window.zk.Widget : null;
            if (!root || !api || typeof api.$ !== 'function') {
                return false;
            }
            const widget = api.$(root.querySelector('[instanceName]') || root);
            if (!widget) {
                return false;
            }

            // An item row belongs to its combobox; the marked node is the field itself.
            const combo = typeof widget.isOpen === 'function' ? widget : widget.parent;
            if (!combo || typeof combo.close !== 'function') {
                return false;
            }
            if (typeof combo.isOpen === 'function' && !combo.isOpen()) {
                return true;
            }
            combo.close({sendOnOpen: true});
            return true;
        }, wrapperSelector);
    } catch {
        // Nothing left to close on a page that is going away.
    }
}

/**
 * Press the combobox open, and wait inside the page until its popup is on screen.
 * <p>
 * The popup node is `<uuid>-pp` and the wrapper points at it with `aria-owns`, so the check is plain
 * DOM rather than a widget read; `display:none` is what ZK sets while it is closed. Polling inside
 * the page keeps this to one round trip.
 * <p>
 * The widget's own `open()` is what actually opens it, not a press on the button.
 * `ComboWidget._doBtnClick` starts with `if (!this._buttonVisible) return`, and iDempiere's lookup
 * editor renders exactly that shape: `ComboEditorBox` calls `setButtonVisible(false)` on the inner
 * combobox and puts an `.editor-button` beside it, which opens a search dialog rather than the list.
 * Clicking the button there does nothing at all, so the wait used to time out and report the field
 * as read-only — failing a template whose steps were fine. `open()` has no such guard.
 * <p>
 * The button press stays as a fallback for a page whose `zk.Widget` cannot be read.
 *
 * @returns {Promise<'missing'|'native'|'opened'|'not-open'>}
 */
async function openDropdown(page) {
    try {
        return await page.evaluate((payload) => {
            const laid = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
            const target = document.querySelector('[data-myappx-target="1"]');
            if (!target || !laid(target)) {
                return 'missing';
            }

            // The marked node may be the wrapper, the input, or the button: the selector the step
            // froze names whichever carried `instanceName`, and ZK puts it on different nodes.
            const wrapper = (target.closest && target.closest(payload.combo)) || target;
            let native = null;
            if (target.matches && target.matches('select')) {
                native = target;
            } else if (target.querySelector) {
                native = target.querySelector('select');
            }
            if (native) {
                return 'native';
            }

            // The combobox widget that owns this node, or the one just outside it: the marked node
            // is often the input, whose widget is the input rather than the combobox.
            const api = typeof window !== 'undefined' && window.zk ? window.zk.Widget : null;
            const isCombo = (candidate) => Boolean(candidate) &&
                typeof candidate.open === 'function' &&
                typeof candidate.isOpen === 'function';
            let combo = null;
            if (api && typeof api.$ === 'function') {
                const owner = api.$(wrapper) || api.$(target);
                if (isCombo(owner)) {
                    combo = owner;
                } else if (owner && isCombo(owner.parent)) {
                    combo = owner.parent;
                }
            }
            if (combo) {
                // The same call the button press makes: `_doBtnClick` opens with `sendOnOpen: true`,
                // and a page that refills its list on `onOpen` would otherwise show the stale list
                // (or none) and look like "the option is not there".
                if (!combo.isOpen()) {
                    combo.open({sendOnOpen: true});
                }
            } else {
                // No readable widget tree: the press is the only way left, and it works on a plain
                // combobox whose button is visible.
                const button = wrapper.querySelector ? wrapper.querySelector(payload.button) : null;
                (button || wrapper).click();
            }

            const owns = String(wrapper.getAttribute('aria-owns') || '').trim();
            const popup = owns ? document.getElementById(owns) : null;
            const open = () => {
                if (!popup) {
                    return false;
                }
                const style = window.getComputedStyle(popup);
                return style.display !== 'none' && style.visibility !== 'hidden' && laid(popup);
            };
            const later = (ms) => new Promise((resolve) => {
                setTimeout(resolve, ms);
            });
            const deadline = Date.now() + payload.budget;
            const poll = () => {
                if (open()) {
                    return Promise.resolve('opened');
                }
                if (Date.now() >= deadline) {
                    return Promise.resolve('not-open');
                }
                return later(payload.interval).then(poll);
            };
            return poll();
        }, {
            combo: '.z-combobox, .z-bandbox',
            button: '.z-combobox-button, .z-bandbox-button',
            budget: SELECT_POPUP_OPEN_MS,
            interval: SELECT_POPUP_INTERVAL_MS,
        });
    } catch {
        return 'not-open';
    }
}

/**
 * Choose one option from a dropdown, the way the user did.
 * <p>
 * Stagehand's `selectOptionFromDropdown` sets the value of a native `<select>`. A ZK combobox is a
 * span with an input and a popup, so that call finds no `<select>` and returns an empty list of
 * selected values — `act` then reports success for a step that chose nothing, which is the exact
 * failure this step exists to avoid. The popup's own rows are pressed instead, so the server
 * receives the select event it expects.
 * <p>
 * Four outcomes, kept apart because they need different sentences on the card: the control is not
 * there, the popup would not open, the option is not in the list, or the choice was made.
 *
 * @returns {Promise<'ok'|'missing'|'not-open'|'no-option'>}
 */
async function chooseOption(page, value) {
    const combo = '.z-combobox, .z-bandbox';
    const wanted = String(value || '').trim();
    if (!wanted) {
        return 'no-option';
    }
    const opened = await openDropdown(page);
    if (opened === 'missing') {
        return 'missing';
    }
    if (opened === 'not-open') {
        // Nothing should be open, but a popup that appeared just after the budget would still be
        // sitting on top of the next step's target. Closing unconditionally is cheap and covers it.
        await closePopup(page, combo);
        return 'not-open';
    }
    if (opened === 'native') {
        const options = await page.evaluate(() => {
            const select = document.querySelector('[data-myappx-target="1"] select, select[data-myappx-target="1"]');
            return select ? Array.from(select.options).map((each) => String(each.textContent || '').trim()) : [];
        });
        const index = pickOption(options, wanted);
        if (index < 0) {
            return 'no-option';
        }
        await page.evaluate((at) => {
            const select = document.querySelector('[data-myappx-target="1"] select, select[data-myappx-target="1"]');
            if (!select) {
                return;
            }
            select.selectedIndex = at;
            select.dispatchEvent(new Event('change', {bubbles: true}));
        }, index);
        return 'ok';
    }
    const rows = await readOptions(page);
    const index = pickOption(rows, wanted);
    if (index < 0) {
        await closePopup(page, combo);
        return 'no-option';
    }
    if (!await pressOption(page, index, rows[index])) {
        await closePopup(page, combo);
        return 'no-option';
    }
    return 'ok';
}

/**
 * Mark the first laid-out match and report whether one exists.
 * <p>
 * A `fill` does not check visibility: it sets the value through CDP and reports success even on a
 * node inside a `display:none` tab. Scoping to the active window still leaves one copy per tab
 * inside that window, and the first in document order is often the hidden one. The mark is what
 * the step then acts on, so the visible copy is the one that receives the click or the value.
 * <p>
 * A `click` whose target refuses the press is reported as {@code disabled} rather than marked.
 * `Button.doClick_` starts with `if (!this._disabled)`, and a `<button disabled>` dispatches no
 * click at all, yet Stagehand still reports the press as performed — a step aimed at a disabled
 * Save or Delete would leave the run claiming success on a form that never changed.
 * <p>
 * One state is not a refusal: a button ZK disabled itself while waiting for the server. Its own
 * click gate, `Button.shallIgnoreClick_`, still lets that press through, so flagging it would fail
 * a legitimate step that happens to follow the one that pressed it.
 *
 * @param {object} payload selector, and {@code checkDisabled} for a click
 * @returns {Promise<'ok'|'hidden'|'missing'|'disabled'>}
 */
async function pinVisibleTarget(page, payload) {
    return page.evaluate((raw) => {
        document.querySelectorAll('[data-myappx-target]').forEach((el) => {
            el.removeAttribute('data-myappx-target');
        });
        const expr = raw.selector.startsWith('xpath=') ? raw.selector.slice('xpath='.length) : raw.selector;
        const refusesClick = (el) => {
            const api = typeof window !== 'undefined' && window.zk ? window.zk.Widget : null;
            const widget = api && typeof api.$ === 'function' ? api.$(el) : null;
            if (widget && widget._adbs) {
                return false;
            }

            // `hasAttribute` rather than `.disabled`: ZK sets the attribute on non-form nodes too
            // (`jq(n).attr('disabled', ...)`, Bug ZK-2146).
            return el.hasAttribute('disabled') ||
                el.getAttribute('aria-disabled') === 'true' ||
                Boolean(el.classList && el.classList.contains('z-button-disabled'));
        };
        let snapshot;
        try {
            snapshot = document.evaluate(expr, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        } catch {
            return 'missing';
        }
        if (snapshot.snapshotLength === 0) {
            return 'missing';
        }
        for (let i = 0; i < snapshot.snapshotLength; i += 1) {
            const el = snapshot.snapshotItem(i);
            if (el && el.nodeType === 1 && el.getClientRects && el.getClientRects().length > 0) {
                if (raw.checkDisabled && refusesClick(el)) {
                    return 'disabled';
                }
                el.setAttribute('data-myappx-target', '1');
                return 'ok';
            }
        }
        return 'hidden';
    }, payload);
}

/**
 * Tell the caller how far a replay has got.
 *
 * Written as a JSON-RPC notification: no id, so the client's pending-reply table ignores it and no
 * request is waiting on it. The panel uses this to show "step 2 of 5" instead of one static line
 * for the whole run, which is the difference between a slow page and a stuck one.
 *
 * @param {object} payload seq, index, total, description
 */
function reportProgress(payload) {
    try {
        process.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'stagehand.progress',
            params: payload,
        })}\n`);
    } catch {
        // A closed stdout means the parent is gone; the run will fail on its own.
    }
}

async function run(params) {
    const actions = Array.isArray(params.actions) ? params.actions : [];
    if (actions.length === 0) {
        return {ok: false, error: 'selector not found', steps: []};
    }
    if (actions.length > PAGE_MAX_ACTIONS) {
        return {ok: false, error: 'too many actions', steps: []};
    }
    for (const action of actions) {
        const problem = actionProblem(action);
        if (problem) {
            return {ok: false, error: problem, steps: []};
        }
    }
    // A page position cannot be narrowed, and running one is what wrote into a hidden tab. The
    // check runs before the browser is attached, so the refusal costs nothing.
    for (const action of actions) {
        if (isPositionSelector(action.selector)) {
            const message = 'the step is pinned to a page position; record this template again';
            return {ok: false, error: message, message, steps: []};
        }
    }
    const variables = params.variables || {};
    const missing = missingSlots(actions, variables);
    if (missing.length > 0) {
        return {ok: false, error: `MissingSlot: ${missing[0]}`, steps: []};
    }

    // Stagehand substitutes %name% by exact key. The slot lookup ignores case, so a value given
    // for `Name` is copied onto the spelling the step actually uses before the act runs.
    const substitutions = alignVariables(actions, variables);
    const port = String(params.port || '');
    if (!port) {
        return {ok: false, error: 'cdp is not open', steps: []};
    }
    let stagehand;
    let page;
    let session = null;
    // Whether this run may hand its session to the next one. Only a run that finished with what
    // the card reports as a success leaves it attached: a failed one may have left the page in a
    // half-applied state, and reusing it would start the next replay from there.
    let keepSession = false;
    const steps = [];
    try {
        // Before the browser is attached: `openSession` plus `init()` is several round trips, and
        // the card showed that wait as "reading the result" — which reads as a stuck read rather
        // than as a slow connect. Said as its own phase, the two waits are distinguishable.
        reportProgress({phase: 'attaching'});

        // The previous run's session may still be closing: it was released off the reply path, so
        // this is where the wait belongs rather than in that run's card.
        await pendingClose;
        session = await acquireReplaySession(port, params.preferredUrl);
        stagehand = session.stagehand;
        page = session.page;
        if (!page) {
            return {ok: false, error: 'the webui page was not found', steps};
        }
        const windowInfo = await waitForWindow(page);
        if (!windowInfo.token) {
            return {ok: false, error: 'the window did not appear', steps};
        }
        for (const action of actions) {
            const seq = action.seq != null ? action.seq : steps.length + 1;
            // A frozen step written before this rule names a page position. It cannot be narrowed,
            // and the position is what made it write into a hidden tab, so it is refused before it
            // touches the page rather than reported as a mystery failure afterwards.
            const scoped = scopeSelector(action.selector, windowInfo.token);
            if (!scoped) {
                const message = 'the step is pinned to a page position; record this template again';
                steps.push({seq, ok: false, description: action.description || '', error: message});
                return {ok: false, error: message, message, steps};
            }
            const layout = await pinVisibleTarget(page, {
                selector: scoped,
                checkDisabled: action.method === 'click',
            });
            if (layout !== 'ok') {
                let message = 'the step points at a control this window does not have';
                if (layout === 'hidden') {
                    message = 'the step points at a window that is not on screen';
                } else if (layout === 'disabled') {
                    // The control is there but refuses the press. Reporting the step as done would
                    // leave later steps working from a page that never changed.
                    message = 'the step points at a disabled control';
                }
                steps.push({seq, ok: false, description: action.description || '', error: message});
                return {ok: false, error: layout === 'disabled' ? 'selector not found' : message, message, steps};
            }
            let result;
            try {
                // Before the act, not after: the interesting wait is the click itself and the
                // redraw that follows it, and a report sent afterwards would arrive as the next
                // step was already starting.
                reportProgress({
                    seq,
                    index: steps.length + 1,
                    total: actions.length,
                    description: action.description || '',
                });
                if (action.method === 'select') {
                    // A ZK combobox is not a native `<select>`, so the dropdown handler would set
                    // nothing and still report success. The option is clicked in the popup instead,
                    // which is what the user did when the step was recorded.
                    const args = Array.isArray(action.arguments) ? action.arguments : [];
                    const wanted = String(args[0] == null ? '' : args[0]);
                    const filled = wanted.replace(/%([A-Za-z][A-Za-z0-9_]*)%/g, (whole, name) => {
                        const supplied = substitutions[name];
                        return supplied == null ? whole : String(supplied);
                    });
                    const chosen = await chooseOption(page, filled);
                    if (chosen === 'ok') {
                        steps.push({seq, ok: true, description: action.description || ''});
                        continue;
                    }

                    // Each refusal gets its own code and sentence, because the operator's next move
                    // differs. A popup that would not open is usually a read-only or disabled field,
                    // so re-recording will not help. A value the list no longer offers means the
                    // template is stale. A control the window does not have is the same class of miss
                    // as a selector that no longer resolves.
                    let refusalCode = 'selector not found';
                    let refusalText = 'the step points at a control this window does not have';
                    if (chosen === 'no-option') {
                        refusalCode = 'no-option';
                        refusalText = `the dropdown has no option ${filled}`;
                    } else if (chosen === 'not-open') {
                        refusalCode = 'not-open';
                        refusalText = 'the dropdown did not open; the field may be read-only';
                    }
                    steps.push({seq, ok: false, description: action.description || '', error: refusalText});
                    return {ok: false, error: refusalCode, message: refusalText, steps};
                }
                result = await stagehand.act({
                    description: action.description || '',
                    method: stagehandMethod(action.method),
                    selector: "xpath=//*[@data-myappx-target='1']",
                    arguments: Array.isArray(action.arguments) ? action.arguments : [],
                }, {page, variables: substitutions, timeout: PAGE_STEP_SECONDS * 1000});
            } catch (error) {
                const message = scrub(error && error.message ? error.message : error);
                steps.push({seq, ok: false, description: action.description || '', error: message});
                return {ok: false, error: /timeout/i.test(message) ? 'step failed' : 'selector not found', message, steps};
            }
            if (!result || result.success !== true) {
                const message = scrub(result && result.message ? result.message : '');
                steps.push({seq, ok: false, description: action.description || '', error: message});
                return {ok: false, error: 'selector not found', message, steps};
            }
            steps.push({seq, ok: true, description: action.description || ''});
        }
        try {
            // The steps are done and the grid is settling. Saying so separates "still clicking"
            // from "reading the result", which is the phase the settle wait added.
            reportProgress({phase: 'reading', total: actions.length});
            const receipt = await readReceipt(page, windowInfo.token);
            // The session is worth keeping: the steps all applied and the page was just read back.
            keepSession = true;
            return {
                ok: true,
                steps,
                title: receipt.title || '',
                text: receipt.text || '',
                // The header and the aligned cells travel too: the panel summarises by column
                // name (which column is the quantity, which is the transaction type), and a
                // printed line has already lost that. `text` stays for a reader that only knows it.
                columns: Array.isArray(receipt.columns) ? receipt.columns : [],
                rows: Array.isArray(receipt.rows) ? receipt.rows : [],
                // The grid's own count, which can exceed the rows sent here. A summary that called
                // twenty rows "the result" of a twenty-eight-row grid would be wrong.
                rowCount: Number.isFinite(receipt.rowCount) ? receipt.rowCount : 0,
                // The grid was still changing when the budget ran out: the rows below are what the
                // page showed at that moment, not a settled table. Worth saying, because the caller
                // otherwise cannot tell this from a complete read.
                ...(receipt.settled ? {} : {extractError: 'the table was still updating when the result was read'}),
            };
        } catch (error) {
            return {
                ok: true,
                steps,
                title: '',
                text: '',
                extractError: scrub(error && error.message ? error.message : 'extract unavailable'),
            };
        }
    } catch (error) {
        return {ok: false, error: 'step failed', message: scrub(error && error.message ? error.message : error), steps};
    } finally {
        // The mark only chose the node for this run. Clearing it here also covers a step that
        // failed halfway, which returned before the old clean-up at the end of the loop.
        //
        // The replay strip goes with it. The plugin also removes it, but that call goes through a
        // ZK event thread that may already be gone, and a strip that outlives its run is a lie
        // about the page state. This is the one place that still has the browser.
        if (page) {
            try {
                await page.evaluate(() => {
                    document.querySelectorAll('[data-myappx-target]').forEach((el) => {
                        el.removeAttribute('data-myappx-target');
                    });
                    const overlay = document.querySelector('[data-myappx-overlay]');
                    if (overlay && overlay.parentNode) {
                        overlay.parentNode.removeChild(overlay);
                    }
                });
            } catch {
                // The page may already be gone with the session.
            }
        }
        if (session && keepSession) {
            // The next press on this chip acts in the same page, so its session is handed over
            // rather than torn down and opened again.
            session.at = Date.now();
            replaySession = session;
        } else {
            // Not awaited. The receipt is finished once the page has been cleaned up, and tearing
            // the CDP session down is several round trips with nothing left to read: waiting for it
            // here held the card on "reading the result" after the result already existed. The
            // reply is written first and the close is awaited by dispatch, so the next run still
            // starts from a released session.
            closeInBackground(stagehand);
        }
    }
}

/**
 * Detach from the browser without making the caller wait for it.
 * <p>
 * Replay attaches once and closes once; the close is what frees the CDP connection, so it must not
 * be dropped, only moved off the reply path. {@link #pendingClose} is what the next run waits on.
 *
 * @param {object|null} stagehand the session this run opened, or null when it never opened
 */
function closeInBackground(stagehand) {
    if (!stagehand) {
        return;
    }
    pendingClose = Promise.resolve()
        .then(() => stagehand.close())
        .catch(() => undefined);
}

/**
 * Let go of the session a replay left attached, before a call that needs the browser to itself.
 * <p>
 * A recording registers listeners on the page and keeps one `evaluate` parked for its whole
 * lifetime; an observation drives the same page with a model. Sharing the connection with a
 * cached replay session would make those two interleave on one CDP client, so the cache is
 * dropped first and the close is awaited.
 */
async function releaseReplaySession() {
    const cached = replaySession;
    replaySession = null;
    if (cached && cached.stagehand) {
        closeInBackground(cached.stagehand);
    }
    await pendingClose;
}

async function dispatch(method, params) {
    const body = params || {};
    if (method === 'stagehand.observe') {
        await releaseReplaySession();
        return observe(body);
    }
    if (method === 'stagehand.run') {
        return run(body);
    }
    if (method === 'stagehand.record') {
        await releaseReplaySession();
        return record(body);
    }
    if (method === 'stagehand.record.stop') {
        return recordStop(body);
    }
    if (method === 'stagehand.close') {
        // Drop the session a replay left attached, so a close asked for at shutdown really closes.
        if (replaySession && replaySession.stagehand) {
            closeInBackground(replaySession.stagehand);
            replaySession = null;
        }
        await pendingClose;
        return {ok: true};
    }
    throw new Error('unknown method');
}

const input = createInterface({input: process.stdin});
input.on('line', (line) => {
    const text = line.trim();
    if (!text) {
        return;
    }
    let message;
    try {
        message = JSON.parse(text);
    } catch {
        return;
    }
    if (message.id == null) {
        return;
    }
    dispatch(message.method, message.params)
        .then((result) => {
            process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', id: message.id, result})}\n`);
            // The reply is out; only now may the previous session finish closing. A close that
            // failed or is still running must not turn a finished run into an error, so this only
            // waits, and never reports.
            return pendingClose;
        })
        .catch((error) => {
            process.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: {message: scrub(error && error.message ? error.message : error)},
            })}\n`);
        });
});
