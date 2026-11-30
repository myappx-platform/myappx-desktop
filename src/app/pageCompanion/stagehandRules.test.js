// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

const {
    actionProblem,
    classifyObserveError,
    controlSelector,
    missingSlots,
    observeStop,
    pickWebuiPage,
    receiptSelector,
    recordedMethod,
    scrub,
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
    });

    it('quotes a value that contains a quote', () => {
        expect(xpathLiteral('plain')).toBe("'plain'");
        expect(xpathLiteral("it's")).toBe('"it\'s"');
        expect(xpathLiteral('a\'b"c')).toContain('concat(');
    });
});
