// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

const {
    actionProblem,
    classifyObserveError,
    controlSelector,
    missingSlots,
    observeStop,
    pickTargetWindow,
    pickWebuiPage,
    receiptSelector,
    recordedMethod,
    selectorMatchesMark,
    slotNameFor,
    alignVariables,
    CARRIER_SELECTOR,
    withoutFocusClicks,
    scopeSelector,
    scrub,
    stableSelector,
    stopRequestFresh,
    STOP_REQUEST_WINDOW_MS,
    xpathLiteral,
} = require('../../../resources/page-companion/stagehandRules.js');

describe('stagehand host rules', () => {
    it('prefers the focused webui page and otherwise the first', () => {
        const pages = [
            {url: 'myappx-desktop://renderer/index.html'},
            {url: 'https://localhost:18443/webui/index.zul'},
            {url: 'https://localhost:18443/webui/other.zul'},
        ];
        expect(pickWebuiPage(pages, 'https://localhost:18443/webui/other.zul').url).toBe(pages[2].url);
        expect(pickWebuiPage(pages, '').url).toBe(pages[1].url);
        expect(pickWebuiPage([{url: 'chrome://newtab'}], '')).toBeNull();
    });

    it('rejects an empty method and a key press', () => {
        expect(actionProblem({method: '', selector: 'xpath=/html/body'})).toBe('unknown action');
        expect(actionProblem({method: 'press', selector: 'xpath=/html/body'})).toBe('unknown action');
        expect(actionProblem({method: 'selectOptionFromDropdown', selector: 'xpath=/html/body'})).toBeNull();
        expect(actionProblem({method: 'click'})).toBe('selector not found');
    });

    it('names a placeholder the variables do not supply', () => {
        const actions = [{arguments: ['%nmae%']}];
        expect(missingSlots(actions, {name: 'Patio'})).toEqual(['nmae']);
        expect(missingSlots(actions, {nmae: 'Patio'})).toEqual([]);
    });

    it('stops observe when no window is visible and pins the receipt to this round', () => {
        expect(observeStop('')).toBe('the window did not appear');
        expect(observeStop('myappx-window-2')).toBeNull();
        expect(receiptSelector('myappx-window-2')).toBe('[data-myappx-active="myappx-window-2"]');
        expect(receiptSelector('')).toBe('');
        expect(receiptSelector('myappx-window-1')).not.toBe(receiptSelector('myappx-window-2'));
    });

    it('narrows a feature selector to the window this round marked', () => {
        // The same field exists once per open tab; only the prefixed form names the visible one.
        expect(scopeSelector("xpath=//*[@instanceName='Name']", 'myappx-window-7')).
            toBe("xpath=//*[@data-myappx-active='myappx-window-7']//*[@instanceName='Name']");
        expect(scopeSelector("//*[@id='abc']", 'myappx-window-7')).
            toBe("xpath=//*[@data-myappx-active='myappx-window-7']//*[@id='abc']");
    });

    it('refuses to narrow a page position', () => {
        // `/html[1]/...` already names one node by position; a prefix would change its meaning, and
        // running it as-is is what wrote into a hidden tab.
        expect(scopeSelector('xpath=/html[1]/body[1]/div[1]/input[1]', 'myappx-window-7')).toBeNull();
        expect(scopeSelector('', 'myappx-window-7')).toBeNull();
        expect(scopeSelector("xpath=//*[@id='a']", '')).toBeNull();
        expect(scopeSelector('div.z-window input', 'myappx-window-7')).toBeNull();
    });

    it('picks the window with fields over a dialog, then the higher one', () => {
        const dialog = {caption: '选择', fields: 0, zIndex: 10, area: 900};
        const form = {fields: 12, zIndex: 0, area: 500};
        expect(pickTargetWindow([dialog, form])).toBe(1);
        expect(pickTargetWindow([dialog])).toBe(0);

        // Two forms: the one on top wins, not the one with more fields.
        expect(pickTargetWindow([form, {fields: 3, zIndex: 5, area: 400}])).toBe(1);
        expect(pickTargetWindow([{fields: 3, zIndex: 5, area: 400}, form])).toBe(0);

        // Nothing with an area is visible.
        expect(pickTargetWindow([{fields: 1, area: 0}])).toBe(-1);
        expect(pickTargetWindow([])).toBe(-1);
    });

    it('names the attributes a recorded control can be found by', () => {
        // The recorder looks up the nearest ancestor carrying one of these; `uuid` is the mark
        // every ZK widget renders, so a control inside a plain div is still recordable.
        expect(CARRIER_SELECTOR).toContain('[instanceName]');
        expect(CARRIER_SELECTOR).toContain('[uuid]');
        expect(CARRIER_SELECTOR).toContain('.z-toolbarbutton');
    });

    it('fills a slot typed in one case into a step spelled in another', () => {
        const actions = [{arguments: ['%Name%']}];
        expect(missingSlots(actions, {name: 'Patio'})).toEqual([]);
        expect(alignVariables(actions, {name: 'Patio'})).toEqual({Name: 'Patio'});

        // The same spelling is passed through unchanged, and nothing supplied is still missing.
        expect(alignVariables(actions, {Name: 'Patio'})).toEqual({Name: 'Patio'});
        expect(missingSlots(actions, {})).toEqual(['Name']);
    });

    it('classifies observe failures without keeping a key', () => {
        expect(classifyObserveError(new Error('anything'), false)).toBe('capture model is not configured');
        expect(classifyObserveError(new Error('the browser is not reachable'), true)).toBe('the browser is not reachable');
        expect(classifyObserveError(new Error('the webui page was not found'), true)).toBe('the webui page was not found');
        expect(classifyObserveError(new Error('no control in the open window'), true)).toBe('no control in the open window');
        expect(classifyObserveError(new Error('response 401'), true)).toBe('capture model is not available');
        expect(scrub('sent sk-abcdefghijklmnopqrstuvwxyz')).toBe('sent sk-***');
    });

    it('keeps the model sentence the client or the server already wrote', () => {
        // Both sides word these; folding them into "not available" hides the only actionable part.
        expect(classifyObserveError(new Error('the capture model timed out'), true)).toBe('the capture model timed out');
        expect(classifyObserveError(new Error('the capture model returned no content'), true)).
            toBe('the capture model returned no content');
        expect(classifyObserveError(new Error('The capture model is rate limited or out of quota.'), true)).
            toBe('The capture model is rate limited or out of quota.');
        expect(classifyObserveError(new Error('The capture model returned HTTP 500.'), true)).
            toBe('The capture model returned HTTP 500.');

        // The server is not reachable, which is not the same as the browser being gone.
        expect(classifyObserveError(new Error('the capture model is not reachable'), true)).
            toBe('the capture model is not reachable');
        expect(classifyObserveError(new Error('an unexpected response'), true)).toBe('observe failed');
    });

    it('shows a server refusal that names no model', () => {
        // A quota sentence has no "capture model" prefix, so only the marker can save it.
        const refusal = new Error('1200 of 1000 tokens used in this Day.');
        refusal.stated = true;
        expect(classifyObserveError(refusal, true)).toBe('1200 of 1000 tokens used in this Day.');

        const sameText = new Error('1200 of 1000 tokens used in this Day.');
        expect(classifyObserveError(sameText, true)).toBe('observe failed');
    });

    it('drops the click that only focused a field whose text change is kept', () => {
        const name = {instanceName: 'name', label: '名称'};
        const refresh = {id: 'Refresh', label: '刷新'};
        const events = [
            {...name, event: 'click'},
            {...name, event: 'change', value: 'Patio'},
            {...refresh, event: 'click'},
        ];
        const kept = withoutFocusClicks(events, 'name');
        expect(kept.map((item) => item.event)).toEqual(['change', 'click']);
        expect(kept[1].id).toBe('Refresh');

        // No slot name: the recording names the first change after its own column, so the click
        // that only focused that field is still a duplicate.
        expect(withoutFocusClicks(events, '', {firstFillSlots: true}).map((item) => item.event))
            .toEqual(['change', 'click']);
        // Without that option the text change is discarded, so the click is the only record.
        expect(withoutFocusClicks(events, '').map((item) => item.event)).toEqual(['click', 'change', 'click']);

        // A double click is its own step. The click before it is not a focus for a text change.
        const row = {instanceName: 'row', label: 'row'};
        expect(withoutFocusClicks([
            {...row, event: 'click'},
            {...row, event: 'dblclick'},
        ], 'name')).toHaveLength(2);
    });

    it('matches an observed selector by the recorded column or button name', () => {
        expect(selectorMatchesMark("xpath=//*[@instanceName='Name']", 'Name')).toBe(true);
        expect(selectorMatchesMark("xpath=//button[@name='Refresh']", 'Refresh')).toBe(true);
        // The model's description is not the match, and a document position is not a selector.
        expect(selectorMatchesMark('xpath=/html[1]/body[1]/input[1]', 'Name')).toBe(false);
        expect(selectorMatchesMark("xpath=//*[@instanceName='Value']", 'Name')).toBe(false);
        expect(selectorMatchesMark("xpath=//*[@instanceName='Name']", '')).toBe(false);
    });

    it('names a digit-leading column as the value slot', () => {
        expect(slotNameFor('', 'Name')).toBe('Name');
        expect(slotNameFor('', '123Field')).toBe('value');
        expect(slotNameFor('', '名称')).toBe('value');
        expect(slotNameFor('product', '123Field')).toBe('product');
    });

    it('records only a click, a double click and a committed text change', () => {
        expect(recordedMethod('click')).toBe('click');
        expect(recordedMethod('dblclick')).toBe('doubleClick');
        expect(recordedMethod('change')).toBe('fill');
        expect(recordedMethod('mouseover')).toBe('');
        expect(recordedMethod('scroll')).toBe('');
        expect(recordedMethod('keydown')).toBe('');
    });

    it('locates a control by what it is, not by where it sits', () => {
        expect(controlSelector({instanceName: 'M_Product0Name'})).toBe("xpath=//*[@instanceName='M_Product0Name']");
        expect(controlSelector({id: 'refresh'})).toBe("xpath=//*[@id='refresh']");
        expect(controlSelector({buttonName: 'btnRefresh'})).toBe("xpath=//button[@name='btnRefresh']");
        expect(controlSelector({})).toBe('');

        // A path is never produced: that is what broke the published template.
        expect(controlSelector({instanceName: 'M_Product0Name'})).not.toContain('/html');
        expect(stableSelector({instanceName: 'Name'})).toBe("xpath=//*[@instanceName='Name']");
        expect(stableSelector({label: 'Search'})).toBe("xpath=//*[normalize-space(.)='Search']");
        expect(stableSelector({})).toBe('');
    });

    it('quotes a value that contains a quote', () => {
        expect(xpathLiteral('plain')).toBe("'plain'");
        expect(xpathLiteral("it's")).toBe('"it\'s"');
        expect(xpathLiteral('a\'b"c')).toContain('concat(');
    });

    it('honours a stop only while it still belongs to the recording that is starting', () => {
        const now = 1_000_000;

        // A stop pressed during attach is the case this exists for: the panel could not reach the
        // hook yet, so the flag is the only record of it.
        expect(stopRequestFresh(now - 1000, now)).toBe(true);
        expect(stopRequestFresh(now, now)).toBe(true);

        // Older than the window: it belongs to a recording that already ended. Replaying it would
        // end the next recording before the user did anything.
        expect(stopRequestFresh(now - STOP_REQUEST_WINDOW_MS, now)).toBe(false);
        expect(stopRequestFresh(now - STOP_REQUEST_WINDOW_MS - 1, now)).toBe(false);

        // Nothing was ever written.
        expect(stopRequestFresh(0, now)).toBe(false);
        expect(stopRequestFresh(undefined, now)).toBe(false);
        expect(stopRequestFresh(null, now)).toBe(false);

        // A clock that moved backwards must not resurrect an old stop.
        expect(stopRequestFresh(now + 5000, now)).toBe(false);
    });
});
