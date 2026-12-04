// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Joi from 'joi';

import {Logger} from 'common/log';
import {isValidURL} from 'common/utils/url';

import type {AppState} from 'types/appState';
import type {Args} from 'types/args';
import type {ComparableCertificate} from 'types/certificate';
import type {AnyConfig, ConfigV0, ConfigV1, ConfigV2, ConfigV3, ConfigV4, Server} from 'types/config';
import type {DownloadedItems} from 'types/downloads';
import type {SavedWindowState} from 'types/mainWindow';

const log = new Logger('Validator');
const defaultOptions = {
    stripUnknown: true,
};
const defaultWindowWidth = 1000;
const defaultWindowHeight = 700;
const minWindowWidth = 400;
const minWindowHeight = 240;

const originOnlyStringSchema = Joi.string().custom((value, helpers) => {
    try {
        const url = new URL(value);
        if (url.origin !== value) {
            return helpers.error('string.uri');
        }

        return value;
    } catch {
        return helpers.error('string.uri');
    }
});

const argsSchema = Joi.object<Args>({
    hidden: Joi.boolean(),
    disableDevMode: Joi.boolean(),
    dataDir: Joi.string(),
    version: Joi.boolean(),
    fullscreen: Joi.boolean(),
});

const boundsInfoSchema = Joi.object<SavedWindowState>({
    x: Joi.number().integer().default(0),
    y: Joi.number().integer().default(0),
    width: Joi.number().integer().min(minWindowWidth).required().default(defaultWindowWidth),
    height: Joi.number().integer().min(minWindowHeight).required().default(defaultWindowHeight),
    maximized: Joi.boolean().default(false),
    fullscreen: Joi.boolean().default(false),
});

const appStateSchema = Joi.object<AppState>({
    lastAppVersion: Joi.string(),
    skippedVersion: Joi.string(),
    updateCheckedDate: Joi.string(),
});

const downloadsSchema = Joi.object<DownloadedItems>().pattern(
    Joi.string(),
    {
        type: Joi.string().valid('file', 'update'),
        filename: Joi.string().allow(null),
        state: Joi.string().valid('interrupted', 'progressing', 'completed', 'cancelled', 'deleted', 'available'),
        progress: Joi.number().min(0).max(100),
        location: Joi.string().allow(''),
        mimeType: Joi.string().allow(null),
        addedAt: Joi.number().min(0),
        receivedBytes: Joi.number().min(0),
        totalBytes: Joi.number().min(0),
        bookmark: Joi.string(),
        thumbnailData: Joi.string(),
    });

const configDataSchemaV0 = Joi.object<ConfigV0>({
    url: Joi.string().required(),
});

const configDataSchemaV1 = Joi.object<ConfigV1>({
    version: Joi.number().min(1).default(1),
    teams: Joi.array().items(Joi.object({
        name: Joi.string().required(),
        url: Joi.string().required(),
    })).default([]),
    showTrayIcon: Joi.boolean().default(false),
    trayIconTheme: Joi.any().allow('').valid('light', 'dark').default('light'),
    minimizeToTray: Joi.boolean().default(false),
    notifications: Joi.object({
        flashWindow: Joi.any().valid(0, 2).default(0),
        bounceIcon: Joi.boolean().default(false),
        bounceIconType: Joi.any().allow('').valid('informational', 'critical').default('informational'),
    }),
    showUnreadBadge: Joi.boolean().default(true),
    useSpellChecker: Joi.boolean().default(true),
    enableHardwareAcceleration: Joi.boolean().default(true),
    autostart: Joi.boolean().default(true),
    spellCheckerLocale: Joi.string().regex(/^[a-z]{2}-[A-Z]{2}$/).default('en-US'),
});

const configDataSchemaV2 = Joi.object<ConfigV2>({
    version: Joi.number().min(2).default(2),
    teams: Joi.array().items(Joi.object({
        name: Joi.string().required(),
        url: Joi.string().required(),
        order: Joi.number().integer().min(0),
    })).default([]),
    showTrayIcon: Joi.boolean().default(false),
    trayIconTheme: Joi.any().allow('').valid('light', 'dark').default('light'),
    minimizeToTray: Joi.boolean().default(false),
    notifications: Joi.object({
        flashWindow: Joi.any().valid(0, 2).default(0),
        bounceIcon: Joi.boolean().default(false),
        bounceIconType: Joi.any().allow('').valid('informational', 'critical').default('informational'),
    }),
    showUnreadBadge: Joi.boolean().default(true),
    useSpellChecker: Joi.boolean().default(true),
    enableHardwareAcceleration: Joi.boolean().default(true),
    autostart: Joi.boolean().default(true),
    spellCheckerLocale: Joi.string().default('en-US'),
    spellCheckerURL: Joi.string().allow(null),
    darkMode: Joi.boolean().default(false),
    downloadLocation: Joi.string(),
});

const configDataSchemaV3 = Joi.object<ConfigV3>({
    version: Joi.number().min(3).default(3),
    teams: Joi.array().items(Joi.object({
        name: Joi.string().required(),
        url: Joi.string().required(),
        order: Joi.number().integer().min(0),
        lastActiveTab: Joi.number().integer().min(0).default(0),
        tabs: Joi.array().items(Joi.object({
            name: Joi.string().required(),
            order: Joi.number().integer().min(0),
            isOpen: Joi.boolean(),
        })).default([]),
    })).default([]),
    showTrayIcon: Joi.boolean().default(false),
    trayIconTheme: Joi.any().allow('').valid('light', 'dark', 'use_system').default('use_system'),
    minimizeToTray: Joi.boolean().default(false),
    notifications: Joi.object({
        flashWindow: Joi.any().valid(0, 2).default(0),
        bounceIcon: Joi.boolean().default(false),
        bounceIconType: Joi.any().allow('').valid('informational', 'critical').default('informational'),
    }),
    showUnreadBadge: Joi.boolean().default(true),
    useSpellChecker: Joi.boolean().default(true),
    enableHardwareAcceleration: Joi.boolean().default(true),
    startInFullscreen: Joi.boolean().default(false),
    autostart: Joi.boolean().default(true),
    hideOnStart: Joi.boolean().default(false),
    spellCheckerLocales: Joi.array().items(Joi.string()).default([]),
    spellCheckerURL: Joi.string().allow(null),
    darkMode: Joi.boolean().default(false),
    downloadLocation: Joi.string(),
    lastActiveTeam: Joi.number().integer().min(0).default(0),
    autoCheckForUpdates: Joi.boolean().default(true),
    alwaysMinimize: Joi.boolean(),
    alwaysClose: Joi.boolean(),
    logLevel: Joi.string().default('info'),
    appLanguage: Joi.string().allow(''),
    enableMetrics: Joi.boolean(),
});

const configDataSchemaV4 = Joi.object<ConfigV4>({
    version: Joi.number().min(4).default(4),
    servers: Joi.array().items(Joi.object({
        name: Joi.string().required(),
        url: Joi.string().required(),
        order: Joi.number().integer().min(0),
        isPredefined: Joi.boolean(),
    })).default([]),
    showTrayIcon: Joi.boolean().default(false),
    trayIconTheme: Joi.any().allow('').valid('light', 'dark', 'use_system').default('use_system'),
    minimizeToTray: Joi.boolean().default(false),
    notifications: Joi.object({
        flashWindow: Joi.any().valid(0, 2).default(0),
        bounceIcon: Joi.boolean().default(false),
        bounceIconType: Joi.any().allow('').valid('informational', 'critical').default('informational'),
    }),
    showUnreadBadge: Joi.boolean().default(true),
    useSpellChecker: Joi.boolean().default(true),
    enableHardwareAcceleration: Joi.boolean().default(true),
    startInFullscreen: Joi.boolean().default(false),
    autostart: Joi.boolean().default(true),
    hideOnStart: Joi.boolean().default(false),
    spellCheckerLocales: Joi.array().items(Joi.string()).default([]),
    spellCheckerURL: Joi.string().allow(null),
    darkMode: Joi.boolean().default(false),
    downloadLocation: Joi.string(),
    lastActiveServer: Joi.number().integer().min(0).default(0),
    autoCheckForUpdates: Joi.boolean().default(true),
    alwaysMinimize: Joi.boolean(),
    alwaysClose: Joi.boolean(),
    logLevel: Joi.string().default('info'),
    appLanguage: Joi.string().allow(''),
    enableMetrics: Joi.boolean().default(true),
    enableSentry: Joi.boolean().default(true),
    enableSessionAttributes: Joi.boolean().default(true),
    viewLimit: Joi.number().integer().min(1),
    themeSyncing: Joi.boolean().default(true),
    skippedVersions: Joi.array().items(Joi.string()).default([]),
    useNativeTitleBar: Joi.boolean().default(false),
    trustedEmbeddedMediaOrigins: Joi.array().items(Joi.object({
        serverOrigin: originOnlyStringSchema.required(),
        embeddedOrigin: originOnlyStringSchema.required(),
    })).default([]),
});

// eg. data['community.mattermost.com'] = { data: 'certificate data', issuerName: 'COMODO RSA Domain Validation Secure Server CA'};
const certificateStoreSchema = Joi.object().pattern(
    Joi.string().uri(),
    Joi.object<ComparableCertificate>({
        data: Joi.string(),
        issuerName: Joi.string(),
    }),
);

const allowedProtocolsSchema = Joi.array().items(Joi.string().regex(/^[a-z-]+:$/i));

// validate bounds_info.json
export function validateArgs(data: Args) {
    return validateAgainstSchema(data, argsSchema);
}

// validate bounds_info.json
export function validateBoundsInfo(data: SavedWindowState | null) {
    return validateAgainstSchema(data, boundsInfoSchema);
}

// validate app_state.json
export function validateAppState(data: AppState) {
    return validateAgainstSchema(data, appStateSchema);
}

// validate downloads.json
export function validateDownloads(data: DownloadedItems) {
    return validateAgainstSchema(data, downloadsSchema);
}

// validate v.0 config.json
export function validateV0ConfigData(data: ConfigV0) {
    return validateAgainstSchema(data, configDataSchemaV0);
}

function cleanURL(url: string): string {
    let updatedURL = url;
    if (updatedURL.includes('\\')) {
        updatedURL = updatedURL.replace(/\\/gi, '/');
    }
    return updatedURL;
}

function cleanServer<T extends {name: string; url: string}>(server: T) {
    return {
        ...server,
        url: cleanURL(server.url),
    };
}

function cleanServerWithViews(server: Server & {order: number;tabs: Array<{name: string; order: number; isOpen?: boolean}>}) {
    return {
        ...cleanServer(server),
        tabs: server.tabs.map((view) => {
            return {
                ...view,
                isOpen: view.name === 'channels' ? true : view.isOpen,
            };
        }),
    };
}

function cleanServers<T extends {name: string; url: string}>(servers: T[], func: (server: T) => T) {
    let newServers = servers;
    if (Array.isArray(newServers) && newServers.length) {
        // first replace possible backslashes with forward slashes
        newServers = newServers.map((server) => func(server));

        // next filter out urls that are still invalid so all is not lost
        newServers = newServers.filter(({url}) => isValidURL(url));
    }
    return newServers;
}

// validate v.1 config.json
export function validateV1ConfigData(data: ConfigV1) {
    data.teams = cleanServers(data.teams, cleanServer);
    return validateAgainstSchema(data, configDataSchemaV1);
}

export function validateV2ConfigData(data: ConfigV2) {
    data.teams = cleanServers(data.teams, cleanServer);
    if (data.spellCheckerURL && !isValidURL(data.spellCheckerURL)) {
        log.error('Invalid download location for spellchecker dictionary, removing from config');
        delete data.spellCheckerURL;
    }
    return validateAgainstSchema(data, configDataSchemaV2);
}

export function validateV3ConfigData(data: ConfigV3) {
    data.teams = cleanServers(data.teams, cleanServerWithViews);
    if (data.spellCheckerURL && !isValidURL(data.spellCheckerURL)) {
        log.error('Invalid download location for spellchecker dictionary, removing from config');
        delete data.spellCheckerURL;
    }
    return validateAgainstSchema(data, configDataSchemaV3);
}

export function validateV4ConfigData(data: ConfigV4) {
    data.servers = cleanServers(data.servers, cleanServer);
    if (data.spellCheckerURL && !isValidURL(data.spellCheckerURL)) {
        log.error('Invalid download location for spellchecker dictionary, removing from config');
        delete data.spellCheckerURL;
    }
    return validateAgainstSchema(data, configDataSchemaV4);
}

export function validateConfigData(data: AnyConfig): AnyConfig {
    let schema;
    switch (data.version) {
    case 4:
        schema = configDataSchemaV4;
        break;
    case 3:
        schema = configDataSchemaV3;
        break;
    case 2:
        schema = configDataSchemaV2;
        break;
    case 1:
        schema = configDataSchemaV1;
        break;
    default:
        schema = configDataSchemaV0;
    }

    const {error, value} = schema.validate(data);
    if (error) {
        throw error;
    }
    return value;
}

// validate certificate.json
export function validateCertificateStore(data: string | Record<string, ComparableCertificate>) {
    const jsonData = (typeof data === 'object' ? data : JSON.parse(data));
    return validateAgainstSchema(jsonData, certificateStoreSchema);
}

// validate allowedProtocols.json
export function validateAllowedProtocols(data: string[]) {
    return validateAgainstSchema(data, allowedProtocolsSchema);
}

function validateAgainstSchema<T>(data: T, schema: Joi.ObjectSchema<T> | Joi.ArraySchema): T | null {
    if (typeof data !== 'object') {
        log.error(`Input 'data' is not an object we can validate: ${typeof data}`);
        return null;
    }
    if (!schema) {
        log.error('No schema provided to validate');
        return null;
    }
    const {error, value} = schema.validate(data, defaultOptions);
    if (error) {
        log.error(`Validation failed due to: ${error}`);
        return null;
    }
    return value as T;
}

/**
 * The error code `ipcValidate` replies with when it refuses a call.
 * <p>
 * A refusal used to return {@code undefined}, which the page could not tell apart from "the
 * companion is not installed": the injected script reports a missing function and an empty reply
 * with the same {@code no-desktop} code. Naming the refusal lets the panel say what actually
 * happened, and keeps {@code no-desktop} meaning only what it says.
 */
export const IPC_REJECTED = 'desktop-rejected';

/** What a refused IPC call answers with. Same shape every page-companion reply uses. */
export type IpcRejection = {
    ok: false;
    error: typeof IPC_REJECTED;
    detail: string;
};

export function ipcValidate<E, A extends unknown[], R>(
    handler: (event: E, ...args: A) => R,
    schemas: Joi.Schema[],
): (event: E, ...args: A) => R | IpcRejection {
    return (event: E, ...args: A) => {
        for (let i = 0; i < schemas.length; i++) {
            const {error} = schemas[i].validate(args[i]);
            if (error) {
                log.error(`IPC validation failed at argument ${i}: ${error.message}`);

                // The handler is not called, but the caller has to be able to tell this apart
                // from a companion that is not there. An `ipcMain.on` caller ignores the value,
                // so answering is safe for both registration styles.
                return {ok: false, error: IPC_REJECTED, detail: error.message};
            }
        }
        return handler(event, ...args);
    };
}
export const themeSchema = Joi.object({
    sidebarBg: Joi.string().allow(''),
    sidebarText: Joi.string().allow(''),
    sidebarUnreadText: Joi.string().allow(''),
    sidebarTextHoverBg: Joi.string().allow(''),
    sidebarTextActiveBorder: Joi.string().allow(''),
    sidebarTextActiveColor: Joi.string().allow(''),
    sidebarHeaderBg: Joi.string().allow(''),
    sidebarTeamBarBg: Joi.string().allow(''),
    sidebarHeaderTextColor: Joi.string().allow(''),
    onlineIndicator: Joi.string().allow(''),
    awayIndicator: Joi.string().allow(''),
    dndIndicator: Joi.string().allow(''),
    mentionBg: Joi.string().allow(''),
    mentionColor: Joi.string().allow(''),
    centerChannelBg: Joi.string(),
    centerChannelColor: Joi.string().allow(''),
    newMessageSeparator: Joi.string().allow(''),
    linkColor: Joi.string().allow(''),
    buttonBg: Joi.string().allow(''),
    buttonColor: Joi.string().allow(''),
    errorTextColor: Joi.string().allow(''),
    mentionHighlightBg: Joi.string().allow(''),
    mentionHighlightLink: Joi.string().allow(''),
    codeTheme: Joi.string().allow(''),
    isUsingSystemTheme: Joi.boolean(),
}).unknown(true);

export const popoutViewPropsSchema = Joi.object({
    titleTemplate: Joi.string(),
    isRHS: Joi.boolean(),
}).unknown(true);

export const joinCallOptsSchema = Joi.object({
    callID: Joi.string().required(),
    title: Joi.string().allow('').required(),
    rootID: Joi.string().allow('').required(),
    channelURL: Joi.string().required(),
    startingCall: Joi.boolean(),
});

const pageRefActSchema = Joi.object({
    op: Joi.string().valid('fill_form', 'click', 'type', 'press', 'select_option').required(),
    ref: Joi.string().pattern(/^e\d+$/).required(),
    value: Joi.when('op', {
        is: Joi.valid('fill_form', 'type', 'select_option', 'press'),
        then: Joi.string().max(4000).required(),
        otherwise: Joi.string().max(4000).allow('').optional(),
    }),
    label: Joi.any().forbidden(),
});

const pageLabelActSchema = Joi.object({
    op: Joi.string().valid('click', 'select_option', 'press').required(),
    label: Joi.when('op', {
        is: 'press',
        then: Joi.string().trim().max(80).allow('').optional(),
        otherwise: Joi.string().trim().min(1).max(80).required(),
    }),
    value: Joi.when('op', {
        is: Joi.valid('select_option', 'press'),
        then: Joi.string().max(4000).required(),
        otherwise: Joi.string().max(4000).allow('').optional(),
    }),
    ref: Joi.any().forbidden(),
});

const pageSetTextSchema = Joi.object({
    op: Joi.string().valid('set_text').required(),
    value: Joi.string().max(4000).required(),
    instanceName: Joi.string().trim().min(1).max(120),
    label: Joi.string().trim().min(1).max(80),
    ref: Joi.any().forbidden(),
}).or('instanceName', 'label');

export const pageActSchema = Joi.alternatives().try(pageSetTextSchema, pageLabelActSchema, pageRefActSchema);

/**
 * One frozen step, as the recorder writes it and replay reads it.
 * <p>
 * {@code column}, {@code button} and {@code title} are the marks the recorder carries alongside the
 * selector (`stagehand-host.mjs#keepRecorded` writes them as `marks`). They are not executed: the
 * repair path re-observes by them when the frozen selector misses, so an icon button — which has no
 * name and no text, only a `title` — can be found again. They were missing here, and Joi rejects
 * unknown keys, so every recorded template that touched an icon button was dropped at the IPC
 * boundary and the page reported it as a missing desktop companion.
 */
const frozenActionSchema = Joi.object({
    description: Joi.string().allow('').max(500).required(),
    method: Joi.string().valid(
        'click', 'fill', 'type', 'select', 'selectOptionFromDropdown', 'hover', 'doubleClick', 'scrollTo',
    ).required(),
    selector: Joi.string().min(1).max(2000).required(),
    arguments: Joi.array().items(Joi.string().max(4000)).max(8).required(),
    seq: Joi.number().integer().min(1).max(10000),
    column: Joi.string().trim().max(120).optional(),
    button: Joi.string().trim().max(120).optional(),
    title: Joi.string().trim().max(120).optional(),
});

export const pageReplaySchema = Joi.object({
    actions: Joi.array().items(frozenActionSchema).min(1).max(20).required(),
    variables: Joi.object().pattern(/^[A-Za-z][A-Za-z0-9_]{0,40}$/, Joi.string().max(4000)).default({}),
});

export const pageObserveSchema = Joi.object({
    instruction: Joi.string().trim().min(1).max(500).required(),
    // Absolute URL of the plugin endpoint that runs the one capture inference.
    endpoint: Joi.string().uri({scheme: ['http', 'https']}).required(),
    // Short-lived session token; the server resolves the model credential from it.
    token: Joi.string().min(16).max(4096).required(),
});

/**
 * A step recording. {@code slot} is optional: without it the first text change is named after its
 * column. {@code endpoint} and {@code token} are optional too: with them the host makes one
 * observation after the stop to name controls that had no stable mark.
 */
export const pageCaptureStepsSchema = Joi.object({
    durationMs: Joi.number().integer().min(1000).max(600000).optional(),
    slot: Joi.string().pattern(/^[A-Za-z][A-Za-z0-9_]{0,40}$/).optional().allow(''),
    endpoint: Joi.string().uri({scheme: ['http', 'https']}).optional().allow(''),
    token: Joi.string().min(16).max(4096).optional().allow(''),
});

export const pageRecordSchema = Joi.alternatives().try(
    Joi.object({
        op: Joi.string().valid('start', 'stop', 'status', 'clear').required(),
        id: Joi.any().forbidden(),
    }),
    Joi.object({
        op: Joi.string().valid('read', 'save').required(),
        id: Joi.string().uuid().required(),
    }),
);

export const pageAssistSchema = Joi.alternatives().try(
    Joi.object({
        op: Joi.string().valid('highlight', 'scroll').required(),
        instanceName: Joi.string().trim().min(1).max(120),
        label: Joi.string().trim().min(1).max(80),
        ref: Joi.any().forbidden(),
    }).or('instanceName', 'label'),
    Joi.object({
        op: Joi.string().valid('show_tab').required(),
        tabName: Joi.string().trim().min(1).max(80).required(),
        ref: Joi.any().forbidden(),
    }),
    Joi.object({
        op: Joi.string().valid('clear').required(),
    }),
);

export const desktopSourcesOptsSchema = Joi.object({
    types: Joi.array().items(Joi.string().valid('screen', 'window')).required(),
    thumbnailSize: Joi.object({
        height: Joi.number().integer().min(0).max(4096).required(),
        width: Joi.number().integer().min(0).max(4096).required(),
    }),
    fetchWindowIcons: Joi.boolean(),
});

export const sessionAttributeFieldSchema = Joi.object({
    name: Joi.string().required(),
    type: Joi.string().required(),
    attrs: Joi.object({
        enabled: Joi.boolean().required(),
        ttl_seconds: Joi.number().required(),
        grace_period_seconds: Joi.number().required(),
        platforms: Joi.array().items(Joi.string()).required(),
    }).unknown(true).required(),
}).unknown(true);
