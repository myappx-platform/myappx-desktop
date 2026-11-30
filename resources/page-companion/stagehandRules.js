// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

'use strict';

/** Methods a frozen action may name. press is omitted: Enter commits a document. */
const METHODS = new Set([
    'click',
    'fill',
    'type',
    'select',
    'selectOptionFromDropdown',
    'hover',
    'doubleClick',
    'scrollTo',
]);

const SLOT = /%([A-Za-z][A-Za-z0-9_]*)%/g;

/**
 * Step and window budgets. The main process mirrors these in
 * src/app/pageCompanion/pageCallTimeout.ts, and the plugin mirrors them in
 * BrowserTemplateRunner. A budget below the host's own per-act timeout made the caller report
 * "step failed" while the host was still clicking.
 */
const PAGE_MAX_ACTIONS = 20;
const PAGE_STEP_SECONDS = 20;
const PAGE_OBSERVE_SECONDS = 120;

function isShell(url) {
    const lower = (url || '').toLowerCase();
    return !lower ||
        lower.startsWith('chrome://') ||
        lower.startsWith('devtools://') ||
        lower.startsWith('myappx-desktop://') ||
        lower.startsWith('mattermost-desktop://');
}

function scrub(text) {
    return String(text || '').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').slice(0, 400);
}

/**
 * The focused /webui page when its URL was passed in, otherwise the first webui page.
 * Shell pages are never chosen.
 */
function pickWebuiPage(pages, preferredUrl) {
    const webui = (pages || []).filter((page) => page && !isShell(page.url) && String(page.url).includes('/webui'));
    if (webui.length === 0) {
        return null;
    }
    const wanted = (preferredUrl || '').trim();
    if (wanted) {
        const match = webui.find((page) => page.url === wanted);
        if (match) {
            return match;
        }
    }
    return webui[0];
}

function actionProblem(action) {
    if (!action || !action.selector) {
        return 'selector not found';
    }
    const method = typeof action.method === 'string' ? action.method.trim() : '';
    if (!method || !METHODS.has(method)) {
        return 'unknown action';
    }
    return null;
}

/** Stagehand's handler name. select is the stored alias. */
function stagehandMethod(method) {
    return method === 'select' ? 'selectOptionFromDropdown' : method;
}

/** Placeholder names that the variables object does not supply. */
function missingSlots(actions, variables) {
    const missing = [];
    const values = variables || {};
    for (const action of actions || []) {
        const args = Array.isArray(action && action.arguments) ? action.arguments : [];
        for (const argument of args) {
            SLOT.lastIndex = 0;
            let found = SLOT.exec(String(argument));
            while (found) {
                const name = found[1];
                if (values[name] == null) {
                    missing.push(name);
                }
                found = SLOT.exec(String(argument));
            }
        }
    }
    return missing;
}

/** No visible window means observe must stop before a model call. */
function observeStop(token) {
    return token ? null : 'the window did not appear';
}

/** Recording maps a raw DOM event name onto one of METHODS, or nothing when it is not recorded. */
const RECORDED_EVENTS = {
    click: 'click',
    dblclick: 'doubleClick',
    change: 'fill',
};

/**
 * Methods a recording may freeze. Hover and scroll are noise: a pointer crossing a row would
 * become a step, and a scroll is never what the user meant to record. {@code press} is out for
 * the same reason it is out of a capture: Enter commits a document.
 */
function recordedMethod(eventName) {
    const name = String(eventName || '').trim().toLowerCase();
    return RECORDED_EVENTS[name] || '';
}

/**
 * A selector built from what the control is, not from where it sits.
 * <p>
 * The published template this replaces carried `/html[1]/body[1]/div[1]/…/input[1]`. That path
 * is only true for the exact frame it was observed in: the next open, one extra message on the
 * dashboard, and the replay fails with "selector not found". Recording therefore prefers the
 * ZK instance name, then an id, then a stable attribute, and only falls back to a path among
 * siblings of the same tag.
 *
 * @returns {string} an xpath the replay already understands, or '' when nothing stable exists
 */
function controlSelector(spec) {
    const field = spec || {};
    const instanceName = String(field.instanceName || '').trim();
    if (instanceName) {
        return `xpath=//*[@instanceName=${xpathLiteral(instanceName)}]`;
    }
    const id = String(field.id || '').trim();
    if (id) {
        return `xpath=//*[@id=${xpathLiteral(id)}]`;
    }
    const uuid = String(field.uuid || '').trim();
    if (uuid) {
        return `xpath=//*[@uuid=${xpathLiteral(uuid)}]`;
    }
    const buttonName = String(field.buttonName || '').trim();
    if (buttonName) {
        return `xpath=//button[@name=${xpathLiteral(buttonName)}]`;
    }
    const label = String(field.label || '').trim();
    if (label) {
        return `xpath=//*[normalize-space(text())=${xpathLiteral(label)}]`;
    }
    return '';
}

/** Quote a value for an XPath string literal without breaking on quotes in the value. */
function xpathLiteral(value) {
    const text = String(value == null ? '' : value);
    if (!text.includes("'")) {
        return `'${text}'`;
    }
    if (!text.includes('"')) {
        return `"${text}"`;
    }
    const parts = text.split("'").map((part) => `'${part}'`);
    return `concat(${parts.join(', "\'", ')})`;
}

/** Receipt root for this round only. An empty token matches nothing. */
function receiptSelector(token) {
    const safe = String(token || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safe) {
        return '';
    }
    return `[data-myappx-active="${safe}"]`;
}

function classifyObserveError(error, configured) {
    if (!configured) {
        return 'capture model is not configured';
    }
    const text = scrub(error && error.message ? error.message : error);

    // The client marks a sentence the server already worded. That includes the quota refusal
    // ("1200 of 1000 tokens used in this Day"), which names no model at all, so it cannot be
    // recognised by its prefix.
    if (error && error.stated) {
        return text;
    }

    // The client and the server already worded a model failure ("the capture model is rate
    // limited or out of quota", "The capture model rejected the configured Access Key"). Folding
    // those into one sentence throws away the only part the user can act on.
    const stated = /^(the |The )?capture model [A-Za-z]/;
    const reachable = /not reachable|webSocketDebuggerUrl missing|cdp version/i;
    const webui = /webui page was not found|no webui/i;
    const window = /no control in the open window/i;
    const selector = /no selector/i;
    const model = /401|403|api key|schema|unavailable/i;
    if (stated.test(text)) {
        // "the capture model is not reachable" names the server, not the browser, so this must be
        // checked before the browser sentence below.
        return text;
    }
    if (reachable.test(text)) {
        return 'the browser is not reachable';
    }
    if (webui.test(text)) {
        return 'the webui page was not found';
    }
    if (window.test(text)) {
        return 'no control in the open window';
    }
    if (selector.test(text)) {
        return 'observe returned no selector';
    }
    if (model.test(text)) {
        return 'capture model is not available';
    }
    return 'observe failed';
}

// ESLint wants ESM, but the ESM host imports this by name, which Node supports for a `.js` file
// whose exports are a statically readable object literal.
// eslint-disable-next-line import/no-commonjs
module.exports = {
    METHODS,
    PAGE_MAX_ACTIONS,
    PAGE_OBSERVE_SECONDS,
    PAGE_STEP_SECONDS,
    actionProblem,
    classifyObserveError,
    controlSelector,
    isShell,
    missingSlots,
    observeStop,
    pickWebuiPage,
    receiptSelector,
    recordedMethod,
    scrub,
    stagehandMethod,
    xpathLiteral,
};
