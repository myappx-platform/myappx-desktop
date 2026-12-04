// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

'use strict';

import Joi from 'joi';

import * as Validator from './Validator';

describe('common/Validator', () => {
    describe('validateV0ConfigData', () => {
        const config = {url: 'http://server-1.com'};

        it('should return null when not provided object', () => {
            expect(Validator.validateV0ConfigData('notanobject')).toBe(null);
        });

        it('should return complete object when it is valid', () => {
            expect(Validator.validateV0ConfigData(config)).toStrictEqual(config);
        });

        it('should remove fields that arent part of the schema', () => {
            const modifiedConfig = {...config, anotherField: 'value'};
            expect(Validator.validateV0ConfigData(modifiedConfig)).toStrictEqual(config);
        });
    });

    describe('validateV1ConfigData', () => {
        const config = {
            autostart: true,
            enableHardwareAcceleration: true,
            minimizeToTray: false,
            showTrayIcon: false,
            showUnreadBadge: true,
            spellCheckerLocale: 'en-US',
            teams: [
                {
                    name: 'server-1',
                    url: 'http://server-1.com',
                },
            ],
            trayIconTheme: 'light',
            useSpellChecker: true,
            version: 1,
        };

        it('should remove invalid urls', () => {
            const modifiedConfig = {
                ...config,
                teams: [
                    ...config.teams,
                    {
                        name: 'server-2',
                        url: 'a-bad>url',
                    },
                ],
            };
            expect(Validator.validateV1ConfigData(modifiedConfig)).toStrictEqual(config);
        });

        it('should clean URLs with backslashes', () => {
            const modifiedConfig = {
                ...config,
                teams: [
                    ...config.teams,
                    {
                        name: 'server-2',
                        url: 'http:\\\\server-2.com\\subpath',
                    },
                ],
            };
            expect(Validator.validateV1ConfigData(modifiedConfig)).toStrictEqual({
                ...config,
                teams: [
                    ...config.teams,
                    {
                        name: 'server-2',
                        url: 'http://server-2.com/subpath',
                    },
                ],
            });
        });

        it('should invalidate bad spell checker locales', () => {
            const modifiedConfig = {
                ...config,
                spellCheckerLocale: 'not-a-locale',
            };
            expect(Validator.validateV1ConfigData(modifiedConfig)).toStrictEqual(null);
        });
    });

    describe('validateV2ConfigData', () => {
        const config = {
            autostart: true,
            darkMode: false,
            enableHardwareAcceleration: true,
            minimizeToTray: false,
            showTrayIcon: false,
            showUnreadBadge: true,
            spellCheckerLocale: 'en-US',
            spellCheckerURL: 'http://spellcheckerservice.com',
            teams: [
                {
                    name: 'server-1',
                    url: 'http://server-1.com',
                    order: 1,
                },
            ],
            trayIconTheme: 'light',
            useSpellChecker: true,
            version: 2,
        };

        it('should remove invalid spellchecker URLs', () => {
            const modifiedConfig = {
                ...config,
                spellCheckerURL: 'a-bad>url',
            };
            expect(Validator.validateV2ConfigData(modifiedConfig)).not.toHaveProperty('spellCheckerURL');
        });
    });

    describe('validateV3ConfigData', () => {
        const config = {
            autoCheckForUpdates: true,
            autostart: true,
            hideOnStart: false,
            darkMode: false,
            enableHardwareAcceleration: true,
            startInFullscreen: false,
            lastActiveTeam: 0,
            logLevel: 'info',
            minimizeToTray: false,
            showTrayIcon: false,
            showUnreadBadge: true,
            spellCheckerLocales: ['en-US'],
            spellCheckerURL: 'http://spellcheckerservice.com',
            teams: [
                {
                    lastActiveTab: 0,
                    name: 'server-1',
                    url: 'http://server-1.com',
                    order: 1,
                    tabs: [
                        {
                            name: 'tab-1',
                            isOpen: true,
                        },
                    ],
                },
            ],
            trayIconTheme: 'use_system',
            useSpellChecker: true,
            version: 3,
        };

        it('should ensure messaging view is open', () => {
            const modifiedConfig = {
                ...config,
                teams: [
                    {
                        ...config.teams[0],
                        tabs: [
                            ...config.teams[0].tabs,
                            {
                                name: 'channels',
                                isOpen: false,
                            },
                        ],
                    },
                ],
            };
            expect(Validator.validateV3ConfigData(modifiedConfig)).toStrictEqual({
                ...config,
                teams: [
                    {
                        ...config.teams[0],
                        tabs: [
                            ...config.teams[0].tabs,
                            {
                                name: 'channels',
                                isOpen: true,
                            },
                        ],
                    },
                ],
            });
        });
    });

    describe('validateV4ConfigData', () => {
        const config = {
            autoCheckForUpdates: true,
            autostart: true,
            hideOnStart: false,
            darkMode: false,
            enableHardwareAcceleration: true,
            startInFullscreen: false,
            lastActiveServer: 0,
            logLevel: 'info',
            minimizeToTray: false,
            showTrayIcon: false,
            showUnreadBadge: true,
            skippedVersions: [],
            spellCheckerLocales: ['en-US'],
            spellCheckerURL: 'http://spellcheckerservice.com',
            servers: [
                {
                    name: 'server-1',
                    url: 'http://server-1.com',
                    order: 1,
                },
            ],
            trayIconTheme: 'use_system',
            useSpellChecker: true,
            version: 4,
            viewLimit: 15,
            themeSyncing: true,
            enableMetrics: true,
            enableSentry: true,
            enableSessionAttributes: true,
            useNativeTitleBar: false,
            trustedEmbeddedMediaOrigins: [
                {
                    serverOrigin: 'https://chat.example.com',
                    embeddedOrigin: 'https://meet.example.com',
                },
            ],
        };

        it('should validate v4 config data', () => {
            expect(Validator.validateV4ConfigData(config)).toStrictEqual(config);
        });

        it('should remove invalid spellchecker URLs', () => {
            const modifiedConfig = {
                ...config,
                spellCheckerURL: 'a-bad>url',
            };
            expect(Validator.validateV4ConfigData(modifiedConfig)).not.toHaveProperty('spellCheckerURL');
        });

        it('should reject trusted embedded media values that are not origins', () => {
            const modifiedConfig = {
                ...config,
                trustedEmbeddedMediaOrigins: [
                    {
                        serverOrigin: 'https://chat.example.com/path',
                        embeddedOrigin: 'https://meet.example.com',
                    },
                ],
            };
            expect(Validator.validateV4ConfigData(modifiedConfig)).toBeNull();
        });
    });

    describe('validateAllowedProtocols', () => {
        const allowedProtocols = [
            'spotify:',
            'steam:',
            'mattermost:',
        ];

        it('should accept valid protocols', () => {
            expect(Validator.validateAllowedProtocols(allowedProtocols)).toStrictEqual(allowedProtocols);
        });

        it('should reject invalid protocols', () => {
            expect(Validator.validateAllowedProtocols([...allowedProtocols, 'not-a-protocol'])).toStrictEqual(null);
        });
    });

    describe('ipcValidate', () => {
        const event = {sender: {id: 1}};

        it('calls the underlying handler when every arg matches its schema', () => {
            const handler = jest.fn().mockReturnValue('result');
            const wrapped = Validator.ipcValidate(
                handler,
                [Joi.string().required(), Joi.number().required()],
            );

            expect(wrapped(event, 'hello', 42)).toBe('result');
            expect(handler).toHaveBeenCalledWith(event, 'hello', 42);
        });

        it('drops the call and does not invoke the handler when an arg has the wrong type', () => {
            const handler = jest.fn();
            const wrapped = Validator.ipcValidate(
                handler,
                [Joi.string().required(), Joi.number().required()],
            );

            wrapped(event, 'hello', 1n);
            expect(handler).not.toHaveBeenCalled();
        });

        it('drops the call when a required arg is missing', () => {
            const handler = jest.fn();
            const wrapped = Validator.ipcValidate(
                handler,
                [Joi.string().required(), Joi.number().required()],
            );

            wrapped(event, 'hello');
            expect(handler).not.toHaveBeenCalled();
        });

        it('drops the call when a required object arg is null', () => {
            const handler = jest.fn();
            const wrapped = Validator.ipcValidate(handler, [Joi.object().required()]);

            wrapped(event, null);
            expect(handler).not.toHaveBeenCalled();
        });

        it('allows optional trailing args to be omitted', () => {
            const handler = jest.fn().mockReturnValue('ok');
            const wrapped = Validator.ipcValidate(
                handler,
                [Joi.string().required(), Joi.string(), Joi.string()],
            );

            expect(wrapped(event, 'hello')).toBe('ok');
            expect(handler).toHaveBeenCalledWith(event, 'hello');
        });

        it('passes positional args beyond the schema length through to the handler', () => {
            const handler = jest.fn().mockReturnValue('ok');
            const wrapped = Validator.ipcValidate(handler, [Joi.string().required()]);

            expect(wrapped(event, 'channel', 1n, null, {})).toBe('ok');
            expect(handler).toHaveBeenCalledWith(event, 'channel', 1n, null, {});
        });

        it('invokes the handler when no schemas are provided', () => {
            const handler = jest.fn().mockReturnValue('ok');
            const wrapped = Validator.ipcValidate(handler, []);

            expect(wrapped(event, 'anything', 1n)).toBe('ok');
            expect(handler).toHaveBeenCalledWith(event, 'anything', 1n);
        });

        /**
         * A refusal has to be distinguishable from a companion that is not there.
         *
         * It used to answer `undefined`, and the page turned that into `no-desktop` — the same
         * code it uses for a missing function. So a replay the main process dropped showed up as
         * "open this page in the desktop app", sending the operator to re-record a template that
         * was never even attempted.
         */
        it('answers a refusal with a named code instead of undefined', () => {
            const handler = jest.fn();
            const wrapped = Validator.ipcValidate(handler, [Joi.string().required()]);

            const reply = wrapped(event, 5);

            expect(handler).not.toHaveBeenCalled();
            expect(reply).toMatchObject({ok: false, error: Validator.IPC_REJECTED});
            expect(typeof reply.detail).toBe('string');
            expect(reply.detail.length).toBeGreaterThan(0);
        });

        it('accepts empty strings when schema uses .allow("")', () => {
            const handler = jest.fn().mockReturnValue('ok');
            const wrapped = Validator.ipcValidate(handler, [Joi.string().allow('').required()]);

            expect(wrapped(event, '')).toBe('ok');
            expect(handler).toHaveBeenCalledWith(event, '');
        });

        it('accepts empty strings for all NOTIFY_MENTION-style args', () => {
            const handler = jest.fn().mockReturnValue('ok');
            const mentionSchema = [
                Joi.string().allow('').required(),
                Joi.string().allow('').required(),
                Joi.string().allow('').required(),
                Joi.string().allow('').required(),
                Joi.string().allow('').required(),
                Joi.boolean().required(),
                Joi.string().allow('').required(),
            ];
            const wrapped = Validator.ipcValidate(handler, mentionSchema);

            expect(wrapped(event, 'Title', 'Body', '', '', '', false, '')).toBe('ok');
            expect(handler).toHaveBeenCalledWith(event, 'Title', 'Body', '', '', '', false, '');
        });
    });

    describe('pageReplaySchema', () => {
        /**
         * The recorder carries the control's own marks next to the selector, so the repair path can
         * re-observe a control whose frozen selector missed. `title` is the only mark an icon button
         * has: it renders `<button title="刷新">` with no name and no text.
         *
         * These were absent from the schema, and Joi rejects unknown keys, so every template that
         * touched an icon button was dropped at the IPC boundary. The page then reported the
         * dropped call as `no-desktop`, and the operator was sent to re-record a working template.
         */
        const step = (extra) => ({
            description: '刷新',
            method: 'click',
            selector: "xpath=//*[@title='刷新']",
            arguments: [],
            seq: 10,
            ...extra,
        });

        it('accepts the marks the recorder writes', () => {
            const body = {
                actions: [
                    step({title: '刷新'}),
                    step({column: 'M_Product0Name'}),
                    step({button: 'btnRefresh'}),
                ],
            };

            expect(Validator.pageReplaySchema.validate(body).error).toBeUndefined();
        });

        it('still rejects a key the replay does not know', () => {
            // Accepting the recorder's own marks must not turn the schema into "anything goes".
            const body = {actions: [step({evil: 'x'})]};

            expect(Validator.pageReplaySchema.validate(body).error).toBeDefined();
        });

        it('accepts every key keepRecorded can put on one replay step', () => {
            // The next mark the recorder writes has to be named here. Joi rejects unknown keys,
            // and a new key used to fail the whole replay at the IPC boundary.
            const body = {
                actions: [{
                    description: '刷新',
                    method: 'click',
                    selector: "xpath=//*[@title='刷新']",
                    arguments: [],
                    seq: 10,
                    column: 'M_Product0Name',
                    button: 'btnRefresh',
                    title: '刷新',
                }],
                variables: {},
            };

            expect(Validator.pageReplaySchema.validate(body).error).toBeUndefined();
            expect(Validator.pageReplaySchema.validate({
                actions: [{...body.actions[0], needsMark: true}],
            }).error).toBeDefined();
        });

        /**
         * The recorder truncates each mark to these numbers before it sends them
         * ({@code stagehandRules.js#MARK_LIMITS}). If a limit is lowered here, the recorder has to
         * be lowered with it, or an over-long control name rejects the whole replay and the
         * operator is told the desktop app refused the request.
         */
        it('rejects a mark one character past what the recorder truncates to', () => {
            const at = (length, extra) => ({
                actions: [{
                    description: 'x'.repeat(length),
                    method: 'click',
                    selector: "xpath=//*[@id='refresh']",
                    arguments: [],
                    ...extra,
                }],
            });

            expect(Validator.pageReplaySchema.validate(at(500, {})).error).toBeUndefined();
            expect(Validator.pageReplaySchema.validate(at(501, {})).error).toBeDefined();
            expect(Validator.pageReplaySchema.validate(at(1, {column: 'x'.repeat(120)})).error).toBeUndefined();
            expect(Validator.pageReplaySchema.validate(at(1, {column: 'x'.repeat(121)})).error).toBeDefined();
            expect(Validator.pageReplaySchema.validate(at(1, {title: 'x'.repeat(120)})).error).toBeUndefined();
            expect(Validator.pageReplaySchema.validate(at(1, {title: 'x'.repeat(121)})).error).toBeDefined();
        });

        it('accepts the exact steps stored for form-103', () => {
            const body = {
                actions: [
                    {description: 'OK', method: 'click', selector: "xpath=//*[@title='OK']", arguments: [], title: 'OK', seq: 10},
                    {description: 'Default HQ Locator', method: 'click', selector: "xpath=//*[normalize-space(.)='Default HQ Locator']", arguments: [], seq: 20},
                    {description: '刷新', method: 'click', selector: "xpath=//*[@title='刷新']", arguments: [], title: '刷新', seq: 30},
                ],
                variables: {},
            };

            expect(Validator.pageReplaySchema.validate(body).error).toBeUndefined();
        });
    });

    describe('desktopSourcesOptsSchema', () => {
        const opts = (thumbnailSize) => ({types: ['screen', 'window'], thumbnailSize});

        it('accepts a typical thumbnail size', () => {
            expect(Validator.desktopSourcesOptsSchema.validate(opts({width: 400, height: 400})).error).toBeUndefined();
        });

        it('rejects oversized thumbnail dimensions', () => {
            expect(Validator.desktopSourcesOptsSchema.validate(opts({width: 1000000, height: 400})).error).toBeDefined();
            expect(Validator.desktopSourcesOptsSchema.validate(opts({width: 400, height: 1000000})).error).toBeDefined();
        });
    });
});
