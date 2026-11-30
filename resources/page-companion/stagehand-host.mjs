// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createInterface} from 'readline';

import {
    actionProblem,
    classifyObserveError,
    controlSelector,
    missingSlots,
    observeStop,
    PAGE_MAX_ACTIONS,
    PAGE_OBSERVE_SECONDS,
    PAGE_STEP_SECONDS,
    pickWebuiPage,
    receiptSelector,
    recordedMethod,
    scrub,
    stagehandMethod,
} from './stagehandRules.js';
import {inferenceOptions, ServerLlmClient} from './serverLlmClient.js';

/** The label Stagehand records in metrics and caches. The client itself answers every call. */
const MODEL_NAME = 'openai/deepseek-flash';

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

function choosePage(stagehand, preferredUrl) {
    const pages = stagehand.context.pages().map((page) => ({page, url: pageUrl(page)}));
    const picked = pickWebuiPage(pages, preferredUrl);
    return picked ? picked.page : null;
}

async function activeWindow(page) {
    return page.evaluate(() => {
        const windows = Array.from(document.querySelectorAll('.z-window')).filter((el) => {
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        });
        const active = windows.length ? windows[windows.length - 1] : null;
        if (!active) {
            return {caption: '', token: ''};
        }
        const captionEl = active.querySelector('.z-caption-content, .z-window-header');
        const caption = captionEl ? (captionEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const token = `myappx-window-${Date.now()}`;
        document.querySelectorAll('[data-myappx-active]').forEach((el) => {
            el.removeAttribute('data-myappx-active');
        });
        active.setAttribute('data-myappx-active', token);
        return {caption, token};
    });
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

async function insideWindow(page, actions, token) {
    if (!token) {
        return [];
    }
    const selectors = actions.map((action) => action.selector || '');
    const flags = await page.evaluate((payload) => {
        function node(selector) {
            if (!selector) {
                return null;
            }
            const expr = selector.startsWith('xpath=') ? selector.slice(6) : selector;
            if (selector.startsWith('xpath=') || expr.startsWith('/')) {
                const found = document.evaluate(expr, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
                return found.singleNodeValue;
            }
            try {
                return document.querySelector(expr);
            } catch {
                return null;
            }
        }
        const active = document.querySelector(`[data-myappx-active="${payload.token}"]`);
        return payload.selectors.map((selector) => {
            const el = node(selector);
            return !!(el && active && active.contains(el));
        });
    }, {selectors, token});
    return actions.filter((_action, index) => flags[index]);
}

async function readReceipt(page, token) {
    const selector = receiptSelector(token);
    if (!selector) {
        return {title: '', text: ''};
    }
    return page.evaluate((sel) => {
        const active = document.querySelector(sel);
        if (!active) {
            return {title: '', text: ''};
        }
        const captionEl = active.querySelector('.z-caption-content, .z-window-header');
        const title = captionEl ? (captionEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const rows = Array.from(active.querySelectorAll('.z-listbox .z-listitem, .z-grid .z-row'))
            .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter((text) => text.length > 0 && text.length < 180)
            .slice(0, 20);
        return {title, text: rows.join('\n')};
    }, selector);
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
    try {
        stagehand = await openSession(port, false);
        const page = choosePage(stagehand, params.preferredUrl);
        if (!page) {
            return {ok: false, error: 'the webui page was not found', actions: []};
        }
        const windowInfo = await waitForWindow(page);
        if (!windowInfo.token) {
            return {ok: false, error: 'the window did not appear', actions: []};
        }
        const raw = await page.evaluate(recordInWindow, {
            token: windowInfo.token,
            durationMs,
            maxActions: PAGE_MAX_ACTIONS,
        });
        const actions = keepRecorded(raw && raw.events, slot);
        if (actions.length === 0) {
            return {ok: false, error: 'nothing was recorded', actions: []};
        }
        return {ok: true, actions, caption: (raw && raw.caption) || ''};
    } catch (error) {
        return {ok: false, error: scrub(error && error.message ? error.message : error), actions: []};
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
 * Runs inside the page. Collects raw control facts for each click and committed text change,
 * then stops at the deadline or when the action cap is reached.
 */
async function recordInWindow(spec) {
    const {token, durationMs, maxActions} = spec;
    const events = [];
    const labelOf = (el) => {        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) {
            return text.slice(0, 80);
        }
        const title = (el.getAttribute('title') || '').trim();
        if (title) {
            return title.slice(0, 80);
        }
        const aria = (el.getAttribute('aria-label') || '').trim();
        return aria ? aria.slice(0, 80) : '';
    };
    const factsOf = (el) => ({
        instanceName: (el.getAttribute('instanceName') || '').trim(),
        id: (el.id || '').trim(),
        uuid: (el.getAttribute('uuid') || '').trim(),
        buttonName: (el.getAttribute('name') || '').trim(),
        label: labelOf(el),
        tag: (el.tagName || '').toLowerCase(),
    });
    const root = () => document.querySelector(`[data-myappx-active="${token}"]`);
    const inside = (el) => {
        const active = root();
        return !!(active && el && active.contains(el));
    };
    return new Promise((resolve) => {
        let finished = false;

        // A banner the user can press to end the recording. Without it the only ways out were the
        // deadline or the action cap, and the user has no idea either exists.
        const banner = document.createElement('div');
        banner.setAttribute('data-myappx-record-stop', '1');
        banner.textContent = '停止录制 / Stop recording';
        banner.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;' +
            'padding:8px 14px;border-radius:999px;background:#dc2626;color:#fff;' +
            'font:600 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.25);';
        const finish = () => {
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
            resolve({events, caption});
        };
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
            if (event.target && event.target.closest && event.target.closest('[data-myappx-record-stop]')) {
                finish();
                return;
            }
            push('click', event.target);
        };
        const onDouble = (event) => {
            push('dblclick', event.target);
        };
        const onChange = (event) => {
            const el = event.target;
            push('change', el, {value: el && el.value != null ? String(el.value) : ''});
        };
        document.addEventListener('click', onClick, true);
        document.addEventListener('dblclick', onDouble, true);
        document.addEventListener('change', onChange, true);
        document.body.appendChild(banner);
        const timer = setTimeout(finish, durationMs);
    });
}

/** Turn the raw page facts into frozen actions, dropping what a replay must not carry. */
function keepRecorded(events, slot) {
    const actions = [];
    let slotUsed = false;
    for (const item of events || []) {
        const method = recordedMethod(item.event);
        if (!method) {
            continue;
        }
        const selector = controlSelector(item);
        if (!selector) {
            continue;
        }
        const description = String(item.label || item.instanceName || item.buttonName || '').trim();
        if (!description) {
            continue;
        }
        if (method === 'fill') {
            // A text change without a slot name would freeze the value the user happened to type.
            // Only the first one is templated, matching PageTemplateRules.freeze.
            if (!slot || slotUsed) {
                continue;
            }
            slotUsed = true;
            actions.push({description, method: 'fill', selector, arguments: [`%${slot}%`]});
            continue;
        }
        actions.push({description, method, selector, arguments: []});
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
        const kept = await insideWindow(page, withSelector, windowInfo.token);
        if (withSelector.length > 0 && kept.length === 0) {
            return {ok: false, error: 'no control in the open window'};
        }
        if (kept.length === 0) {
            return {ok: false, error: 'observe returned no selector'};
        }
        return {ok: true, actions: kept};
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
    const variables = params.variables || {};
    const missing = missingSlots(actions, variables);
    if (missing.length > 0) {
        return {ok: false, error: `MissingSlot: ${missing[0]}`, steps: []};
    }
    const port = String(params.port || '');
    if (!port) {
        return {ok: false, error: 'cdp is not open', steps: []};
    }
    let stagehand;
    const steps = [];
    try {
        stagehand = await openSession(port, false);
        const page = choosePage(stagehand, params.preferredUrl);
        if (!page) {
            return {ok: false, error: 'the webui page was not found', steps};
        }
        const windowInfo = await waitForWindow(page);
        if (!windowInfo.token) {
            return {ok: false, error: 'the window did not appear', steps};
        }
        for (const action of actions) {
            const seq = action.seq != null ? action.seq : steps.length + 1;
            let result;
            try {
                result = await stagehand.act({
                    description: action.description || '',
                    method: stagehandMethod(action.method),
                    selector: action.selector,
                    arguments: Array.isArray(action.arguments) ? action.arguments : [],
                }, {page, variables, timeout: PAGE_STEP_SECONDS * 1000});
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
            const receipt = await readReceipt(page, windowInfo.token);
            return {ok: true, steps, title: receipt.title || '', text: receipt.text || ''};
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
        if (stagehand) {
            try {
                await stagehand.close();
            } catch {
                // close must leave the Electron window up
            }
        }
    }
}

async function dispatch(method, params) {
    const body = params || {};
    if (method === 'stagehand.observe') {
        return observe(body);
    }
    if (method === 'stagehand.run') {
        return run(body);
    }
    if (method === 'stagehand.record') {
        return record(body);
    }
    if (method === 'stagehand.close') {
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
        })
        .catch((error) => {
            process.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: {message: scrub(error && error.message ? error.message : error)},
            })}\n`);
        });
});
