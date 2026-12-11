// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * The companion host as it actually runs.
 *
 * This file is the only test that loads `stagehand-host.mjs` in Node. Everything else mocks the
 * spawn, which is how a module that cannot be imported at all (a CommonJS file behind a `.mjs`
 * name, a named import that does not exist) shipped green.
 */

const path = require('path');
const fs = require('fs');
const {spawn, spawnSync} = require('child_process');

const companion = path.join(__dirname, '..', '..', '..', 'resources', 'page-companion');
const script = path.join(companion, 'stagehand-host.mjs');
const node = path.join(companion, 'host', process.platform === 'win32' ? 'node.exe' : 'node');

/**
 * The bundled node and the companion's dependencies are build inputs, not sources: both are
 * gitignored, so a fresh checkout has neither. A test that spawns the host has nothing to prove
 * there, and failing would blame the code for a missing download.
 */
const runnable = fs.existsSync(script) && fs.existsSync(node) && fs.existsSync(path.join(companion, 'node_modules', '@browserbasehq', 'stagehand'));
const whenRunnable = runnable ? describe : describe.skip;

/**
 * Source-level checks that need no browser and no build inputs, so they run on every checkout.
 *
 * The rule being protected was silently broken for three rounds: the recorder read uuid with
 * `getAttribute('uuid')`, and ZK renders no such attribute (0 of 12285 elements on a live form),
 * so the volatile-id test could never fire outside its unit tests. A guard on the text is what
 * catches that class of mistake, because the unit tests fed uuid by hand and stayed green.
 */
describe('page companion host source', () => {
    const source = fs.existsSync(script) ? fs.readFileSync(script, 'utf8') : '';

    it('reads the uuid from the ZK widget, not from a DOM attribute', () => {
        if (!source) {
            return;
        }
        // ZK does not render `uuid` as an attribute, so this always yielded '' and disabled the
        // id === uuid rule. It must go through zk.Widget.$(node).uuid.
        expect(source).not.toContain("getAttribute('uuid')");
        expect(source).toContain('zk.Widget');
        expect(source).toContain('widget.uuid');
    });

    it('captures the title of an icon button', () => {
        if (!source) {
            return;
        }
        // These toolbar buttons have an empty textContent and no name; title is their only
        // visible name, and it is what the label fallback and the repair path rely on.
        expect(source).toContain("getAttribute('title')");
    });

    it('names an unmarked icon button by its title', () => {
        if (!source) {
            return;
        }
        // fillUnmarked used to match only column and button, so a toolbar button that had no
        // selector at click time was dropped. Replay already repairs by title; the stop-time
        // look has to ask for the same mark or the step never gets stored.
        expect(source).toContain('action.column || action.button || action.title');
        expect(source).toContain('Prefer instanceName, button name, and title.');
    });

    it('never reports a missing companion for a replay it did not drop', () => {
        if (!source) {
            return;
        }
        // `no-desktop` is the page's word for "the function is not there". The host never emits
        // it, so its presence here would mean the host blames the page for its own failure.
        expect(source).not.toContain('no-desktop');
    });

    it('reads the receipt through the rules that skip filters, not by text length', () => {
        if (!source) {
            return;
        }

        // The old extract searched the whole window for `.z-grid .z-row` and kept text under 180
        // characters, which reported the filter labels and the calendar popup of a date field as
        // result rows and dropped the data. The rule now lives in a tested function, and the
        // receipt reads the table through it: header, aligned cells, and the printed lines.
        //
        // The behaviour of that function is pinned in stagehandRules.test.js. What is checked here
        // is only the wiring, so a rename does not fail this file while the behaviour stays right:
        // the host reads the receipt through the rule, and the header is part of what it collects.
        expect(source).toContain('receiptTable(');
        expect(source).not.toContain('text.length < 180');
        expect(source).toContain('waitForGridSettled(');
        expect(source).toContain('RECEIPT_COLUMN_SELECTOR');
    });

    it('reports step progress as a notification the client can ignore', () => {
        if (!source) {
            return;
        }

        // The run reply is the whole run. Progress travels as a JSON-RPC notification: no id, so a
        // client that does not know the method drops it instead of mistaking it for a reply.
        expect(source).toContain("method: 'stagehand.progress'");
        expect(source).toContain('reportProgress(');

        // Attaching is its own phase. It used to share "reading the result" with the settle wait at
        // the end, so a cold start looked like a run whose result was already being read.
        expect(source).toContain("{phase: 'attaching'}");
        expect(source).toContain("{phase: 'reading'");
    });

    it('records a dropdown choice as a select, and replays it as one', () => {
        if (!source) {
            return;
        }

        // A ZK combobox renders its option list inside its own widget, so the click that opened the
        // list and the click on the option resolved to the same control and the second one was
        // dropped as a repeat. The template then replayed as "open the list": the filter stayed
        // empty and the next step read the whole grid.
        expect(source).toContain('z-comboitem');
        expect(source).toContain("push('select'");

        // Stagehand's dropdown handler sets a native `<select>`. A ZK combobox is not one, so the
        // call chose nothing and still reported success; the popup's own rows are pressed instead.
        expect(source).toContain('async function chooseOption(');
        expect(source).toContain("action.method === 'select'");

        // The value is what was chosen, and the description keeps both ends.
        expect(source).toContain('selectDescription(');

        // A bandbox's rows are plain listbox items, which are only options inside its own panel.
        expect(source).toContain('.z-bandpopup .z-listitem');
        expect(source).not.toContain('.z-select-item');
        expect(source).not.toContain('.z-chosenbox-item');
    });

    it('finds the field a popup belongs to without the ZK widget tree', () => {
        if (!source) {
            return;
        }

        // ZK moves a popup to `document.body` when it opens, so `closest('.z-combobox')` is null
        // for every option by the time one is pressed. The wrapper points at its popup with
        // `aria-owns`, which survives the move and is plain DOM: without it the only way back to
        // the field is ZK's private widget tree, and a change there would silently drop the step.
        expect(source).toContain('aria-owns');
        expect(source).toContain('const ownerOf = (option) =>');
    });

    it('closes a popup it could not choose from, and waits for the rows in the page', () => {
        if (!source) {
            return;
        }

        // A popup left open is position:absolute on body at the highest z-index: it covers the next
        // step's target, and that click lands on the popup instead of the control.
        expect(source).toContain('async function closePopup(');

        // ZK closes a popup on `onFloatUp`, fired from the document mousedown/mouseup path, and
        // `HTMLElement.click()` dispatches neither. The widget's own `close()` is the only call that
        // always works, so it is what the fallback uses now.
        expect(source).not.toContain('body.click()');
        expect(source).toContain('combo.close({sendOnOpen: true})');

        // Two budgets, two different waits: the popup appearing, and its rows holding still.
        expect(source).toContain('SELECT_POPUP_OPEN_MS');
        expect(source).toContain('SELECT_POPUP_SETTLE_MS');
        expect(source).toContain('SELECT_POPUP_INTERVAL_MS');
        expect(source).not.toContain('SELECT_POPUP_POLL_MS');
        expect(source).not.toContain('SELECT_POPUP_WAIT_MS');
    });

    it('keeps "the dropdown did not open" apart from "no such option"', () => {
        if (!source) {
            return;
        }

        // `ComboWidget._doBtnClick` returns at once when the button is not visible, which is what a
        // read-only field renders: the press succeeds at the DOM level and opens nothing. Reporting
        // that as a missing option sends the operator to re-record a template whose steps are fine.
        expect(source).toContain("'not-open'");
        expect(source).toContain('async function openDropdown(');

        // The popup's own node is the signal, because `aria-expanded` is rendered once as "false"
        // and never updated by ZK.
        expect(source).toContain('aria-owns');
        expect(source).toContain('getComputedStyle(popup)');
    });

    it('opens a dropdown through the widget, not by pressing its button', () => {
        if (!source) {
            return;
        }

        // iDempiere's lookup editor calls `setButtonVisible(false)` on the inner combobox and puts a
        // separate `.editor-button` beside it, which opens a search dialog rather than the list.
        // Pressing the (missing) combobox button there does nothing, so the old code timed out and
        // reported the field as read-only. `ComboWidget.open()` has no such guard.
        const opens = source.slice(source.indexOf('async function openDropdown('));
        const body = opens.slice(0, opens.indexOf('async function chooseOption('));
        const widgetAt = body.indexOf('combo.open(');
        const pressAt = body.indexOf('.click()');
        expect(widgetAt).toBeGreaterThan(-1);

        // Same call the button press makes: a page that refills its list on `onOpen` would show the
        // stale list and look like "the option is not there".
        expect(body).toContain('sendOnOpen: true');

        // The press survives only as a fallback for a page with no readable widget tree, so it has
        // to come after the widget call rather than instead of it.
        expect(pressAt).toBeGreaterThan(widgetAt);
    });

    it('refuses a click the page would ignore', () => {
        if (!source) {
            return;
        }

        // `Button.doClick_` starts with `if (!this._disabled)`, and a `<button disabled>` does not
        // dispatch a click at all, yet Stagehand still reports the press as performed. A step aimed
        // at a disabled Save or Delete would leave the run claiming success on an unchanged form.
        expect(source).toContain('checkDisabled');
        expect(source).toContain("action.method === 'click'");
        expect(source).toContain('the step points at a disabled control');

        // A button ZK disabled while waiting for the server is not a refusal: its own click gate
        // still lets the press through, so flagging it would fail a step that follows the one that
        // pressed it.
        expect(source).toContain('_adbs');
    });

    it('leaves a disabled option out of the list it reads', () => {
        if (!source) {
            return;
        }

        // `Comboitem.doClick_` starts with `if (!this._disabled)`, so pressing a disabled row does
        // nothing at all. Reading it in would let a step press it and report the choice as done
        // while the field kept its old value, and every later step would work from the wrong filter.
        expect(source).toContain('OPTION_DISABLED_CLASSES');
        expect(source).toContain('z-comboitem-disabled');
    });

    it('names a combobox by its title, not by the options it contains', () => {
        if (!source) {
            return;
        }

        // `labelOf` read `textContent`, which on a combobox is every option at once: the recorded
        // step read as an eighty-character run of warehouse names. `title` is the field's name.
        expect(source).toContain('isCombobox');
        expect(source).toContain('z-combobox');
        expect(source).toContain('combobox:');

        // `.z-comboitem-text` exists only in ZK's stylesheet: `Comboitem` renders through
        // `LabelImageWidget.domContent_`, which emits the label alone and no such class. A reader
        // that queried it silently fell back to the row's whole text on every row, which made the
        // two-pass match look like it worked. Rows are read as one text now, so a reappearance of
        // that selector means someone rebuilt the mistake.
        expect(source).not.toContain('.z-comboitem-text');
    });

    it('spells the option rows the same way in the recorder and in replay', () => {
        if (!source) {
            return;
        }

        // The recorder spells the selector out inline, because its body is serialized into the page
        // where the rules module does not exist. Replay reads the shared constant, so the two are
        // pinned together here: a change to one must not leave the other behind.
        const rules = fs.readFileSync(path.join(companion, 'stagehandRules.js'), 'utf8');
        const shared = rules.match(/const OPTION_ROW_SELECTOR = '([^']+)'/);
        expect(shared).not.toBeNull();
        expect(source).toContain(`const OPTION_SELECTOR = '${shared[1]}'`);
    });

    it('uses one row selector for the settle check and the extract', () => {
        if (!source) {
            return;
        }

        // They were spelled differently: the settle check counted only `.z-listitem` while the
        // extract also took `.z-row`. On a ZK Grid the wait therefore saw zero rows, decided there
        // was no table, and read whatever the page showed mid-push -- the exact case it exists for.
        expect(source).toContain('RECEIPT_ROW_SELECTOR');
        expect(source).toContain('RECEIPT_GRID_SELECTOR');
        expect(source).not.toContain("querySelectorAll('.z-listitem')");
        expect(source).not.toContain("'.z-listbox, .z-grid'");
    });

    it('reads a Listbox cell, not only a Grid cell', () => {
        if (!source) {
            return;
        }

        // The extract looked for `.z-cell, td`. A ZK Listbox renders `.z-listcell`, so every row
        // came back with no cells and receiptTable dropped the whole table -- an empty receipt on the
        // container most Info Windows use.
        expect(source).toContain('RECEIPT_CELL_SELECTOR');
        expect(source).toContain('.z-listcell');

        // A hidden tab stays in the document. The extract and the settle check both keep a row
        // only when it is laid out, and a listbox row is tagged so a Yes-No checkbox is not a filter.
        expect(source).toContain('getClientRects');
        expect(source).toContain('listbox:');
        expect(source).toContain('gridSettleDecision(');
        expect(source).toContain('RECEIPT_BUSY_SELECTOR');

        // The tab label is not inside the tabpanel. The receipt walks up to the tabbox for it.
        expect(source).toContain('.z-tabbox');
        expect(source).toContain('.z-tabs .z-tab-selected .z-tab-text');

        // A Grid cell is `td.z-cell`; taking both at once prints every cell twice.
        expect(source).not.toContain("'.z-cell, td'");
    });

    it('imports every settle constant it uses', () => {
        if (!source) {
            return;
        }

        // stagehand-host.mjs is not type-checked: `GRID_SETTLE_MS` was referenced after the rule
        // moved into stagehandRules.js and the import was never added. The module still parsed,
        // answered requests, and passed every source-level test; it only failed when a real replay
        // reached readReceipt. Checking the import list against the names actually used is the only
        // source-level rule that catches that class, so it covers every export, not just these two.
        const rulesSource = fs.readFileSync(path.join(companion, 'stagehandRules.js'), 'utf8');
        const exportedBlock = rulesSource.match(/module\.exports\s*=\s*\{([\s\S]*?)\n\};/);
        const exported = (exportedBlock ? exportedBlock[1] : '')
            .split(',')
            .map((name) => name.replace(/\/\/.*$/gm, '').trim())
            .filter(Boolean);

        if (exported.length === 0) {
            throw new Error('could not read the exports of stagehandRules.js; the guard is not running');
        }

        const importEnd = source.indexOf("} from './stagehandRules.js'");
        if (importEnd < 0) {
            throw new Error('stagehand-host.mjs no longer imports stagehandRules.js');
        }
        const importStart = source.lastIndexOf('import {', importEnd);
        if (importStart < 0) {
            throw new Error('could not find the stagehandRules import block');
        }
        const imported = new Set(source
            .slice(importStart + 'import {'.length, importEnd)
            .split(',')
            .map((name) => name.replace(/\/\/.*$/gm, '').trim())
            .filter(Boolean));

        // Comments name these constants too ("read from CARRIER_SELECTOR: this function is
        // serialized"), and a comment is not a use. Strip them before looking for references.
        const body = source
            .concat()
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '')
            .replace(source.slice(importStart, importEnd + "} from './stagehandRules.js'".length), '');

        const missing = exported.filter((name) => !imported.has(name)
            && new RegExp(`\\b${name}\\b`).test(body));

        expect(missing).toEqual([]);
    });

    it('counts the same rows the receipt keeps', () => {
        if (!source) {
            return;
        }

        // The settle signature has to track data rows only. If it counted filter rows, the panel a
        // user typed into would be the difference and a redraw of the table would go unnoticed; if
        // it dropped checkbox rows the way the old extract did, a window grid would look empty.
        // Both sides must agree with isDataRow in stagehandSettle.js, which the page cannot import.
        const settle = fs.readFileSync(path.join(companion, 'stagehandSettle.js'), 'utf8');
        const rule = settle.match(/const ROW_EDITOR_SELECTOR = '([^']+)'/);
        expect(rule).not.toBeNull();

        // The extract marks a row with the same selector it hands to the rule.
        expect(source).toContain('editor: ROW_EDITOR_SELECTOR');
        expect(source).toContain('hasEditor: Boolean(row.querySelector(sel.editor))');

        // And the settle sample filters with it before taking the signature.
        expect(source).toContain('!row.querySelector(args.editor)');

        // A checkbox is not an editor, or a window grid loses every row.
        expect(rule ? rule[1] : '').toContain(':not([type=checkbox])');
    });

    it('packages every local module the host loads', () => {
        if (!source) {
            return;
        }

        // extraResources is an explicit list. stagehandSettle.js was required by stagehandRules.js
        // and absent from that list, so the installed host exited 1 before the first step. Walking
        // the import graph is what catches the next split; a name check of one file would not.
        const builder = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'electron-builder.ts'), 'utf8');
        const seen = new Set();
        const queue = ['stagehand-host.mjs'];
        while (queue.length > 0) {
            const name = queue.pop();
            if (seen.has(name)) {
                continue;
            }
            seen.add(name);
            const text = fs.readFileSync(path.join(companion, name), 'utf8')
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/\/\/.*$/gm, '');
            const localImport = /(?:from\s+|require\(\s*)['"](\.\/[^'"]+)['"]/g;
            for (const match of text.matchAll(localImport)) {
                queue.push(match[1].replace(/^\.\//, ''));
            }
        }

        const missing = [...seen].filter((name) => !builder.includes(`resources/page-companion/${name}`));
        expect(missing).toEqual([]);
    });

    it('reuses a replay session only while its page is still listed', () => {
        if (!source) {
            return;
        }

        // Stagehand's Page has no isClosed(). Calling it on the cached session threw on the second
        // run and failed the template before the first click. A page that has been closed is absent
        // from context.pages(), and a throw from that check has to drop the cache, not fail the run.
        expect(source).not.toContain('.isClosed(');
        const start = source.indexOf('function replaySessionReusable');
        const end = source.indexOf('async function acquireReplaySession');
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const body = source.slice(start, end);
        expect(body).toContain('context.pages()');
        expect(body).toContain('catch');
        expect(source).toContain('replaySessionReusable(cached, port)');
        // A rejected cache is closed before the next attach. Starting init() while that socket is
        // still detaching puts two CDP clients on the browser.
        const acquireStart = source.indexOf('async function acquireReplaySession');
        const acquireEnd = source.indexOf('function choosePage');
        const acquire = source.slice(acquireStart, acquireEnd);
        const closeAt = acquire.indexOf('closeInBackground(cached.stagehand)');
        const waitAt = acquire.indexOf('await pendingClose');
        const openAt = acquire.indexOf('await openSession');
        expect(closeAt).toBeGreaterThan(-1);
        expect(waitAt).toBeGreaterThan(closeAt);
        expect(openAt).toBeGreaterThan(waitAt);
    });

    it('imports only the receipt helpers it calls', () => {
        if (!source) {
            return;
        }

        // A name imported and never called reads as "the host uses this", and the two that were left
        // over from the split (receiptRows, receiptTableOf) survived a rename and a review that way.
        // Comments name them too, so only the code outside the import block and comments counts.
        const importEnd = source.indexOf("} from './stagehandRules.js'");
        if (importEnd < 0) {
            throw new Error('stagehand-host.mjs no longer imports stagehandRules.js');
        }
        const importStart = source.lastIndexOf('import {', importEnd);
        const imported = source
            .slice(importStart + 'import {'.length, importEnd)
            .split(',')
            .map((name) => name.replace(/\/\/.*$/gm, '').trim())
            .filter(Boolean);
        // The import block is removed from the original text, before comments are stripped: doing
        // it the other way round applied an offset taken from `source` to a shorter string, which
        // silently cut an unrelated slice (and once swallowed the only use of a real import).
        //
        // The block-comment pattern skips a `/*` that is part of a `//*[` xpath literal. Without
        // that guard it started a comment inside `"xpath=//*[@data-myappx-target='1']"` and ran
        // until the next `*/`, which deleted the lines that follow it.
        const withoutImports = source.replace(
            source.slice(importStart, importEnd + "} from './stagehandRules.js'".length), '');
        const body = withoutImports
            .replace(/(?<!\/)\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
        const unused = imported.filter((name) => !new RegExp(`\\b${name}\\b`).test(body));
        expect(unused).toEqual([]);
    });
});

/** One request, one reply. Rejects with the host's stderr when it never answers. */
function ask(request, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const child = spawn(node, [script], {cwd: companion});
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`no reply; stderr: ${stderr.trim()}`));
        }, timeoutMs);
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
            const newline = stdout.indexOf('\n');
            if (newline >= 0) {
                clearTimeout(timer);
                child.kill();
                resolve(JSON.parse(stdout.slice(0, newline)));
            }
        });
        child.on('exit', (code) => {
            if (stdout.includes('\n')) {
                return;
            }
            clearTimeout(timer);
            reject(new Error(`host exited with ${code}; stderr: ${stderr.trim()}`));
        });
        child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: request.method, params: request.params})}\n`);
    });
}

whenRunnable('page companion host script', () => {
    jest.setTimeout(60000);

    it('imports its modules and answers a request', async () => {
        const reply = await ask({method: 'stagehand.close', params: {}});
        expect(reply).toEqual({jsonrpc: '2.0', id: 1, result: {ok: true}});
    });

    it('lets Stagehand adopt the capture client, and refuses it in model', () => {
        // Real Node, real Stagehand: a client in `model` makes the library ask the environment for
        // a provider key and throw, so this is the only place the wiring can be proven.
        const probe = [
            "import {inferenceOptions} from './serverLlmClient.js';",
            "import {Stagehand} from '@browserbasehq/stagehand';",
            "const client = {type: 'openai', modelName: 'server/deepseek', hasVision: false, clientOptions: {}};",
            "const base = {env: 'LOCAL', disableAPI: true, verbose: 0, disablePino: true, logger: () => undefined};",
            "const ok = new Stagehand({...base, ...inferenceOptions(client, 'openai/deepseek-flash')});",
            "let rejected = '';",
            'try { new Stagehand({...base, model: client}); } catch (error) { rejected = error.message; }',
            'process.stdout.write(JSON.stringify({',
            '  used: ok.llmClient === client, modelName: ok.modelName, disableAPI: ok.disableAPI, rejected,',
            '}));',
        ].join('\n');
        const result = spawnSync(node, ['--input-type=module', '-e', probe], {cwd: companion, encoding: 'utf8'});

        expect(result.stderr).toBe('');
        expect(JSON.parse(result.stdout)).toEqual({
            used: true,
            modelName: 'openai/deepseek-flash',
            disableAPI: true,
            rejected: expect.stringMatching(/not currently supported/i),
        });
    });

    it('refuses an observation with no capture configuration', async () => {
        const reply = await ask({method: 'stagehand.observe', params: {instruction: 'the name field'}});
        expect(reply.result).toEqual({ok: false, error: 'capture model is not configured'});
    });

    it('refuses an observation with no cdp port', async () => {
        const reply = await ask({
            method: 'stagehand.observe',
            params: {instruction: 'the name field', endpoint: 'https://host/ai/v1/capture/observe', token: '0123456789abcdef'},
        });
        expect(reply.result).toEqual({ok: false, error: 'cdp is not open'});
    });

    it('rejects a step pinned to a page position before touching the page', async () => {
        // The old template's `/html[1]/...` path resolved to a hidden tab and reported success for
        // a fill. The guard runs before Stagehand is even attached, so a refusal does not need a
        // browser: this asserts the sentence the plugin now carries to the receipt.
        const reply = await ask({
            method: 'stagehand.run',
            params: {
                actions: [{description: 'name', method: 'fill', selector: 'xpath=/html[1]/body[1]/input[1]', arguments: ['%name%']}],
                variables: {name: 'Patio'},
            },
        });
        expect(reply.result.error).toMatch(/pinned to a page position/);
        expect(reply.result.steps).toEqual([]);
    });

    it('answers a stop with no recording in flight without touching the browser', async () => {
        // The panel may be cancelling a recording that already ended. That is not an error, and it
        // must not reach the page: a stop written after the reply was posted would end the next
        // recording before the user did anything. `port` is the key the host reads; `cdpPort` used
        // to sit here, so this case silently tested the "no port" branch instead.
        const reply = await ask({method: 'stagehand.record.stop', params: {port: '1'}});
        expect(reply.result).toEqual({ok: true, stopped: false});
    });
});
