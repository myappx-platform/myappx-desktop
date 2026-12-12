// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

const {
    actionProblem,
    classifyObserveError,
    clipMark,
    controlSelector,
    looksVolatileId,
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
    isDataRow,
    ROW_EDITOR_SELECTOR,
    recordedMethod,
    recordedTextSlot,
    recordedSelectSlot,
    rememberSelect,
    selectorMatchesMark,
    selectDescription,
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

        // No slot name: each change is saved as its own slot, so the click that only focused
        // that field is still a duplicate.
        expect(withoutFocusClicks(events, '', {firstFillSlots: true}).map((item) => item.event)).
            toEqual(['change', 'click']);

        // Without that option the text change is discarded, so the click is the only record.
        expect(withoutFocusClicks(events, '').map((item) => item.event)).toEqual(['click', 'change', 'click']);

        // A double click is its own step. The click before it is not a focus for a text change.
        const row = {instanceName: 'row', label: 'row'};
        expect(withoutFocusClicks([
            {...row, event: 'click'},
            {...row, event: 'dblclick'},
        ], 'name')).toHaveLength(2);

        // A later field is a slot too, so the click that only focused it is dropped as well.
        const code = {instanceName: 'Value', label: '编码'};
        expect(withoutFocusClicks([
            {...name, event: 'click'},
            {...name, event: 'change', value: 'Patio'},
            {...code, event: 'click'},
            {...code, event: 'change', value: 'P'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['change', 'change']);

        // A click with nothing typed after it is the step.
        expect(withoutFocusClicks([
            {...refresh, event: 'click'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['click']);

        // Text typed into a lookup and not picked from a list is a slot. The opening click only
        // focused the field.
        const box = {instanceName: 'C_BPartner_ID', title: '业务伙伴', label: '业务伙伴', combobox: true};
        expect(withoutFocusClicks([
            {...box, event: 'click'},
            {...box, event: 'change', value: 'Patio'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['change']);
    });

    it('matches an observed selector by the recorded column or button name', () => {
        expect(selectorMatchesMark("xpath=//*[@instanceName='Name']", 'Name')).toBe(true);
        expect(selectorMatchesMark("xpath=//button[@name='Refresh']", 'Refresh')).toBe(true);

        // The model's description is not the match, and a document position is not a selector.
        expect(selectorMatchesMark('xpath=/html[1]/body[1]/input[1]', 'Name')).toBe(false);
        expect(selectorMatchesMark("xpath=//*[@instanceName='Value']", 'Name')).toBe(false);
        expect(selectorMatchesMark("xpath=//*[@instanceName='Name']", '')).toBe(false);
    });

    it('names a column that is not a slot name as field', () => {
        expect(slotNameFor('', 'Name')).toBe('Name');
        expect(slotNameFor('', 'Value')).toBe('Value');
        expect(slotNameFor('', '123Field')).toBe('field');
        expect(slotNameFor('', '名称')).toBe('field');
        expect(slotNameFor('product', '123Field')).toBe('product');

        const taken = {};
        const first = recordedTextSlot({event: 'change', value: 'A', title: '一'}, taken);
        expect(first.slot).toBe('field');
        taken[first.slot] = first.selector;
        const second = recordedTextSlot({event: 'change', value: 'B', title: '二'}, taken);
        expect(second.slot).toBe('field2');

        // Value is the column. An unnamed control must not share that key ignoring case.
        const value = recordedTextSlot({event: 'change', instanceName: 'Value', value: 'P'}, {});
        expect(value.slot).toBe('Value');
        const unnamed = recordedTextSlot(
            {event: 'change', value: 'X', title: '备注'},
            {Value: value.selector});
        expect(unnamed.slot.toLowerCase()).not.toBe('value');

        // Field and field are one key, so the second control takes the next suffix.
        const named = recordedTextSlot({event: 'change', instanceName: 'Field', value: 'A'}, {});
        const other = recordedTextSlot(
            {event: 'change', instanceName: 'field', value: 'B'},
            {Field: named.selector});
        expect(other.slot).toBe('field2');
    });

    it('records only a click, a double click, a committed text change and a choice', () => {
        expect(recordedMethod('click')).toBe('click');
        expect(recordedMethod('dblclick')).toBe('doubleClick');
        expect(recordedMethod('change')).toBe('fill');

        // A choice from a dropdown is a step of its own: recorded as a click it replayed as
        // "open the list", which left the filter empty and the next step read everything.
        expect(recordedMethod('select')).toBe('select');
        expect(recordedMethod('mouseover')).toBe('');
        expect(recordedMethod('scroll')).toBe('');
        expect(recordedMethod('keydown')).toBe('');
    });

    it('names a choice by the field and the option, so neither end is lost', () => {
        expect(selectDescription('存储仓库或服务点', 'HQ Transit')).toBe('存储仓库或服务点 → HQ Transit');

        // Never "field → field": a title that is the chosen text says it once.
        expect(selectDescription('HQ Transit', 'HQ Transit')).toBe('HQ Transit');
        expect(selectDescription('', 'HQ Transit')).toBe('HQ Transit');
        expect(selectDescription('存储仓库或服务点', '')).toBe('存储仓库或服务点');
    });

    it('presses the option the step named, and never a different one that contains it', () => {
        // A row is the text it shows. That is what the recorder froze, and what replay reads.
        const rows = ['HQ Transit Depot', 'HQ Transit', 'Headquarters'];

        // The exact row wins even when a longer one appears first.
        expect(pickOption(rows, 'HQ Transit')).toBe(1);
        expect(pickOption(rows, 'HQ Transit Depot')).toBe(0);

        // A row that only contains the wanted text is a miss, not a guess. Choosing the depot and
        // reporting success would be worse than failing: the operator gets the wrong record.
        expect(pickOption(['HQ Transit Depot'], 'HQ Transit')).toBe(-1);
        expect(pickOption(['HQ Transit · 主仓'], 'HQ Transit')).toBe(-1);
        expect(pickOption(['HQ Transit HQ'], 'HQ Transit')).toBe(-1);

        // Case and collapsed whitespace are the same option: a ZK row renders with padding and
        // breaks that the recorded text does not have.
        expect(pickOption(['HQ  Transit'], 'hq transit')).toBe(0);
        expect(pickOption([' hq transit '], 'HQ Transit')).toBe(0);
        expect(pickOption(['HQ\nTransit'], 'HQ Transit')).toBe(0);
        expect(pickOption([{text: 'hq\ntransit'}], 'HQ Transit')).toBe(0);

        // Nothing matches: -1, and the caller reports the option it could not find.
        expect(pickOption(['Headquarters'], 'HQ Transit')).toBe(-1);
        expect(pickOption([], 'HQ Transit')).toBe(-1);
        expect(pickOption(rows, '')).toBe(-1);
        expect(pickOption(rows, '   ')).toBe(-1);
        expect(pickOption(undefined, 'HQ Transit')).toBe(-1);

        // An empty row is not a match for an empty request: pressing the first blank row would
        // choose something the operator never saw.
        expect(pickOption(['', 'HQ'], '')).toBe(-1);
        expect(pickOption([''], 'HQ Transit')).toBe(-1);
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

    it('never freezes a ZK element id, which changes on the next open', () => {
        // What the toolbar of a real form reported: no instanceName, only ZK's render counter.
        // Freezing it produced a template that looked valid and failed on the very next run.
        expect(looksVolatileId('c03Xnj1', 'c03Xnj1')).toBe(true);
        expect(looksVolatileId('c03X3y1', 'c03X3y1')).toBe(true);
        expect(looksVolatileId('c03X1i1-btn', 'c03X1i1-btn')).toBe(true);
        expect(looksVolatileId('c03X1i1-btn', 'c03X9zz9')).toBe(false);
        expect(looksVolatileId('refresh', 'refresh')).toBe(true);
        expect(looksVolatileId('', '')).toBe(false);

        expect(controlSelector({id: 'c03Xnj1', uuid: 'c03Xnj1'})).toBe('');

        // It falls through to the marks that do survive: a button name, then the visible text.
        expect(controlSelector({id: 'c03Xnj1', uuid: 'c03Xnj1', buttonName: 'Refresh'})).toBe("xpath=//button[@name='Refresh']");
        expect(controlSelector({id: 'c03Xnj1', uuid: 'c03Xnj1', label: '刷新'})).toBe("xpath=//*[normalize-space(.)='刷新']");

        // An application-assigned id is still used: it differs from the element's uuid.
        expect(controlSelector({id: 'refresh', uuid: 'c03Xnj1'})).toBe("xpath=//*[@id='refresh']");
    });

    it('treats an id equal to its uuid as a render counter, whatever the prefix', () => {
        // The ZK invariant. Three prefixes have appeared in this project; a prefix list is a race
        // the recorder always loses, because the generator is free to pick a new one.
        for (const id of ['i60Kqg1', 'i60Kug1', 'oIdAzf1', 'c03Xnj1', 'zz9Abc', 'whatever']) {
            expect(looksVolatileId(id, id)).toBe(true);
            expect(controlSelector({id, uuid: id})).toBe('');
        }

        // A deliberately assigned id differs from the uuid and is kept.
        expect(looksVolatileId('btnRefresh', 'i60Kqg1')).toBe(false);
        expect(controlSelector({id: 'btnRefresh', uuid: 'i60Kqg1'})).toBe("xpath=//*[@id='btnRefresh']");

        // The real step 10 of form-103, as it is stored today: it must now fall through to text.
        expect(controlSelector({id: 'i60Kqg1', uuid: 'i60Kqg1', label: '刷新', buttonName: ''})).
            toBe("xpath=//*[normalize-space(.)='刷新']");
    });

    it('treats a wrapper node of a uuid as the same render counter', () => {
        // ZK renders one node per kind and stamps it with the widget's uuid plus a suffix. The
        // form-103 recording froze `wYgEzd2-btn` and `wYgE7g2-chdex`: both looked stable because
        // the id differed from the bare uuid, and neither resolves on the next open.
        expect(looksVolatileId('wYgEzd2-btn', 'wYgEzd2')).toBe(true);
        expect(looksVolatileId('wYgE7g2-chdex', 'wYgE7g2')).toBe(true);
        expect(looksVolatileId('z1EKf42-btn', 'z1EKf42')).toBe(true);

        // A wrapper of a counter, recorded before the uuid was available at all.
        expect(looksVolatileId('wYgEzd2-btn')).toBe(true);
        expect(looksVolatileId('wYgE7g2-chdex')).toBe(true);

        // The step falls through to the control's own words, which do survive.
        expect(controlSelector({id: 'wYgEzd2-btn', uuid: 'wYgEzd2', label: '展开'})).
            toBe("xpath=//*[normalize-space(.)='展开']");
        expect(controlSelector({id: 'wYgE7g2-chdex', uuid: 'wYgE7g2', buttonName: ''})).toBe('');

        // Only the wrapper of *this* uuid is a counter. A different stem is an authored id.
        expect(looksVolatileId('c03X1i1-btn', 'c03X9zz9')).toBe(false);
        expect(controlSelector({id: 'c03X1i1-btn', uuid: 'c03X9zz9'})).toBe("xpath=//*[@id='c03X1i1-btn']");
    });

    it('cuts a recorded mark to what the IPC schema accepts', () => {
        // The schema is strict: one over-long field rejects the whole replay, and the operator is
        // told the desktop app refused the request. A form whose instance name is unusually long
        // must still produce a template that runs.
        expect(clipMark('x'.repeat(200), 'column')).toHaveLength(120);
        expect(clipMark('x'.repeat(200), 'button')).toHaveLength(120);
        expect(clipMark('x'.repeat(200), 'title')).toHaveLength(120);
        expect(clipMark('x'.repeat(600), 'description')).toHaveLength(500);

        // A short value is kept as it was, trimmed.
        expect(clipMark('  refresh  ', 'title')).toBe('refresh');

        // An unknown field falls back to the tightest limit rather than passing the value through.
        expect(clipMark('x'.repeat(200), 'unknown')).toHaveLength(120);

        // A missing value is empty, not the string "undefined".
        expect(clipMark(undefined, 'column')).toBe('');
        expect(clipMark(null, 'column')).toBe('');
    });

    it('reads the data rows of a form, not its filters or its calendar', () => {
        // The live form-103 window, as the extract saw it. The filter panel is a grid of editors
        // and the date field had its popup open; both used to be reported as result rows.
        const grids = [
            {
                rows: [
                    {hasEditor: true, cells: ['', 'Location', 'Material', 'End Date']},
                    {hasEditor: true, cells: ['', '', '', 'December 2026']},
                ],
            },
            {
                rows: [
                    {hasEditor: false, cells: ['HQ', 'Default HQ Locator', '2004-08-13', 'Oak_Oak Tree', 'Inventory Out -']},
                    {hasEditor: false, cells: ['HQ', 'Default Store', '2003-12-30', 'Azalea Bush', 'Customer Delivery']},
                ],
            },
        ];

        expect(receiptRows(grids)).toEqual([
            'HQ | Default HQ Locator | 2004-08-13 | Oak_Oak Tree | Inventory Out -',
            'HQ | Default Store | 2003-12-30 | Azalea Bush | Customer Delivery',
        ]);
    });

    it('keeps a listbox row whose Yes-No cell is a checkbox', () => {
        // iDempiere renders every Boolean cell as an input, including a read-only Active column.
        // Treating that as a filter dropped the whole list. A grid of editors is still a filter.
        const grids = [
            {
                listbox: true,
                rows: [
                    {hasEditor: true, cells: ['Patio Chair', 'Y']},
                    {hasEditor: true, cells: ['Oak Tree', 'N']},
                ],
            },
            {
                rows: [
                    {hasEditor: true, cells: ['Name', 'Patio']},
                ],
            },
        ];
        expect(receiptRows(grids)).toEqual([
            'Patio Chair | Y',
            'Oak Tree | N',
        ]);
    });

    it('keeps a long data row instead of dropping it', () => {
        // The old rule kept only text under 180 characters, which discarded the real rows and left
        // the short filter labels behind. A row of five wide cells is well past that and is data.
        const wide = Array.from({length: 5}, () => 'x'.repeat(80));
        const rows = receiptRows([{rows: [{hasEditor: false, cells: wide}]}]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toContain('x'.repeat(80));
    });

    it('caps the receipt at the row limit and skips empty cells', () => {
        const many = Array.from({length: 30}, (unused, i) => ({hasEditor: false, cells: ['HQ', String(i)]}));
        expect(receiptRows([{rows: many}])).toHaveLength(20);
        expect(receiptRows([{rows: [{hasEditor: false, cells: ['', '  ', 'HQ']}]}])).toEqual(['HQ']);
        expect(receiptRows([])).toEqual([]);
        expect(receiptRows(null)).toEqual([]);
    });

    it('keeps a cell in place instead of closing the gap it left', () => {
        // The material-transactions grid has fourteen columns and four of them are empty on most
        // rows. Dropping the empty ones moved the transaction type and the quantity under the wrong
        // heading, so the printed line no longer matched the header and the panel could not total
        // anything. The line may still be compact, but the aligned row must not be.
        const table = receiptTable([{
            columns: ['', '', '组织', '库位', '收发日期', '物料', '物料属性', '事务类型', '异动数量'],
            rows: [{
                hasEditor: false,
                cells: ['', '', 'HQ', 'Default Store Locator', '2004-08-13', 'Oak_Oak Tree', '', '存货移入 +', '4'],
            }],
        }]);
        expect(table.columns).toHaveLength(9);
        expect(table.rows[0]).toEqual(['', '', 'HQ', 'Default Store Locator', '2004-08-13', 'Oak_Oak Tree', '', '存货移入 +', '4']);
        expect(table.rows[0][8]).toBe('4');
        // The printed line stays compact: a run of separators reads as noise, not as a column.
        expect(table.lines[0]).toBe('HQ | Default Store Locator | 2004-08-13 | Oak_Oak Tree | 存货移入 + | 4');
    });

    it('reads the table with a header, not the filter panel beside it', () => {
        // The filter panel above the grid is a `.z-grid` as well: one pseudo-row of labels and a
        // calendar, no `.z-columns`. Counting rows would pick the real table by luck; the header is
        // what proves which one is the result.
        const panel = {
            rows: [{hasEditor: false, cells: ['组织', '起始日期', '12月 2026周一周二周三']}],
        };
        const table = {
            columns: ['组织', '物料', '异动数量'],
            rows: [
                {hasEditor: false, cells: ['HQ', 'Oak_Oak Tree', '4']},
                {hasEditor: false, cells: ['HQ', 'Azalea Bush', '-4']},
            ],
        };
        expect(receiptTableOf([panel, table])).toBe(table);
        expect(receiptTableOf([panel])).toBeNull();
        const read = receiptTable([panel, table]);
        expect(read.columns).toEqual(['组织', '物料', '异动数量']);
        expect(read.rows).toHaveLength(2);
        // The panel's calendar row must not be counted as a result.
        expect(read.lines.some((line) => line.includes('周一周二'))).toBe(false);
    });

    it('pads a short row so the columns after it keep their place', () => {
        const read = receiptTable([{
            columns: ['组织', '物料', '异动数量', '事务类型'],
            rows: [{hasEditor: false, cells: ['HQ', 'Oak_Oak Tree', '4']}],
        }]);
        expect(read.rows[0]).toHaveLength(4);
        expect(read.rows[0][3]).toBe('');
    });

    it('still reads a grid that carries no header the old way', () => {
        // A companion older than the header read sends no columns. The receipt must not go empty
        // there: it falls back to scanning every grid, which is what it always did.
        const read = receiptTable([
            {rows: [{hasEditor: true, cells: ['Location', 'Material']}]},
            {rows: [{hasEditor: false, cells: ['HQ', 'Oak_Oak Tree']}]},
        ]);
        expect(read.columns).toEqual([]);
        expect(read.lines).toEqual(['HQ | Oak_Oak Tree']);
        expect(read.rows).toEqual([['HQ', 'Oak_Oak Tree']]);
    });

    it('does not treat the old rows as a settled grid', () => {
        // The frame right after the click still shows the previous result. ZK draws its busy mask
        // only after `zk.procDelay` (900ms), so the first looks show the old table with no mask at
        // all; two of them used to end the wait and the receipt reported those rows as the result.
        const oldRows = {at: 0, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false};
        expect(gridSettleDecision([oldRows])).toBe('pending');
        expect(gridSettleDecision([
            oldRows,
            {at: 250, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false},
            {at: 500, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false},
        ])).toBe('pending');
    });

    it('settles once the redraw has landed and stopped', () => {
        const oldRows = {at: 0, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false};
        const newRows = {at: 500, grids: 1, signature: '2\nHQ | Chair\nHQ | Table', mask: false};

        // The rows changed, so the server answered. One more look at the same rows is the result.
        expect(gridSettleDecision([oldRows, newRows])).toBe('pending');
        expect(gridSettleDecision([oldRows, newRows, {...newRows, at: 750}])).toBe('settled');
    });

    it('ignores rows seen behind a busy mask', () => {
        // A mask means the server has not answered; whatever is behind it is the old table, even
        // if it has looked the same for a while and even if it changed under the mask.
        const same = {at: 0, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false};
        expect(gridSettleDecision([
            same,
            {at: 1300, grids: 1, signature: same.signature, mask: true},
        ])).toBe('pending');

        // Mask clears onto the same rows: that is the answer to a search that found the same rows.
        expect(gridSettleDecision([
            same,
            {at: 1300, grids: 1, signature: same.signature, mask: true},
            {at: 1550, grids: 1, signature: same.signature, mask: false},
            {at: 1800, grids: 1, signature: same.signature, mask: false},
        ])).toBe('settled');
    });

    it('waits out ZK busy delay when the rows never change', () => {
        // No mask ever arrives (a fast local click), so the only signal is time: the table has to
        // hold still past 900ms before "the same rows" can mean "the same rows came back".
        const same = {at: 0, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false};
        expect(gridSettleDecision([same, {...same, at: 500}])).toBe('pending');
        expect(gridSettleDecision([same, {...same, at: 900}])).toBe('pending');
        expect(gridSettleDecision([same, {...same, at: 1250}])).toBe('settled');
    });

    it('settles as soon as the client says its request queue is empty', () => {
        // A refresh that returns the same rows is the case the timed floor was for: without a
        // signal from the page there is nothing to distinguish "the server answered with these
        // rows" from "the server has not answered". `zAu.processing()` is that signal, so the wait
        // ends after one confirming poll instead of holding for 1.2s.
        const busy = {at: 0, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false, zkBusy: true};
        const idle = {at: 250, grids: 1, signature: '8\nHQ | Oak\nHQ | Azalea', mask: false, zkBusy: false};

        // Still queued: nothing to read yet, however still the table looks.
        expect(gridSettleDecision([busy])).toBe('pending');
        expect(gridSettleDecision([busy, {...busy, at: 250}])).toBe('pending');

        // The response has been applied. The rows on screen are the answer.
        expect(gridSettleDecision([busy, idle])).toBe('settled');
    });

    it('still settles without a confirming poll when the same frame answers', () => {
        // The first sample can already be idle (a click whose response beat the first look).
        const idle = {at: 0, grids: 1, signature: '8\nHQ | Oak', mask: false, zkBusy: false};
        expect(gridSettleDecision([idle, {...idle, at: 250}])).toBe('settled');
        expect(gridSettleDecision([idle])).toBe('pending');
    });

    it('keeps the long floor when the page cannot report its queue', () => {
        // An older companion, or a page that is not ZK: `zkBusy` is undefined, so silence must not
        // be read as idle. The 1200ms floor covers `zk.procDelay` and stays in force.
        const same = {at: 0, grids: 1, signature: '8\nHQ | Oak', mask: false};
        expect(gridSettleDecision([same, {...same, at: 250}])).toBe('pending');
        expect(gridSettleDecision([same, {...same, at: 1000}])).toBe('pending');
        expect(gridSettleDecision([same, {...same, at: 1200}])).toBe('settled');
    });

    it('treats a queued request like a mask', () => {
        // `zkBusy` true is as good as a mask: the rows behind it are the previous result even when
        // they changed under it, because the push that will replace them has not landed.
        const before = {at: 0, grids: 1, signature: '8\nHQ | Oak', mask: false, zkBusy: false};
        expect(gridSettleDecision([
            before,
            {at: 250, grids: 1, signature: '2\nHQ | Chair', mask: false, zkBusy: true},
        ])).toBe('pending');
        expect(gridSettleDecision([
            before,
            {at: 250, grids: 1, signature: '2\nHQ | Chair', mask: false, zkBusy: true},
            {at: 500, grids: 1, signature: '2\nHQ | Chair', mask: false, zkBusy: false},
        ])).toBe('settled');
    });

    it('does not let a desktop request hold a grid that has already redrawn', () => {
        // The rows left the first frame and then held still. `zAu.processing()` is the whole
        // desktop, so a heartbeat or a detail panel arriving after that must not restart the
        // wait. The idle window is what separates "just changed" from "done changing".
        const before = {at: 0, grids: 1, signature: '8\nHQ | Oak', mask: false, zkBusy: false};
        const landed = {at: 200, grids: 1, signature: '2\nHQ | Chair', mask: false, zkBusy: true};
        expect(gridSettleDecision([before, landed])).toBe('pending');
        expect(gridSettleDecision([
            before,
            landed,
            {...landed, at: 200 + 250},
        ])).toBe('settled');
    });

    it('keeps waiting while a queued request has not changed the rows', () => {
        // Nothing has replaced the first frame. Desktop busy here is the refresh itself, and
        // reading now would report the pre-refresh table. Time alone does not end that wait.
        const same = {at: 0, grids: 1, signature: '8\nHQ | Oak', mask: false, zkBusy: true};
        expect(gridSettleDecision([
            same,
            {...same, at: 500},
            {...same, at: 1500},
            {...same, at: 3000},
        ])).toBe('pending');
    });

    it('settles at once when the surface has no visible grid', () => {
        expect(gridSettleDecision([{at: 0, grids: 0, signature: '', mask: false}])).toBe('settled');
        expect(gridSettleDecision([])).toBe('pending');
    });

    it('counts a selected row checkbox as data, not as a filter', () => {
        // GridTabRowRenderer puts a selection checkbox in every row of a window grid, and Yes-No
        // cells are checkboxes too. Treating any input as an editor emptied the receipt on those
        // windows, so the rule is: only a text input, select or textarea makes a row a filter.
        expect(isDataRow({hasEditor: false}, false)).toBe(true);
        expect(isDataRow({hasEditor: true}, false)).toBe(false);
        expect(isDataRow({hasEditor: true}, true)).toBe(true);
        expect(isDataRow(null, false)).toBe(false);
        expect(ROW_EDITOR_SELECTOR).toBe('input:not([type=checkbox]), select, textarea');
    });

    it('titles the receipt with the tab label when there is no window caption', () => {
        // A tab panel renders no caption, and the operator reads the tab name; activeWindow marks
        // the surface by the same rule, so the receipt has to agree with it.
        expect(receiptTitle({caption: 'Material Transactions', tab: 'Inbound'})).toBe('Material Transactions');
        expect(receiptTitle({caption: '  ', tab: 'Inbound'})).toBe('Inbound');
        expect(receiptTitle({})).toBe('');
        expect(receiptTitle(null)).toBe('');
    });

    it('keeps an authored id that merely ends in a digit', () => {
        // The suffix rule must not degenerate into "looks odd, drop it": an id the application
        // assigned is what makes a template survive a re-open, so a false positive costs a step.
        for (const id of ['order-item', 'btnRefresh', 'refresh', 'M_Product0Name', 'item2']) {
            expect(looksVolatileId(id)).toBe(false);
            expect(controlSelector({id})).toBe(`xpath=//*[@id='${id}']`);
        }
    });

    it('recognises the observed prefixes when no uuid is available', () => {
        // The fallback for a payload without a uuid (an older host, or a control read outside the
        // carrier walk). Case-sensitive on purpose, so a lowercase application id is not swept in.
        for (const id of ['c03Xnj1', 'oIdAzf1', 'i60Kqg1', 'z1EKf42', 'z1EKj42']) {
            expect(looksVolatileId(id)).toBe(true);
        }
        for (const id of ['refresh', 'oidabc', 'ibm', 'M_Product0Name', '']) {
            expect(looksVolatileId(id)).toBe(false);
        }
    });

    it('names an icon button by its title, because it has no text and no name', () => {
        // The live form's buttons, exactly as the page renders them:
        //   <button id="z1EKf42" class="img-btn btn-refresh z-button" title="刷新"></button>
        // textContent is empty and there is no name attribute, so a text selector matches nothing.
        const refresh = {
            instanceName: '',
            id: 'z1EKf42',
            uuid: 'z1EKf42',
            buttonName: '',
            title: '刷新',
            label: '刷新',
        };
        const ok = {
            instanceName: '',
            id: 'z1EKj42',
            uuid: 'z1EKj42',
            buttonName: '',
            title: 'OK',
            label: 'OK',
        };
        expect(controlSelector(refresh)).toBe("xpath=//*[@title='刷新']");
        expect(controlSelector(ok)).toBe("xpath=//*[@title='OK']");

        // Never the render counter, which is what broke the replay.
        expect(controlSelector(refresh)).not.toContain('z1EKf42');

        // A control with real text keeps using its text when it has no title.
        expect(controlSelector({id: 'x', uuid: 'x', title: '', label: 'Save'})).
            toBe("xpath=//*[normalize-space(.)='Save']");

        // instanceName still outranks everything.
        expect(controlSelector({instanceName: 'Name', id: 'z1EK', uuid: 'z1EK', title: '刷新', label: '刷新'})).
            toBe("xpath=//*[@instanceName='Name']");

        // A button name outranks the title.
        expect(controlSelector({id: 'z1EK', uuid: 'z1EK', buttonName: 'btnRefresh', title: '刷新'})).
            toBe("xpath=//button[@name='btnRefresh']");
    });

    it('collapses a click that repeats the step before it', () => {
        const click = (label) => ({event: 'click', instanceName: '', id: '', uuid: '', buttonName: '', label});

        // One Refresh recorded as two identical clicks (ZK repaint) becomes one step.
        expect(withoutFocusClicks([click('刷新'), click('刷新'), click('OK')], '', {firstFillSlots: true})).
            toHaveLength(2);

        // Pressing the same button again after another action is a real second press.
        expect(withoutFocusClicks([click('刷新'), click('OK'), click('刷新')], '', {firstFillSlots: true})).
            toHaveLength(3);

        // Only consecutive repeats collapse.
        expect(withoutFocusClicks([click('刷新'), click('刷新'), click('刷新')], '', {firstFillSlots: true})).
            toHaveLength(1);
    });

    it('keeps the choice and drops the click that opened the list', () => {
        // What the warehouse filter reported: pressing the field, then choosing an option. Both
        // resolve to the same combobox, because the option list is inside the widget.
        const warehouse = {instanceName: 'M_Warehouse_ID', title: '存储仓库或服务点', combobox: true};
        const events = [
            {...warehouse, event: 'click', label: '存储仓库或服务点'},
            {...warehouse, event: 'select', value: 'HQ Transit', label: '存储仓库或服务点'},
        ];
        const kept = withoutFocusClicks(events, '', {firstFillSlots: true});
        expect(kept.map((item) => item.event)).toEqual(['select']);
        expect(kept[0].value).toBe('HQ Transit');

        // A change the combobox then reports for the chosen text is the same step again.
        expect(withoutFocusClicks([
            {...warehouse, event: 'click', label: '存储仓库或服务点'},
            {...warehouse, event: 'select', value: 'HQ Transit', label: '存储仓库或服务点'},
            {...warehouse, event: 'change', value: 'HQ Transit', label: '存储仓库或服务点'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['select']);

        // A click on one field and a choice in another are two steps.
        const other = {instanceName: 'M_Product_ID', title: '产品', combobox: true};
        expect(withoutFocusClicks([
            {...warehouse, event: 'click', label: '存储仓库或服务点'},
            {...other, event: 'select', value: 'Patio', label: '产品'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['click', 'select']);

        // A change on the same control between the opening click and the select is the same step.
        expect(withoutFocusClicks([
            {...warehouse, event: 'click', label: '存储仓库或服务点'},
            {...warehouse, event: 'change', value: 'HQ Transit', label: '存储仓库或服务点'},
            {...warehouse, event: 'select', value: 'HQ Transit', label: '存储仓库或服务点'},
        ], '', {firstFillSlots: true}).map((item) => item.event)).toEqual(['select']);
    });

    it('names every committed text field as its own slot', () => {
        const taken = {};
        const value = recordedTextSlot({event: 'change', instanceName: 'Value', value: 'P'}, taken);
        expect(value).toEqual({
            slot: 'Value',
            sample: 'P',
            selector: "xpath=//*[@instanceName='Value']",
        });
        taken[value.slot] = value.selector;

        const name = recordedTextSlot({event: 'change', instanceName: 'Name', value: 'Patio'}, taken);
        expect(name.slot).toBe('Name');
        expect(name.sample).toBe('Patio');
        taken[name.slot] = name.selector;

        // The same field keeps its slot; the caller replaces the sample.
        const again = recordedTextSlot({event: 'change', instanceName: 'Name', value: 'Chair'}, taken);
        expect(again.slot).toBe('Name');
        expect(again.sample).toBe('Chair');

        expect(recordedTextSlot({event: 'change', instanceName: 'Name', value: '  '}, taken)).toBeNull();

        // A lookup the operator typed into is a slot. The select path, not this one, owns a choice.
        const lookup = recordedTextSlot({
            event: 'change', instanceName: 'C_BPartner_ID', value: 'Patio', combobox: true,
        }, taken);
        expect(lookup.slot).toBe('C_BPartner_ID');
        expect(lookup.sample).toBe('Patio');
    });

    it('turns a dropdown into a slot and keeps the last choice', () => {
        const taken = {};
        const actions = [];
        const selectIndex = {};
        const first = recordedSelectSlot({
            event: 'select',
            instanceName: 'M_Warehouse_ID',
            value: 'HQ Warehouse',
            title: '存储仓库或服务点',
            combobox: true,
        }, taken);
        expect(first).toEqual({
            slot: 'M_Warehouse_ID',
            sample: 'HQ Warehouse',
            selector: "xpath=//*[@instanceName='M_Warehouse_ID']",
        });
        rememberSelect(actions, selectIndex, taken, first, '存储仓库或服务点', {column: 'M_Warehouse_ID'});

        const second = recordedSelectSlot({
            event: 'select',
            instanceName: 'M_Warehouse_ID',
            value: 'HQ Transit',
        }, taken);
        expect(second.slot).toBe('M_Warehouse_ID');
        rememberSelect(actions, selectIndex, taken, second, '存储仓库或服务点', {column: 'M_Warehouse_ID'});
        expect(actions).toHaveLength(1);
        expect(actions[0].arguments).toEqual(['%M_Warehouse_ID%']);
        expect(actions[0].sample).toBe('HQ Transit');
        expect(actions[0].description).toBe('存储仓库或服务点');

        // A control with no column is still a slot when its title can name it.
        const titled = recordedSelectSlot({event: 'select', value: 'Patio', title: '产品'}, {});
        expect(titled.slot).toBe('field');
        expect(titled.selector).toBe("xpath=//*[@title='产品']");

        // Nothing stable to point at stays a frozen option, which is what the host does on null.
        expect(recordedSelectSlot({event: 'select', value: 'Patio'}, {})).toBeNull();
        expect(recordedSelectSlot({event: 'change', instanceName: 'Name', value: 'Patio'}, {})).toBeNull();
    });

    it('knows the oId family the form and window renderers use', () => {
        // The ids a real form recorded at 00:16: `oId` + a per-render counter. The earlier rule
        // only knew `c03X…`, so these were frozen and every replay missed them.
        for (const id of ['oIdAzf1', 'oIdA452', 'oIdA7t2', 'oIdA855', 'oIdA8t2']) {
            expect(looksVolatileId(id, id)).toBe(true);
            expect(controlSelector({id, uuid: id})).toBe('');
        }

        // The prefix is case-sensitive, so a lowercase application id is not swept in.
        expect(looksVolatileId('oidabc')).toBe(false);
        expect(controlSelector({id: 'oidabc'})).toBe("xpath=//*[@id='oidabc']");

        // A toolbar button with no name still yields a usable selector: its visible text.
        expect(controlSelector({id: 'oIdAzf1', uuid: 'oIdAzf1', label: '刷新'})).
            toBe("xpath=//*[normalize-space(.)='刷新']");
    });

    it('does not fall back to uuid, which carries the same render counter', () => {
        // ZK renders `uuid="oIdA452"` on the same element whose id is generated. Preferring it
        // produced selectors that looked stable and could never match.
        expect(controlSelector({uuid: 'oIdA452'})).toBe('');
        expect(controlSelector({uuid: 'c03Xnj1'})).toBe('');
        expect(controlSelector({uuid: 'oIdA452', label: 'Weeder_Weeder'})).
            toBe("xpath=//*[normalize-space(.)='Weeder_Weeder']");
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
