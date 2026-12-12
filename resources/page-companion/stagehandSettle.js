// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

'use strict';

/**
 * When a redrawn ZK grid has stopped moving, and what counts as its data rows.
 *
 * Split out of stagehandRules.js, which had grown past the line limit. The rules here decide one
 * thing: has the table finished redrawing after the last click. The extract and the settle check
 * must agree on what a data row is, so that rule lives here too and both call it.
 */

/**
 * The elements that count as one row of data, for both the settle check and the extract.
 *
 * ZK renders a `Listbox` row as `.z-listitem` and a `Grid` row as `.z-row`. The two used to be
 * spelled differently in the two places that need them: the settle check counted only
 * `.z-listitem`, so on a Grid it saw zero rows, decided there was no table, and skipped the wait
 * entirely — the extract then read whatever the page happened to show mid-push.
 */
const RECEIPT_ROW_SELECTOR = '.z-listitem, .z-row';

/** The containers a data row can live in. */
const RECEIPT_GRID_SELECTOR = '.z-listbox, .z-grid';

/**
 * What makes a row an editor rather than data.
 *
 * A filter panel is a grid of text boxes and combo boxes. A data row can still carry a checkbox:
 * iDempiere renders every Yes-No cell as one, including read-only cells, and
 * `GridTabRowRenderer` puts a selection checkbox in every row of a window grid. Counting those as
 * editors dropped the whole table and made the receipt empty on exactly the windows that matter.
 *
 * Only a text input, a select or a textarea makes a row a filter.
 */
const ROW_EDITOR_SELECTOR = 'input:not([type=checkbox]), select, textarea';

/**
 * What ZK paints while a request is in flight.
 *
 * `Clients.showBusy` draws `.z-loading` over `.z-modal-mask`; a component-level busy mask is
 * `zk.eff.Mask`, which draws `.z-apply-mask` over `.z-apply-loading`. The earlier spelling was
 * `.z-modalmask`, which matches neither, so the mask never extended a wait.
 */
const RECEIPT_BUSY_SELECTOR = '.z-loading, .z-modal-mask, .z-apply-mask, .z-apply-loading';

/**
 * How long the receipt waits for the grid to stop changing after the last act.
 *
 * A ZK button returns before the server pushes the redrawn table, so the rows are still the old
 * ones — or a half-swapped mix — when the extract runs. This is a ceiling, not a delay: a surface
 * with no grid returns at once, and a table that never stops changing is reported as unsettled.
 */
const GRID_SETTLE_MS = 4000;

/** How often the settle check looks at the visible grid. */
const GRID_SETTLE_POLL_MS = 250;

/**
 * How long the grid has to hold still before an unchanged table counts as settled, when the page
 * cannot say whether a request is in flight.
 *
 * A busy mask is not reliable on its own: `zk.procDelay` defaults to 900ms, so the mask for a
 * click appears long after the request started, and a check that trusts "no mask" a quarter of a
 * second after the click reads the old table as the result. Waiting longer than that delay, with
 * the signature unchanged, is what makes "the rows are the same" mean "the server answered with
 * the same rows" rather than "the server has not answered yet".
 *
 * This floor is only used when {@link #GRID_SETTLE_IDLE_MS} cannot apply, i.e. on a page that is
 * not ZK or a client old enough not to expose `zAu.processing()`.
 */
const GRID_SETTLE_QUIET_MS = 1200;

/**
 * How long the grid has to hold still when the page itself says no request is in flight.
 *
 * `zAu.processing()` is true from the moment a client event is queued until its response has been
 * applied, so "not processing" is the server's own answer that the rows on screen are final. That
 * removes the guess the 1200ms floor existed to cover: a refresh that returns the same rows used
 * to sit there for 1.2s, on the one-click card, with nothing left to wait for.
 *
 * One poll interval, not zero: the look that reads the rows and the look that reads the idle flag
 * are the same frame, so this is the confirmation that the frame did not change under it.
 */
const GRID_SETTLE_IDLE_MS = 250;

/**
 * Whether a row is data the receipt should show, as opposed to a filter row.
 *
 * The page hands over `listbox` (true for `.z-listbox`, false for `.z-grid`) and `hasEditor`.
 * A grid's rows can be filter rows; a listbox's rows are data even when they carry a checkbox.
 *
 * @param {{hasEditor?: boolean}} row  one row as the page reported it
 * @param {boolean} listbox           whether the row's container is a ZK Listbox
 * @returns {boolean}
 */
function isDataRow(row, listbox) {
    if (!row) {
        return false;
    }
    return listbox ? true : !row.hasEditor;
}

/**
 * Whether the samples taken since the last click show a grid that has finished redrawing.
 *
 * Each sample carries the time it was taken, the signature of the data rows, the number of
 * visible grids, whether a busy mask was up, and what the ZK client said about its request queue
 * (`zkBusy`: true while a request is in flight, false once its response has been applied,
 * undefined on a page that does not expose `zAu.processing()`).
 *
 * The decision is by elapsed time, not by counting looks: two quick looks at an unchanged table
 * are still the old table.
 *
 * Settled when:
 *
 * - the frame has no visible listbox or grid
 * - the signature changed from the first frame and then held still for one more look, with nothing
 *   in flight
 * - the signature changed from the first frame and then held still for {@link #GRID_SETTLE_IDLE_MS}
 *   with no mask on this grid, even while `zAu.processing()` is still true. That flag is the whole
 *   desktop: a heartbeat or a detail panel must not throw away a redraw this grid has already shown
 * - the signature never changed but the table has held still for {@link #GRID_SETTLE_IDLE_MS} while
 *   the page said no request was in flight, or for {@link #GRID_SETTLE_QUIET_MS} when it could not
 *
 * A mask on this grid keeps the wait going. So does a queued request while the rows are still the
 * first frame's: those are the pre-refresh rows, and reading them would report the old result.
 *
 * @param {Array<{at?: number, grids?: number, signature?: string, mask?: boolean,
 *                zkBusy?: boolean}>} samples looks so far, oldest first
 * @returns {'settled'|'pending'}
 */
function gridSettleDecision(samples) {
    const list = Array.isArray(samples) ? samples : [];
    if (list.length === 0 || !list[0]) {
        return 'pending';
    }
    const first = list[0];
    if ((Number(first.grids) || 0) <= 0) {
        return 'settled';
    }
    const origin = String(first.signature || '');
    let previous = origin;

    // When the current signature was first seen, so an unchanged table can be timed.
    let quietSince = Number(first.at) || 0;

    // Whether the server has answered since the last time the rows were known to be the old ones.
    // A change proves it, and so does the page going idle: both mean the rows on screen are the
    // answer rather than a frame the request has not replaced yet.
    let redrawn = false;
    let wasBusy = isBusy(first);
    for (let i = 1; i < list.length; i += 1) {
        const now = list[i];
        if (!now) {
            return 'pending';
        }
        const at = Number(now.at) || quietSince;
        const signature = String(now.signature || '');
        const changed = signature !== origin;
        // A mask is this grid painting. Desktop-wide `zAu.processing()` is not, once the rows
        // have already left the first frame: the panel heartbeat and a detail query share that
        // flag with the refresh, and treating every one of them as a restart held a finished
        // table until the ceiling. While the rows are still the first frame's, the flag stays
        // a block, so the pre-refresh table is not read as the result.
        if (now.mask || (now.zkBusy === true && !changed)) {
            previous = signature;
            redrawn = false;
            quietSince = at;
            wasBusy = true;
            continue;
        }
        if (wasBusy) {
            // The request finished. The rows under it are the answer, even when they are the same
            // rows a filter that matched nothing happened to leave on screen. When the page itself
            // says nothing is in flight, that answer is final and the wait ends here rather than
            // spending another poll to confirm it.
            wasBusy = false;
            if (now.zkBusy === false) {
                return 'settled';
            }
            redrawn = true;
            quietSince = at;
            previous = signature;
            continue;
        }
        if (signature !== previous) {
            // A real redraw. The next look has to confirm it has stopped before this is a result.
            previous = signature;
            redrawn = true;
            quietSince = at;
            continue;
        }
        if (redrawn && now.zkBusy === true) {
            // The new rows have held still through a desktop AU that is not this grid. One poll
            // is not enough while that flag is up; the idle window is.
            if (at - quietSince >= GRID_SETTLE_IDLE_MS) {
                return 'settled';
            }
            continue;
        }
        if (redrawn) {
            return 'settled';
        }
        if (at - quietSince >= quietFloor(now)) {
            return 'settled';
        }
    }
    return 'pending';
}

/** Whether this frame still has work in flight: a mask, or a request the client has not applied. */
function isBusy(sample) {
    if (!sample) {
        return false;
    }
    return Boolean(sample.mask) || sample.zkBusy === true;
}

/**
 * How long an unchanged table must hold still, for this frame.
 *
 * The page's own idle flag is the only thing that can shorten this: `zAu.processing() === false`
 * means the server has answered and the DOM is final, so there is nothing left to cover. Without
 * that flag the longer floor stands, because `zk.procDelay` hides the mask for the first 900ms.
 */
function quietFloor(sample) {
    return sample && sample.zkBusy === false ? GRID_SETTLE_IDLE_MS : GRID_SETTLE_QUIET_MS;
}

// ESLint wants ESM, but the ESM host imports this by name, which Node supports for a `.js` file
// whose exports are a statically readable object literal.
// eslint-disable-next-line import/no-commonjs
module.exports = {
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
};
