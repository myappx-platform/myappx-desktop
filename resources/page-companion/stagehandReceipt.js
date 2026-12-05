// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

'use strict';

/**
 * What a replay reads back off the page: which grid is the result, and the cells in columns.
 *
 * Split out of `stagehandRules.js`, which had grown past the line limit. The concern here is one
 * thing — turning the visible grids of a marked window into a titled table — and the panel uses it
 * two ways: the printed lines it always showed, and the header plus aligned cells that let it
 * summarise by column name.
 */

const {ROW_EDITOR_SELECTOR, isDataRow} = require('./stagehandSettle.js');

/**
 * The elements that hold one cell's text, most specific first.
 *
 * A Listbox row is made of `.z-listcell` children; a Grid row is a `tr.z-row` whose cells are
 * `td.z-cell`. Matching both `.z-cell` and `td` would take each Grid cell twice and print its text
 * twice, so the plain `td` is only used when no ZK cell class is present (a plain table).
 *
 * Both strings travel into the page: the extract picks the first that matches anything.
 */
const RECEIPT_CELL_SELECTOR = '.z-listcell, .z-cell';
const RECEIPT_PLAIN_CELL_SELECTOR = 'td';

/**
 * A ZK grid's header cells. A Grid renders `.z-columns .z-column`, a Listbox `.z-listhead
 * .z-listheader`. Both are read because the receipt cannot know which container the surface uses,
 * and a header is what lets the panel name a column instead of counting positions. The filter panel
 * above the table has neither, so this is also how the real table is told apart from it.
 */
const RECEIPT_COLUMN_SELECTOR = '.z-column, .z-listheader';

/** Receipt root for this round only. An empty token matches nothing. */
function receiptSelector(token) {
    const safe = String(token || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safe) {
        return '';
    }
    return `[data-myappx-active="${safe}"]`;
}

/**
 * The receipt rows to show under "the page ran to the end".
 *
 * The first version searched the whole marked window for `.z-grid .z-row` and kept whatever text
 * was shorter than 180 characters. On a form that has a filter area, that matched the filter rows
 * and the popup calendar of a date field, and dropped the data rows for being too long — so a
 * successful replay reported "Location Material End Date December 2026 Monday Tuesday …" instead
 * of the grid.
 *
 * The rules, in the order they are applied:
 *
 * - Only inside a listbox or grid. The page hands over visible containers only, so a tab ZK left
 *   in the document with `display: none` is already gone.
 * - A grid row that contains an editor is a filter row, not data. A listbox row is kept even
 *   when it contains one: iDempiere renders every Yes-No cell as a checkbox, including read-only
 *   ones, and dropping those rows emptied the receipt of any list that has an Active column.
 * - A calendar popup is not a grid at all; it never arrives here.
 * - Each cell is trimmed on its own, and a row is kept even when it is long. Dropping long rows
 *   was what removed the real data in the first place.
 *
 * @param {Array<{listbox?: boolean, rows?: Array<{cells?: string[], hasEditor?: boolean}>}>} grids
 *        grids found in the window
 * @param {number} [limit] most rows to keep, default 20
 * @returns {string[]} one line per data row, cells separated by a bar
 */
function receiptRows(grids, limit = 20) {
    return receiptTable(grids, limit).lines;
}

/**
 * Which grid holds the result the operator asked for.
 * <p>
 * A window can hold several. The filter panel above the table is a `.z-grid` too, and on the
 * material-transactions form it is one 48-cell pseudo-row of labels and a calendar; the result
 * table next to it is a real grid with a `.z-columns` header. Counting rows alone would sometimes
 * pick the panel, so a header is what marks a table, and the row count only breaks ties between
 * two tables.
 *
 * @param {Array<{columns?: string[], rows?: unknown[]}>} grids visible grids
 * @returns {object|null} the grid to read, or null when none has a header
 */
function receiptTableOf(grids) {
    const list = Array.isArray(grids) ? grids : [];
    let best = null;
    for (const grid of list) {
        if (!grid) {
            continue;
        }
        const columns = Array.isArray(grid.columns) ? grid.columns : [];
        if (columns.length === 0) {
            continue;
        }
        const rows = Array.isArray(grid.rows) ? grid.rows.length : 0;
        if (best === null || rows > best.rows) {
            best = {grid, rows};
        }
    }
    return best === null ? null : best.grid;
}

/**
 * The result table as aligned columns plus the lines the old receipt printed.
 * <p>
 * Cells are no longer filtered before joining: an empty cell is a real column on this grid (the
 * material-transactions table has fourteen columns and four of them are empty on most rows), so
 * dropping it moved the type and quantity under the wrong heading. Filtering is kept for the
 * printed line, where a run of separators reads as noise.
 *
 * `rows` keeps every cell in place and is what the panel summarises by column name. It is padded
 * to the header width so a short row cannot shift the columns after it; a row with no cells at all
 * is skipped, because an empty row is not a result.
 *
 * `totalRows` counts every data row the page held, not only the ones kept here: the grid can show
 * more rows than the card carries, and a summary that called the kept rows "the result" would name
 * a number the grid itself contradicts.
 *
 * @param {Array} grids visible grids
 * @param {number} [limit] most data rows to keep, default 20
 * @returns {{columns: string[], rows: string[][], lines: string[], totalRows: number}}
 */
function receiptTable(grids, limit = 20) {
    const empty = {columns: [], rows: [], lines: [], totalRows: 0};
    const list = Array.isArray(grids) ? grids : [];
    const keep = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
    const chosen = receiptTableOf(list);
    // A header marks the table. Without one there is nothing to align to, so every grid is read
    // the way the receipt always read them: the filter rows drop out by their editors, and the
    // caller gets lines only. This is what keeps a companion older than the header read working.
    const sources = chosen === null ? list : [chosen];
    const columns = chosen === null
        ? []
        : (Array.isArray(chosen.columns) ? chosen.columns : []).map((cell) => readable(cell));
    const rows = [];
    const lines = [];
    let total = 0;
    for (const grid of sources) {
        const listbox = Boolean(grid && grid.listbox);
        for (const row of Array.isArray(grid && grid.rows) ? grid.rows : []) {
            if (!isDataRow(row, listbox)) {
                continue;
            }
            const cells = (Array.isArray(row.cells) ? row.cells : []).map((cell) => readable(cell));
            const printed = cells.filter((cell) => cell.length > 0);
            if (printed.length === 0) {
                continue;
            }
            total++;
            if (rows.length >= keep) {
                // Counted, not kept. The panel says how many movements the page holds; a count of
                // the rows that fit on the card would name a different number than the grid shows.
                continue;
            }
            rows.push(cells.concat(new Array(Math.max(0, columns.length - cells.length)).fill('')));
            lines.push(printed.join(' | '));
        }
    }
    return rows.length === 0 ? empty : {columns, rows, lines, totalRows: total};
}

/** One cell's text, whitespace collapsed. */
function readable(cell) {
    return String(cell == null ? '' : cell).replace(/\s+/g, ' ').trim();
}

/**
 * The caption to show above the rows, falling back to the selected tab's label.
 *
 * A tab panel has no window caption, and the operator reads the tab name, so the receipt uses the
 * same rule {@code activeWindow} uses when it marks the surface.
 *
 * @param {{caption?: string, tab?: string}} facts what the page reported for the marked root
 * @returns {string} the caption, the tab label, or ''
 */
function receiptTitle(facts) {
    const caption = String((facts && facts.caption) || '').replace(/\s+/g, ' ').trim();
    if (caption) {
        return caption;
    }
    return String((facts && facts.tab) || '').replace(/\s+/g, ' ').trim();
}

// ESLint wants ESM, but the ESM host imports this by name, which Node supports for a `.js` file
// whose exports are a statically readable object literal.
// eslint-disable-next-line import/no-commonjs
module.exports = {
    RECEIPT_CELL_SELECTOR,
    RECEIPT_COLUMN_SELECTOR,
    RECEIPT_PLAIN_CELL_SELECTOR,
    ROW_EDITOR_SELECTOR,
    receiptRows,
    receiptSelector,
    receiptTable,
    receiptTableOf,
    receiptTitle,
};
