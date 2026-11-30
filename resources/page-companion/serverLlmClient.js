// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/**
 * The one model call a capture makes, forwarded to the web application server.
 *
 * Stagehand's observe() builds the page's accessibility tree here and then asks a model which
 * elements match the instruction. That ask is a plain text-in, JSON-out completion, so it does not
 * need the browser. Sending it to the server keeps the DeepSeek credential where it already lives
 * (AI_LLMProvider) instead of copying it into a desktop process.
 *
 * The prompt and the schema are still produced by Stagehand on this side: the schema object only
 * exists here, and rewriting the prompt server-side would silently change which controls a capture
 * selects. Only the transport moves.
 *
 * This file is CommonJS on purpose: the host is ESM and imports it by name, which Node supports for
 * a `.js` file whose exports are a statically readable object literal.
 */

'use strict';

const DEFAULT_TIMEOUT_MS = 120000;

/**
 * A LLMClient-shaped object for Stagehand that never holds a provider key.
 *
 * Stagehand reads type, modelName, hasVision and clientOptions off the client and calls
 * createChatCompletion. Supplying a custom client also forces disableAPI on inside the library,
 * so this object is the only thing that answers an inference.
 */
class ServerLlmClient {
    constructor(options) {
        this.type = 'openai';
        this.modelName = 'openai/deepseek-flash';
        this.hasVision = false;
        this.clientOptions = {};
        this.options = options || {};
    }

    /**
     * One completion. Returns {data, usage} in the shape Stagehand's aisdk client produces, so the
     * caller's schema parsing and metrics work without a special case.
     */
    async createChatCompletion(params) {
        const request = (params && params.options) || {};
        const messages = Array.isArray(request.messages) ? request.messages : [];
        if (messages.length === 0) {
            throw new Error('the capture prompt is empty');
        }

        const body = {
            messages: messages.map((message) => ({
                role: String((message && message.role) || 'user'),
                content: flattenContent(message ? message.content : ''),
            })),
            schemaName: (request.response_model && request.response_model.name) || 'Observation',
        };
        const schema = request.response_model && request.response_model.schema;
        if (schema) {
            body.jsonSchema = toJsonSchema(schema);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.options.timeoutMs || DEFAULT_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(this.options.endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: `Bearer ${this.options.token}`,
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
        } catch (error) {
            // The message must not name the token. An aborted call is a timeout.
            throw new Error(controller.signal.aborted ? 'the capture model timed out' : 'the capture model is not reachable');
        } finally {
            clearTimeout(timer);
        }

        if (!response.ok) {
            // The server already worded the failure: key rejected, rate limited, too large, or a
            // quota/cost refusal ("1200 of 1000 tokens used in this Day"). That last one does not
            // name the model, so it is marked as already-stated rather than rewritten here; the
            // host then shows it unchanged instead of folding it into "observe failed".
            let reason = `capture model returned HTTP ${response.status}`;
            let stated = false;
            try {
                const failed = await response.json();
                if (failed && typeof failed.error === 'string' && failed.error) {
                    reason = failed.error;
                    stated = true;
                }
            } catch {
                // Keep the status-based sentence.
            }
            const refusal = new Error(reason);
            if (stated) {
                refusal.stated = true;
            }
            throw refusal;
        }

        const answer = await response.json();
        const choice = answer && Array.isArray(answer.choices) ? answer.choices[0] : null;
        const content = choice && choice.message ? choice.message.content : null;
        if (typeof content !== 'string' || !content.trim()) {
            throw new Error('the capture model returned no content');
        }
        let data;
        try {
            data = JSON.parse(content);
        } catch {
            throw new Error('the capture model did not answer with JSON');
        }
        const usage = (answer && answer.usage) || {};
        return {
            data,
            usage: {
                prompt_tokens: usage.prompt_tokens || 0,
                completion_tokens: usage.completion_tokens || 0,
                total_tokens: usage.total_tokens || 0,
            },
        };
    }
}

/** Stagehand messages may be a string or a list of text parts. */
function flattenContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (typeof part === 'string') {
                parts.push(part);
            } else if (part && typeof part === 'object' && typeof part.text === 'string') {
                parts.push(part.text);
            }
        }
        return parts.filter((text) => text.length > 0).join('\n');
    }
    return content == null ? '' : String(content);
}

/**
 * Serialize the schema Stagehand passes in.
 *
 * The bundled Zod exposes toJSONSchema on the schema itself, which keeps `.describe()` text and
 * regex `pattern` constraints. The structural walk below is only a fallback for a Zod 3-shaped
 * object; it carries descriptions and patterns too, because those notes are what tell the model to
 * copy a full `0-18372` element id instead of a bare number.
 */
function toJsonSchema(schema) {
    if (schema && typeof schema.toJSONSchema === 'function') {
        try {
            const converted = schema.toJSONSchema();
            if (converted && typeof converted === 'object') {
                return converted;
            }
        } catch {
            // Fall through to the structural walk.
        }
    }
    return walk(schema, 0);
}

function withDescription(node, schema) {
    const description = schema && typeof schema.description === 'string' ? schema.description : '';
    if (description) {
        node.description = description;
    }
    return node;
}

/** A Zod 3 string check names its regex; carry it so the prompt schema stays as strict. */
function regexPattern(def) {
    const checks = Array.isArray(def.checks) ? def.checks : [];
    for (const check of checks) {
        if (check && check.kind === 'regex' && check.regex instanceof RegExp) {
            return check.regex.source;
        }
    }
    return '';
}

function walk(schema, depth) {
    if (!schema || depth > 12) {
        return {};
    }

    // A Zod 3 node keeps its type in `_def`; there is no public accessor for it.
    // eslint-disable-next-line no-underscore-dangle
    const def = schema._def || {};
    const typeName = def.typeName || '';
    if (typeName === 'ZodObject') {
        const shape = typeof def.shape === 'function' ? def.shape() : (def.shape || {});
        const properties = {};
        const required = [];
        for (const name of Object.keys(shape)) {
            properties[name] = walk(shape[name], depth + 1);
            required.push(name);
        }
        return withDescription({type: 'object', properties, required, additionalProperties: false}, schema);
    }
    if (typeName === 'ZodArray') {
        return withDescription({type: 'array', items: walk(def.type, depth + 1)}, schema);
    }
    if (typeName === 'ZodString') {
        const node = {type: 'string'};
        const pattern = regexPattern(def);
        if (pattern) {
            node.pattern = pattern;
        }
        return withDescription(node, schema);
    }
    if (typeName === 'ZodNumber') {
        return withDescription({type: 'number'}, schema);
    }
    if (typeName === 'ZodBoolean') {
        return withDescription({type: 'boolean'}, schema);
    }
    if (typeName === 'ZodEnum') {
        return withDescription({type: 'string', enum: Array.isArray(def.values) ? def.values : []}, schema);
    }
    if (typeName === 'ZodOptional' || typeName === 'ZodNullable' || typeName === 'ZodDefault') {
        return walk(def.innerType, depth + 1);
    }
    return {};
}

/**
 * The two keys Stagehand reads an inference client from.
 *
 * A custom client is honoured only through `llmClient`. A value in `model` is read as a model name
 * plus client options, so passing the client there makes the library ask the environment for a
 * provider key and fail before any request is made. `model` carries the label only, so metrics and
 * caches still record the real model name.
 */
function inferenceOptions(client, modelName) {
    if (!client) {
        return {};
    }
    return modelName ? {llmClient: client, model: modelName} : {llmClient: client};
}

// ESLint wants ESM, but this file is loaded by name from the ESM host, which needs CommonJS here:
// a `.js` file with a static export object is the one shape Node's named-import detection reads.
// eslint-disable-next-line import/no-commonjs
module.exports = {ServerLlmClient, inferenceOptions, toJsonSchema};
