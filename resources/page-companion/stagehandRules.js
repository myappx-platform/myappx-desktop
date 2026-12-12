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

/**
 * The row, grid and settle rules live in stagehandSettle.js: they decide when a redrawn table has
 * stopped moving, which is one concern shared by the extract and the settle check. Re-exported
 * here so the host keeps one import block.
 */
const {
    GRID_SETTLE_MS,
    GRID_SETTLE_POLL_MS,
    GRID_SETTLE_QUIET_MS,
    GRID_SETTLE_IDLE_MS,
    RECEIPT_BUSY_SELECTOR,
    RECEIPT_GRID_SELECTOR,
    RECEIPT_ROW_SELECTOR,
    ROW_EDITOR_SELECTOR,
    gridSettleDecision,
    isDataRow,
    // eslint-disable-next-line import/no-commonjs
} = require('./stagehandSettle.js');

// The receipt rules live in their own module: which grid is the result, and the cells in columns.
// Re-exported here so the host keeps one import block and an older reader keeps working.
const {
    RECEIPT_CELL_SELECTOR,
    RECEIPT_COLUMN_SELECTOR,
    RECEIPT_PLAIN_CELL_SELECTOR,
    receiptRows,
    receiptSelector,
    receiptTable,
    receiptTableOf,
    receiptTitle,
    // eslint-disable-next-line import/no-commonjs
} = require('./stagehandReceipt.js');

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
 * Longest value a frozen step may carry for each field.
 * <p>
 * The same numbers as {@code Validator.ts#frozenActionSchema}. That schema is strict and rejects a
 * whole replay when one field is longer, so a control whose instance name is unusually long would
 * make every run of the template fail at the IPC boundary — with the operator told the desktop app
 * refused the request, which names neither the field nor the step. Truncating here keeps a record
 * that replays; the full value is not needed, because these are matches, not payloads.
 */
const MARK_LIMITS = {description: 500, column: 120, button: 120, title: 120};

/** Cut a frozen-step string to what the IPC schema accepts. */
function clipMark(value, name) {
    const text = String(value || '').trim();
    const limit = MARK_LIMITS[name] || 120;
    return text.length <= limit ? text : text.slice(0, limit);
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

/**
 * Copy each supplied value onto the spelling a step uses.
 * <p>
 * The slot is looked up without regard to case, but the substitution is an exact `%name%`
 * replacement. Without this, a value typed for `name` would leave `%Name%` in the step and the
 * literal placeholder would be typed into the field.
 */
function alignVariables(actions, variables) {
    const supplied = variables || {};
    const keyFor = (name) => {
        if (Object.prototype.hasOwnProperty.call(supplied, name)) {
            return name;
        }
        return Object.keys(supplied).find((each) => each.toLowerCase() === name.toLowerCase());
    };
    const out = {};
    for (const action of actions || []) {
        const args = Array.isArray(action && action.arguments) ? action.arguments : [];
        for (const argument of args) {
            const text = String(argument);
            SLOT.lastIndex = 0;
            let found = SLOT.exec(text);
            while (found) {
                const name = found[1];
                if (!Object.prototype.hasOwnProperty.call(out, name)) {
                    const from = keyFor(name);
                    if (from !== undefined) {
                        out[name] = supplied[from];
                    }
                }
                found = SLOT.exec(text);
            }
        }
    }
    return out;
}

/** Placeholder names that the variables object does not supply. Matched without regard to case. */
function missingSlots(actions, variables) {
    const missing = [];
    const values = variables || {};
    const lookup = (name) => {
        if (Object.prototype.hasOwnProperty.call(values, name)) {
            return values[name];
        }
        const key = Object.keys(values).find((each) => each.toLowerCase() === name.toLowerCase());
        return key === undefined ? undefined : values[key];
    };
    for (const action of actions || []) {
        const args = Array.isArray(action && action.arguments) ? action.arguments : [];
        for (const argument of args) {
            SLOT.lastIndex = 0;
            let found = SLOT.exec(String(argument));
            while (found) {
                const name = found[1];
                if (lookup(name) == null) {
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

/**
 * How long a stop written on the page still counts.
 * <p>
 * A stop can arrive while the recording call is still attaching: the connect allows 20 seconds and
 * the window wait 8 more, so the flag has to survive that. It must not survive the recording, or a
 * second press after the first one already finished would end the next recording the moment it
 * starts.
 */
const STOP_REQUEST_WINDOW_MS = 60000;

/**
 * Whether a stop requested on the page applies to the recording that is starting now.
 * <p>
 * The page carries only a timestamp. Reading the clock here, rather than inside the page function,
 * is what makes the rule testable: a flag older than {@link STOP_REQUEST_WINDOW_MS} belongs to a
 * recording that already ended, and honouring it would return an empty result for steps the user
 * has not taken yet.
 *
 * @param {number} requestedAt when the stop was written, or 0/undefined when there is none
 * @param {number} [now]       the current time, injected by tests
 * @returns {boolean} true when this stop was meant for the recording that is starting
 */
function stopRequestFresh(requestedAt, now) {
    const at = Number(requestedAt) || 0;
    if (at <= 0) {
        return false;
    }
    const clock = Number(now) || Date.now();
    const age = clock - at;
    return age >= 0 && age < STOP_REQUEST_WINDOW_MS;
}

/**
 * Recording maps a raw DOM event name onto one of METHODS, or nothing when it is not recorded.
 * <p>
 * `select` is the recorder's own word for a click on a dropdown option. It is not a DOM event: the
 * recorder recognises the option and reports the choice that came out of it. Recording it as a
 * click lost the value, and a template that only opened the list replayed as a dropdown nobody had
 * chosen from.
 */
const RECORDED_EVENTS = {
    click: 'click',
    dblclick: 'doubleClick',
    change: 'fill',
    select: 'select',
};

/**
 * Attributes that mark a ZK node as the control a click belongs to.
 * <p>
 * This is about finding the right element to read facts from, not about what gets frozen as a
 * selector. `uuid` stays in the list because every ZK widget renders one, and it is what lets a
 * control inside a plain `<div>` be recognised at all; it is no longer used to build a selector,
 * because ZK fills it with the same per-render counter as `id` (see {@link looksVolatileId}).
 * The recorder spells the same list out inline, since its body is serialized into the page; this
 * copy is what the test pins.
 */
const CARRIER_SELECTOR = '[instanceName], button, .z-button, .z-toolbarbutton, [uuid], [name]';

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
 * The name a recorded step is described by, from the facts the page reported.
 * <p>
 * A combobox holds its option list inside its own widget, so `textContent` on it is every option at
 * once: the warehouse filter was recorded with an eighty-character run of warehouse names as its
 * step text. Its `title` is the name the operator reads, and it is the same on the next open.
 */
function recordedDescription(item) {
    const facts = item || {};
    const titled = String(facts.title || '').trim();
    if (facts.combobox && titled) {
        return titled;
    }
    return String(facts.label || facts.instanceName || facts.buttonName || '').trim();
}

/**
 * The row elements a dropdown renders for its options.
 * <p>
 * ZK's combobox lists `.z-comboitem`. A bandbox instead opens a `.z-bandpopup` panel whose rows are
 * plain listbox items, so they only count inside that panel — an unscoped `.z-listitem` would make
 * every list row on the page look like a dropdown option.
 * <p>
 * The recorder spells this out inline, because its body is serialized into the page where this
 * module does not exist; this copy is what the test pins, and what replay reads.
 */
const OPTION_ROW_SELECTOR = '.z-comboitem, .z-bandpopup .z-listitem';

/**
 * The description of a choice: the field it was made in, and the option that was chosen.
 */
function selectDescription(description, value) {
    const field = String(description || '').trim();
    const chosen = String(value || '').trim();
    if (!chosen) {
        return field;
    }
    if (!field || field === chosen) {
        return chosen;
    }
    return `${field} → ${chosen}`;
}

/** Fold whitespace so a rendered option and a recorded one compare by what is read. */
function normalizeOptionText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/**
 * The index of the option a frozen step asked for, or -1.
 * <p>
 * Exact match only, ignoring case and collapsed whitespace. A row arrives as the text it shows: the
 * recorder froze `option.textContent` when the step was made, and replay reads the same text, so the
 * two ends are comparing the same quantity.
 * <p>
 * There is deliberately no "contains" pass. A containment match chose the wrong record without
 * saying so: `HQ Transit Depot` contains `HQ Transit`, so a step recorded as `HQ Transit` pressed
 * the depot and the run reported success. A miss has to be reported as a miss — a template that
 * says "choose HQ Transit" must never choose something else and call it done.
 * <p>
 * Kept out of the page function on purpose: the matching used to exist only inside an `evaluate`
 * body, where no test could reach it. The page reads the rows and this decides, so a wrong choice
 * is a unit test away.
 *
 * @param {Array<string|{text?: string}>} options the visible rows, in document order
 * @param {string} wanted the value the step froze
 * @returns {number} the index to press, or -1 when no row matches exactly
 */
function pickOption(options, wanted) {
    const list = Array.isArray(options) ? options : [];
    const want = normalizeOptionText(wanted).toLowerCase();
    if (!want) {
        return -1;
    }
    for (let i = 0; i < list.length; i += 1) {
        const row = list[i];

        // A row is either the text itself or `{text}`; nothing else is a row.
        const shown = row != null && typeof row === 'object' ? row.text : row;
        const have = normalizeOptionText(shown).toLowerCase();
        if (have && have === want) {
            return i;
        }
    }
    return -1;
}

/**
 * A raw event this recorder would turn into a step, or null.
 * The same facts {@code keepRecorded} requires: a known method, a stable selector, and a label.
 */
function recordableEvent(item) {
    const method = recordedMethod(item && item.event);
    if (!method) {
        return null;
    }
    const selector = controlSelector(item);
    if (!selector) {
        return null;
    }
    const description = recordedDescription(item);
    if (!description) {
        return null;
    }
    return {method, selector};
}

/**
 * The next raw event a replay would keep, skipping ones that never become a step.
 *
 * @param {Array<object>} list raw page events
 * @param {number} index the event to look past
 * @returns {object|null}
 */
function nextRecordable(list, index) {
    for (let j = index + 1; j < list.length; j += 1) {
        if (recordableEvent(list[j])) {
            return list[j];
        }
    }
    return null;
}

/**
 * Whether a select on this same control follows, with only events on that control in between.
 * <p>
 * A change can sit between the click that opens a list and the select that picks the option.
 * Looking only at the immediate next event kept that opening click.
 *
 * @param {Array<object>} list raw page events
 * @param {number} index the event to look past
 * @param {string} selector the control this event named
 * @returns {boolean}
 */
function selectFollows(list, index, selector) {
    for (let j = index + 1; j < list.length; j += 1) {
        const next = recordableEvent(list[j]);
        if (!next) {
            continue;
        }
        if (next.selector !== selector) {
            return false;
        }
        if (next.method === 'select') {
            return true;
        }
    }
    return false;
}

/**
 * Drop a click that only placed the caret in a field, and a click that repeats the step before it.
 * <p>
 * Focusing a box and then typing fires a click and then a change on the same control. Every such
 * click is dropped when the change will be saved as its own slot. The click stays when text
 * changes are not saved at all, because then the click is the only record of the control.
 * <p>
 * The second rule is about a control pressed more than once: ZK fires a click for the press and the
 * page may repaint the button underneath it, so one Refresh could arrive as two identical clicks
 * and become two steps. A step is dropped only when it matches the previous <em>kept</em> step in
 * both method and target — the same button pressed again after some other action is a real second
 * press and is kept.
 * <p>
 * A choice from a dropdown is one step, not two. The click that opens the list and the select that
 * picks the option name the same control (the option is a descendant of the combobox), so the click
 * is dropped when a select on that control follows it, even if a change on that control sits
 * between them. That change is dropped too: the select already carries the value.
 *
 * @param {Array<object>} events raw page events
 * @param {string} slot slot name for the first text change, or '' when clicks are all that is kept
 * @param {{firstFillSlots?: boolean}} [options] {@code firstFillSlots} when each change will
 *        become a slot named after its own column, so the pairing holds with no name supplied
 * @returns {Array<object>} the events, without those focus clicks and repeated steps
 */
function withoutFocusClicks(events, slot, options) {
    const list = Array.isArray(events) ? events : [];
    const slotName = String(slot || '').trim();
    const templates = Boolean(slotName) || Boolean(options && options.firstFillSlots);
    const drop = new Set();

    // The previous step that survived, for the repeat rule. A fill is never a repeat target:
    // editing the same field twice is legitimate, and the second edit is a fresh value.
    let last = null;
    for (let i = 0; i < list.length; i += 1) {
        const current = recordableEvent(list[i]);
        if (!current) {
            continue;
        }
        if (current.method === 'click') {
            const nextItem = nextRecordable(list, i);
            const next = nextItem ? recordableEvent(nextItem) : null;
            // A lookup the operator typed into, and did not pick from, is a text slot. The click
            // only placed the caret. A select that follows on this control still drops the click
            // below, together with the change.
            if (next && next.method === 'fill' && next.selector === current.selector && templates) {
                drop.add(i);
                continue;
            }

            // A dropdown is opened by a click and chosen from by a select, and both name the same
            // control: the option lives inside the combobox the click landed on. Keeping the click
            // recorded a step that opened the list and chose nothing, so a template that looked
            // like "pick the warehouse" replayed as "show the warehouse list" and the next step
            // ran against an empty filter. A change on that control between the two is not a
            // different step, so the scan does not stop there.
            if (selectFollows(list, i, current.selector)) {
                drop.add(i);
                continue;
            }
        }
        if (current.method === 'fill' && selectFollows(list, i, current.selector)) {
            drop.add(i);
            continue;
        }
        if (last && current.method === 'fill' && last.method === 'select' &&
                current.selector === last.selector) {
            // A combobox that reports the chosen text as a change would otherwise be recorded
            // twice: the select already carries the value, and the fill would turn a fixed read
            // condition into a slot the operator has to type on every run.
            drop.add(i);
            continue;
        }
        if (last && current.method === 'click' && last.method === 'click' &&
                current.selector === last.selector) {
            drop.add(i);
            continue;
        }
        last = current;
    }
    return list.filter((item, index) => !drop.has(index));
}

/**
 * The slot a committed text change becomes, or null when this change is not kept.
 * <p>
 * An empty commit is not a slot. A change that belongs to a dropdown never reaches here: the
 * caller drops it when a select on that control carries the chosen text. Text typed into a
 * lookup and left there is a slot, the same as any other field. The same control reuses its
 * slot, so a later edit only replaces the sample. Two controls that cannot be named from a
 * column get {@code field}, then {@code field2}. The number only keeps them apart.
 *
 * @param {object} item a page event
 * @param {Object<string, string>} taken slot name to the selector that already owns it
 * @returns {{slot: string, sample: string, selector: string}|null}
 */
function recordedTextSlot(item, taken) {
    if (!item || recordedMethod(item.event) !== 'fill') {
        return null;
    }
    const sample = clipMark(item.value || '', 'description');
    if (!sample) {
        return null;
    }
    const column = String(item.instanceName || '').trim();
    const base = slotNameFor('', column);
    if (!(/^[A-Za-z][A-Za-z0-9_]{0,40}$/).test(base)) {
        return null;
    }
    const selector = controlSelector(item) || '';
    const slot = allocateRecordedSlot(base, selector, taken);
    if (!slot) {
        return null;
    }
    return {slot, sample, selector};
}

/**
 * The slot a dropdown choice becomes, or null when the choice cannot be named.
 * <p>
 * The same contract as {@link recordedTextSlot}. The sample is the option's own text, and the
 * slot is the field's column, so a later run can show a dropdown instead of replaying one frozen
 * option. A control with no stable selector stays null: the caller then freezes the option text,
 * which is the behaviour a choice had before it became a slot. A field with no instance name is
 * still a slot — {@code field}, then {@code field2} — because the selector can come from its title.
 *
 * @param {object} item a page event whose event is {@code select}
 * @param {Object<string, string>} taken slot name to the selector that already owns it
 * @returns {{slot: string, sample: string, selector: string}|null}
 */
function recordedSelectSlot(item, taken) {
    if (!item || recordedMethod(item.event) !== 'select') {
        return null;
    }
    const sample = clipMark(item.value || '', 'description');
    if (!sample) {
        return null;
    }
    const selector = controlSelector(item) || '';
    if (!selector) {
        return null;
    }
    const column = String(item.instanceName || '').trim();
    const base = slotNameFor('', column);
    if (!(/^[A-Za-z][A-Za-z0-9_]{0,40}$/).test(base)) {
        return null;
    }
    const slot = allocateRecordedSlot(base, selector, taken);
    if (!slot) {
        return null;
    }
    return {slot, sample, selector};
}

/**
 * Keep one select step per slot.
 * <p>
 * A second choice on the same field replaces the first, the way a second edit of a text field
 * replaces its sample. The description is the field name only: the option is the sample, and
 * freezing it into the description would keep naming an option the next run may not choose.
 *
 * @param {Array<object>} actions the steps gathered so far
 * @param {Object<string, number>} selectIndex slot name to the index of its step
 * @param {Object<string, string>} taken slot name to the selector that owns it
 * @param {{slot: string, sample: string, selector: string}} picked the choice
 * @param {string} description the field name
 * @param {object} marks column, button and title, when the control has them
 */
function rememberSelect(actions, selectIndex, taken, picked, description, marks) {
    const action = {
        description,
        method: 'select',
        selector: picked.selector,
        arguments: [`%${picked.slot}%`],
        sample: picked.sample,
        ...(marks || {}),
    };
    const prior = selectIndex[picked.slot];
    if (prior != null) {
        actions[prior] = action;
        return;
    }
    taken[picked.slot] = picked.selector;
    selectIndex[picked.slot] = actions.length;
    actions.push(action);
}

/**
 * The suffixes ZK appends to a widget's uuid when it has to render more than one node for it.
 * <p>
 * A button renders as `<button id="{uuid}-btn">`, a column heading as `{uuid}-chdex`, a container
 * as `{uuid}-cave`, and so on. The stem is the widget's uuid; the suffix only says which node of
 * that widget this is. Neither half changes meaning between opens — both are render counters.
 */
const ZK_WRAPPER_SUFFIX = '(?:-chdex|-cave|-real|-img|-txt|-dex|-btn|-a|-c)';

/** The render counters this project has seen, for a payload that carries no uuid. */
const ZK_COUNTER_STEM = '(?:c[0-9a-z]{2,}X[0-9a-z]+|oId[0-9A-Za-z]+|i[0-9][0-9A-Za-z]+|z[0-9][0-9A-Za-z]+)';

/** Escape a value for a regular expression body. */
function escapeRegExp(value) {
    return String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether an element id is generated per render and must not be frozen into a template.
 * <p>
 * ZK gives every component without an author-assigned id a uuid from a per-desktop counter, and it
 * renders that same value as the element's `id`. So the reliable test is not a list of prefixes —
 * four have already appeared in this project (`c03Xnj1`, `oIdAzf1`, `i60Kqg1`, `z1EKf42`) — but the
 * ZK invariant: **when the rendered id is the rendered uuid, no one assigned that id**.
 * <p>
 * It is not only the bare uuid. ZK renders a wrapper per node kind, so the id is the uuid plus one
 * or more suffix parts ({@link ZK_WRAPPER_SUFFIX}) — the form's Expand button is `wYgEzd2-btn` and
 * the grid's column heading is `wYgE7g2-chdex`. Comparing only for equality said "someone assigned
 * this" and froze both, and every replay of that template then missed. With the uuid in hand the
 * whole family is recognisable, whatever the generator picked as the stem.
 * <p>
 * The prefix patterns are kept only as a fallback for a payload that carries no uuid (an older
 * host, or a control read outside the carrier walk). There the stem has to end in a digit: every
 * counter this project has seen does, and requiring it keeps an authored id such as `refresh-btn`
 * out of the rule.
 *
 * @param {string} id   the element's id attribute
 * @param {string} uuid the element's uuid, or '' when the caller has none
 * @returns {boolean} true when the id is a render counter and cannot be replayed
 */
function looksVolatileId(id, uuid) {
    const text = String(id || '').trim();
    if (!text) {
        return false;
    }
    const mark = String(uuid || '').trim();
    if (mark) {
        // The bare uuid and every wrapper node derived from it: `{uuid}`, `{uuid}-btn`, …
        return new RegExp(`^${escapeRegExp(mark)}(?:${ZK_WRAPPER_SUFFIX}){0,3}$`).test(text);
    }

    // A known counter, with or without the wrapper parts ZK adds on top of it.
    if (new RegExp(`^${ZK_COUNTER_STEM}(?:${ZK_WRAPPER_SUFFIX})*$`).test(text)) {
        return true;
    }

    // A stem this rule has not seen: still a render counter when it ends in a digit and carries a
    // wrapper part. `wYgEzd2-btn` and `wYgE7g2-chdex` are the two ids that broke form-103 while
    // their prefix was unknown, and a prefix list is a race the generator always wins.
    return new RegExp(`^[A-Za-z][A-Za-z0-9]{3,}[0-9](?:${ZK_WRAPPER_SUFFIX})+$`).test(text);
}

/**
 * A selector built from what the control is, not from where it sits.
 * <p>
 * The published template this replaces carried `/html[1]/body[1]/div[1]/…/input[1]`. That path
 * is only true for the exact frame it was observed in: the next open, one extra message on the
 * dashboard, and the replay fails with "selector not found". Recording therefore prefers the
 * ZK instance name, then a configured id, then a button name, then the control's title (an icon
 * button has no text at all), and only then the visible label.
 * <p>
 * The `uuid` attribute is not used to build a selector: ZK fills it with the same render counter
 * as `id` (`oIdA452`), so freezing it produced selectors that were guaranteed to miss while
 * looking perfectly stable. It is used the other way instead — see {@link looksVolatileId}, which
 * compares the two to recognise an id nobody assigned.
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
    if (id && !looksVolatileId(id, field.uuid)) {
        return `xpath=//*[@id=${xpathLiteral(id)}]`;
    }
    const buttonName = String(field.buttonName || '').trim();
    if (buttonName) {
        return `xpath=//button[@name=${xpathLiteral(buttonName)}]`;
    }

    // An icon button carries no text at all: the live form's Refresh is
    // `<button id="z1EKf42" class="img-btn btn-refresh z-button" title="刷新"></button>` with an
    // empty textContent. Its `title` is the visible name an operator reads, and unlike the id it
    // is the same on the next open. Tried before the text label, which would match nothing here.
    const title = String(field.title || '').trim();
    if (title) {
        return `xpath=//*[@title=${xpathLiteral(title)}]`;
    }
    const label = String(field.label || '').trim();
    if (label) {
        // `.` rather than `text()`: a ZK button is usually `<button><span>Save</span></button>`, and
        // `text()` only reads direct text children. A step that does not raise a DOM event (scrollTo)
        // has no bubbling to fall back on, so it would miss the label entirely.
        return `xpath=//*[normalize-space(.)=${xpathLiteral(label)}]`;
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

/**
 * Whether this selector names a node by its position in the document.
 * <p>
 * Those are the frozen steps that wrote into a hidden tab: `/html[1]/body[1]/…` resolves to
 * whatever sits at that position, including a `display:none` copy of the same form. Rejecting them
 * before the browser is even attached makes the failure immediate and names the fix.
 */
function isPositionSelector(selector) {
    const text = String(selector || '').trim();
    if (!text) {
        return true;
    }
    const expr = text.startsWith('xpath=') ? text.slice('xpath='.length).trim() : text;
    return !expr.startsWith('//');
}

/**
 * Whether an observed selector names the recorded control.
 * <p>
 * The model's description rarely equals the label the page showed, so the match is the column,
 * button name, or title carried inside the selector. A path that only names a document position
 * is refused even when that name happens to appear in it.
 *
 * @param {string} selector the selector the observation returned
 * @param {string} mark     the recorded instanceName, button name, or title
 * @returns {boolean} true when this selector may be kept for that step
 */
function selectorMatchesMark(selector, mark) {
    const name = String(mark || '').trim();
    const text = String(selector || '');
    if (!name || isPositionSelector(text)) {
        return false;
    }

    // Quoted, so a column called Name does not match the attribute instanceName.
    return text.includes(`'${name}'`) || text.includes(`"${name}"`);
}

/**
 * The placeholder name for one control.
 * <p>
 * A name the caller supplied is kept as-is. Recording never supplies one: each field is named
 * from its own column. A column that is empty, not Latin, or starts with a digit cannot be a
 * slot name, so the control uses {@code field}. A second such control is {@code field2}. Neither
 * is {@code value}, which is the column {@code Value} once names are compared without case.
 *
 * @param {string} slot   a name supplied by a caller, or ''
 * @param {string} column the control's instanceName
 * @returns {string} the slot name to freeze
 */
function slotNameFor(slot, column) {
    const supplied = String(slot || '').trim();
    if (supplied) {
        return supplied;
    }
    const fromColumn = String(column || '').replace(/[^A-Za-z0-9_]/g, '');
    if ((/^[A-Za-z][A-Za-z0-9_]{0,40}$/).test(fromColumn)) {
        return fromColumn;
    }
    return 'field';
}

/**
 * A slot name that is not already used by a different control.
 * <p>
 * Names are compared without case, the same way the slot row is stored. {@code Field} and
 * {@code field} are one key. The same selector keeps the spelling it already has.
 *
 * @param {string} base the column name, or {@code field}
 * @param {string} selector the control this step points at
 * @param {Object<string, string>} names slot name to the selector that already owns it
 * @returns {string|null} the name to freeze, or null when no legal suffix is left
 */
function allocateRecordedSlot(base, selector, names) {
    const book = names || {};
    let slot = base;
    let owner = ownedSlot(book, slot);
    if (owner && owner.selector !== selector) {
        let n = 2;
        slot = base + n;
        owner = ownedSlot(book, slot);
        while (owner && owner.selector !== selector) {
            n += 1;
            slot = base + n;
            owner = ownedSlot(book, slot);
            if (!(/^[A-Za-z][A-Za-z0-9_]{0,40}$/).test(slot)) {
                return null;
            }
        }
    }
    if (owner && owner.selector === selector) {
        return owner.name;
    }
    return slot;
}

/** The slot already stored under this name, ignoring case, or null. */
function ownedSlot(names, slot) {
    const wanted = String(slot || '').toLowerCase();
    for (const key of Object.keys(names || {})) {
        if (key.toLowerCase() === wanted) {
            return {name: key, selector: names[key]};
        }
    }
    return null;
}

/**
 * A selector replay can narrow, built from the control's own marks.
 * <p>
 * An empty result is a step that must not be saved. A page position would be refused on the next
 * run, and a control with no instance name, id, button name or text has nothing else to offer.
 *
 * @param {object} facts the control's own marks, as {@link controlSelector} reads them
 * @returns {string} the selector, or '' when the control cannot be named
 */
function stableSelector(facts) {
    const selector = controlSelector(facts);
    if (!selector || isPositionSelector(selector)) {
        return '';
    }
    return selector;
}

/**
 * The selector narrowed to the window this round marked, or null when it cannot be narrowed.
 * <p>
 * An attribute XPath such as `//*[@instanceName='Name']` matches one copy per open tab: ZK hides a
 * tab by setting `display:none` and leaves the DOM in place, so the same field exists five times
 * and the first one in document order is usually a hidden copy. Prefixing the marked window makes
 * the selector name the control the user is looking at.
 * <p>
 * An absolute path (`/html[1]/body[1]/…`) cannot be narrowed: it already names one node by
 * position, and adding a prefix would change its meaning. Those are refused by the caller rather
 * than executed, because executing one is what wrote into a hidden copy.
 *
 * @param {string} selector the frozen selector, with or without the `xpath=` prefix
 * @param {string} token    the `data-myappx-active` value for this round
 * @returns {string|null} the narrowed selector, or null when it cannot be narrowed
 */
function scopeSelector(selector, token) {
    const text = String(selector || '').trim();
    const safe = String(token || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!text || !safe) {
        return null;
    }
    const expr = text.startsWith('xpath=') ? text.slice('xpath='.length).trim() : text;

    // Only a descendant search from the document root can be re-rooted. `/html[...]` is a path
    // from the root; `/` alone or a CSS selector is not our shape.
    if (!expr.startsWith('//')) {
        return null;
    }
    return `xpath=//*[@data-myappx-active=${xpathLiteral(safe)}]${expr}`;
}

/**
 * Which of the visible windows the user is actually working in.
 * <p>
 * The old rule was "the last `.z-window` in document order", which is a dialog as soon as one is
 * open: a lookup window is appended after the form, so the marker landed on it and every click on
 * the form fell outside the marked subtree. A window with editable fields is the form; a dialog
 * has none of its own. Among windows with fields, the one on top wins — comparing the number of
 * fields would be arbitrary, since a form and its popup both have some.
 *
 * @param {Array<{caption?:string, fields?:number, zIndex?:number, area?:number}>} windows
 * @returns {number} index of the chosen window, or -1 when nothing is visible
 */
function pickTargetWindow(windows) {
    const list = Array.isArray(windows) ? windows : [];
    let best = -1;
    let bestHasFields = false;
    let bestZ = -1;
    let bestArea = -1;
    for (let i = 0; i < list.length; i += 1) {
        const entry = list[i] || {};
        const hasFields = (Number(entry.fields) || 0) > 0;
        const z = Number(entry.zIndex) || 0;
        const area = Number(entry.area) || 0;
        if (area <= 0) {
            continue;
        }
        const preferred = hasFields && !bestHasFields;
        const tiedOnFields = hasFields === bestHasFields;
        const higher = tiedOnFields && z > bestZ;
        const sameButBigger = tiedOnFields && z === bestZ && area > bestArea;
        if (preferred || higher || sameButBigger) {
            best = i;
            bestHasFields = hasFields;
            bestZ = z;
            bestArea = area;
        }
    }
    return best;
}

/**
 * Whether the samples taken since the last click show a grid that has finished redrawing.
 *
 * The rule lives in stagehandSettle.js: it decides by elapsed time and by whether the rows
 * actually changed, which is what makes an unchanged table wait out ZK's 900ms busy delay instead
 * of being read as the result. Re-exported with the rest of that module.
 */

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
    GRID_SETTLE_MS,
    GRID_SETTLE_POLL_MS,
    GRID_SETTLE_QUIET_MS,
    GRID_SETTLE_IDLE_MS,
    RECEIPT_BUSY_SELECTOR,
    RECEIPT_CELL_SELECTOR,
    RECEIPT_COLUMN_SELECTOR,
    RECEIPT_GRID_SELECTOR,
    RECEIPT_PLAIN_CELL_SELECTOR,
    RECEIPT_ROW_SELECTOR,
    ROW_EDITOR_SELECTOR,
    OPTION_ROW_SELECTOR,
    PAGE_MAX_ACTIONS,
    PAGE_OBSERVE_SECONDS,
    PAGE_STEP_SECONDS,
    actionProblem,
    classifyObserveError,
    clipMark,
    controlSelector,
    isDataRow,
    isPositionSelector,
    looksVolatileId,
    selectorMatchesMark,
    slotNameFor,
    alignVariables,
    CARRIER_SELECTOR,
    isShell,
    missingSlots,
    observeStop,
    pickOption,
    pickTargetWindow,
    pickWebuiPage,
    receiptSelector,
    receiptRows,
    receiptTable,
    receiptTableOf,
    receiptTitle,
    gridSettleDecision,
    recordedDescription,
    recordedMethod,
    selectDescription,
    recordedTextSlot,
    recordedSelectSlot,
    rememberSelect,
    withoutFocusClicks,
    scopeSelector,
    scrub,
    stableSelector,
    stagehandMethod,
    stopRequestFresh,
    STOP_REQUEST_WINDOW_MS,
    xpathLiteral,
};
