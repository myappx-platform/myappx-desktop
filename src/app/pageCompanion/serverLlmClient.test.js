// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

const {ServerLlmClient, inferenceOptions, toJsonSchema} = require('../../../resources/page-companion/serverLlmClient.js');

/** Minimal zod-3-shaped node, which is what Stagehand hands the client. */
function zodNode(typeName, extra) {
    return {_def: {typeName, ...(extra || {})}};
}

describe('server capture client', () => {
    const originalFetch = global.fetch;
    const token = 'Bearer-test-token-0123456789';

    afterEach(() => {
        global.fetch = originalFetch;
    });

    function mockFetch(implementation) {
        const fn = jest.fn(implementation);
        global.fetch = fn;
        return fn;
    }

    it('posts the prompt and the schema, and never the key', async () => {
        const fetchMock = mockFetch(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                choices: [{message: {content: JSON.stringify({elements: []})}}],
                usage: {prompt_tokens: 11, completion_tokens: 3, total_tokens: 14},
            }),
        }));
        const client = new ServerLlmClient({endpoint: 'https://host/ai/v1/capture/observe', token});

        const result = await client.createChatCompletion({
            options: {
                messages: [
                    {role: 'system', content: 'you observe'},
                    {role: 'user', content: 'find the name field'},
                ],
                response_model: {
                    name: 'Observation',
                    schema: zodNode('ZodObject', {
                        shape: () => ({
                            elements: zodNode('ZodArray', {type: zodNode('ZodString')}),
                        }),
                    }),
                },
            },
        });

        expect(result.data).toEqual({elements: []});
        expect(result.usage.total_tokens).toBe(14);

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://host/ai/v1/capture/observe');
        expect(init.headers.Authorization).toBe(`Bearer ${token}`);
        const body = JSON.parse(init.body);
        expect(body.messages).toHaveLength(2);
        expect(body.messages[0]).toEqual({role: 'system', content: 'you observe'});
        expect(body.schemaName).toBe('Observation');
        expect(body.jsonSchema).toEqual({
            type: 'object',
            properties: {elements: {type: 'array', items: {type: 'string'}}},
            required: ['elements'],
            additionalProperties: false,
        });
    });

    it('joins text parts of a structured message', async () => {
        const fetchMock = mockFetch(async () => ({
            ok: true,
            status: 200,
            json: async () => ({choices: [{message: {content: '{"elements":[]}'}}]}),
        }));
        const client = new ServerLlmClient({endpoint: 'https://host/ai/v1/capture/observe', token});

        await client.createChatCompletion({
            options: {messages: [{role: 'user', content: [{text: 'a'}, {text: 'b'}]}]},
        });

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.messages[0].content).toBe('a\nb');

        // No schema means no schema instruction and no empty object.
        expect(body.jsonSchema).toBeUndefined();
    });

    it('surfaces the server reason instead of a bare HTTP code', async () => {
        mockFetch(async () => ({
            ok: false,
            status: 403,
            json: async () => ({error: 'The capture model rejected the configured Access Key.'}),
        }));
        const client = new ServerLlmClient({endpoint: 'https://host/ai/v1/capture/observe', token});

        await expect(client.createChatCompletion({options: {messages: [{role: 'user', content: 'x'}]}})).
            rejects.toThrow('The capture model rejected the configured Access Key.');
    });

    it('marks a server sentence so the host shows it unchanged', async () => {
        // The quota refusal names no model ("1200 of 1000 tokens used in this Day"), so the host
        // could not recognise it by prefix and would have rewritten it as "observe failed".
        mockFetch(async () => ({
            ok: false,
            status: 429,
            json: async () => ({error: '1200 of 1000 tokens used in this Day.'}),
        }));
        const client = new ServerLlmClient({endpoint: 'https://host/ai/v1/capture/observe', token});

        let caught = null;
        try {
            await client.createChatCompletion({options: {messages: [{role: 'user', content: 'x'}]}});
        } catch (error) {
            caught = error;
        }
        expect(caught.message).toBe('1200 of 1000 tokens used in this Day.');
        expect(caught.stated).toBe(true);
    });

    it('does not let the token leak into an error message', async () => {
        mockFetch(async () => {
            throw new Error(`connect failed for ${token}`);
        });
        const client = new ServerLlmClient({endpoint: 'https://host/ai/v1/capture/observe', token});

        await expect(client.createChatCompletion({options: {messages: [{role: 'user', content: 'x'}]}})).
            rejects.toThrow('the capture model is not reachable');
        expect(client.type).toBe('openai');
        expect(client.hasVision).toBe(false);
    });

    it('refuses an empty prompt before any request', async () => {
        const fetchMock = mockFetch(async () => ({ok: true, json: async () => ({})}));
        const client = new ServerLlmClient({endpoint: 'https://host/x', token});

        await expect(client.createChatCompletion({options: {messages: []}})).rejects.toThrow('prompt is empty');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a reply that is not JSON', async () => {
        mockFetch(async () => ({
            ok: true,
            status: 200,
            json: async () => ({choices: [{message: {content: 'not json'}}]}),
        }));
        const client = new ServerLlmClient({endpoint: 'https://host/x', token});

        await expect(client.createChatCompletion({options: {messages: [{role: 'user', content: 'x'}]}})).
            rejects.toThrow('did not answer with JSON');
    });

    it('serializes a zod 3 enum and optional wrapper', () => {
        const schema = zodNode('ZodObject', {
            shape: () => ({
                method: zodNode('ZodEnum', {values: ['click', 'fill']}),
                note: zodNode('ZodOptional', {innerType: zodNode('ZodString')}),
            }),
        });

        expect(toJsonSchema(schema)).toEqual({
            type: 'object',
            properties: {
                method: {type: 'string', enum: ['click', 'fill']},
                note: {type: 'string'},
            },
            required: ['method', 'note'],
            additionalProperties: false,
        });
    });

    it('carries the descriptions a fallback schema would otherwise lose', () => {
        const described = zodNode('ZodString');
        described.description = 'the exact ID string, e.g. 0-18372';

        expect(toJsonSchema(described)).toEqual({
            type: 'string',
            description: 'the exact ID string, e.g. 0-18372',
        });
    });

    it('keeps description, pattern and enum on a real zod schema', () => {
        // The capture prompt is only as good as this text: the element id rule lives in it.
        const {z} = require('../../../resources/page-companion/node_modules/zod');
        const schema = z.object({
            elements: z.array(z.object({
                elementId: z.string().regex(/^[0-9]+-[0-9]+$/).describe('the exact ID, e.g. 0-18372'),
                method: z.enum(['click', 'fill']).describe('the method'),
            })).describe('matching elements'),
        });

        const converted = toJsonSchema(schema);
        expect(converted.properties.elements.description).toBe('matching elements');
        expect(converted.properties.elements.items.properties.elementId).toEqual({
            type: 'string',
            pattern: '^[0-9]+-[0-9]+$',
            description: 'the exact ID, e.g. 0-18372',
        });
        expect(converted.properties.elements.items.properties.method.enum).toEqual(['click', 'fill']);
    });

    it('passes the client as llmClient, never as model', () => {
        const client = {};
        expect(inferenceOptions(client, 'openai/deepseek-flash')).toEqual({
            llmClient: client,
            model: 'openai/deepseek-flash',
        });
        expect(inferenceOptions(client)).toEqual({llmClient: client});
        expect(inferenceOptions(undefined, 'x')).toEqual({});
    });
});
