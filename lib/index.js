/**
 * dsh-memory — long-term memory for DeepSeek Harness agents.
 *
 * What it does:
 *  - Persists four kinds of memory (preference / fact / summary / knowledge)
 *    in two scopes (global, per-project) under `$DSH_HOME/memory/`.
 *  - Exposes four model-visible tools: `memory_write`, `memory_read`,
 *    `memory_search`, `memory_delete`.
 *  - Injects a budgeted memory block at the first pre-step of every session,
 *    so remembered preferences/facts are available before the first request.
 *
 * Injection is one-shot per session: the injected message carries a
 * `plugin: 'memory'` source and a content digest, so resume or a later
 * pre-step never duplicates it.
 *
 * @module dsh-memory
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { MemoryStore, projectSlug } from './store.js';
import { renderMemoryBlock } from './render.js';
/** Stable Cordis plugin name. */
const name = 'memory';
/** Core services required before tools can be registered. */
const inject = ['tools'];
const Config = z.object({
    enabled: z.boolean().default(true),
    root: z.string(),
    maxBytes: z.number().default(4000),
    maxEntryBytes: z.number().default(512),
    injectOnStart: z.boolean().default(true),
    searchLimit: z.number().default(20)
});
function dshHome() {
    return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}
function memoryRoot(config) {
    if (config.root === undefined || config.root === '')
        return join(dshHome(), 'memory');
    // Expand a leading ~/ so config examples with ~ work on every shell.
    if (config.root === '~')
        return homedir();
    if (config.root.startsWith('~/') || config.root.startsWith('~\\')) {
        return join(homedir(), config.root.slice(2));
    }
    return config.root;
}
/** Entry's source marker used by the one-shot injection dedup. */
const SOURCE_PLUGIN = 'memory';
function memoryMessage(text, digest) {
    return createUserMessage({
        content: [{ type: 'text', text }],
        source: {
            kind: 'plugin',
            plugin: SOURCE_PLUGIN,
            form: 'recall',
            digest
        }
    });
}
function digestOf(text) {
    // Content-addressed dedup: the digest identifies the exact rendered block.
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `m${(hash >>> 0).toString(16)}`;
}
function alreadyInjected(agent) {
    for (const seq of agent.session.surface.nodes) {
        const event = agent.session.events[seq];
        if (event?.type === 'user/message' &&
            typeof event.data.source === 'object' &&
            event.data.source !== null &&
            event.data.source.kind === 'plugin' &&
            event.data.source.plugin === SOURCE_PLUGIN) {
            return true;
        }
    }
    return false;
}
/** Current project slug for an agent, derived from its session cwd. */
function agentProjectSlug(agent) {
    const cwd = agent?.session.header.cwd;
    return cwd !== undefined && cwd.length > 0 ? projectSlug(cwd) : undefined;
}
// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
const MEMORY_TYPES = ['preference', 'fact', 'summary', 'knowledge'];
const MEMORY_SCOPES = ['global', 'project'];
function writeTool(store) {
    return defineTool({
        name: 'memory_write',
        description: '写入或更新一条 dsh-memory 长期记忆，跨会话保留。' +
            'type: preference(用户偏好，应默认遵守) | fact(项目/环境事实) | summary(会话或任务摘要) | knowledge(可复用知识/经验)。' +
            'scope: global(所有项目适用) | project(仅当前项目)。' +
            '传 id 且已存在时更新该条；否则新建。写入前应先用 memory_search 检查是否已有同义记忆，避免重复。',
        parameters: {
            type: {
                type: 'string',
                required: true,
                enum: MEMORY_TYPES,
                description: '记忆类型：preference | fact | summary | knowledge'
            },
            scope: {
                type: 'string',
                required: true,
                enum: MEMORY_SCOPES,
                description: '记忆作用域：global(所有项目) | project(仅当前项目)'
            },
            content: {
                type: 'string',
                required: true,
                description: '记忆内容，一句话到一小段即可'
            },
            id: {
                type: 'string',
                description: '已有记忆的 id；省略则新建'
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: '便于检索的标签'
            },
            importance: {
                type: 'integer',
                description: '重要度 1..5（默认 3），注入排序和展示会参考'
            }
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    id: { type: 'string', required: true },
                    type: { type: 'string', required: true },
                    scope: { type: 'string', required: true },
                    content: { type: 'string', required: true },
                    updatedAt: { type: 'string', required: true },
                    created: { type: 'boolean', required: true }
                }
            },
            render: (_args, value) => [
                {
                    type: 'text',
                    text: `${value.created ? '已写入' : '已更新'}记忆 ${value.id} (${value.type}/${value.scope})`
                }
            ]
        },
        execute: async (args, exec) => {
            const project = args.scope === 'project' ? agentProjectSlug(exec.agent) : undefined;
            if (args.scope === 'project' && project === undefined) {
                throw new Error('project 作用域需要会话工作目录；当前会话没有 cwd');
            }
            const existing = args.id !== undefined
                ? store
                    .list(args.scope, project)
                    .find((entry) => entry.id === args.id)
                : undefined;
            const entry = store.put({
                id: args.id,
                type: args.type,
                scope: args.scope,
                project,
                content: args.content,
                tags: args.tags ?? [],
                importance: args.importance
            });
            return {
                id: entry.id,
                type: entry.type,
                scope: entry.scope,
                content: entry.content,
                updatedAt: entry.updatedAt,
                created: existing === undefined
            };
        }
    });
}
function readTool(store) {
    return defineTool({
        name: 'memory_read',
        description: '列出 dsh-memory 长期记忆。scope 必填：global 列出全局记忆，project 列出当前项目记忆。' +
            '可用 type 过滤（preference/fact/summary/knowledge），limit 控制返回条数（最新在前）。',
        parameters: {
            scope: {
                type: 'string',
                required: true,
                enum: MEMORY_SCOPES,
                description: '记忆作用域：global | project'
            },
            type: {
                type: 'string',
                enum: MEMORY_TYPES,
                description: '按类型过滤'
            },
            limit: {
                type: 'integer',
                description: '最多返回条数，默认全部'
            }
        },
        output: {
            schema: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        id: { type: 'string', required: true },
                        type: { type: 'string', required: true },
                        scope: { type: 'string', required: true },
                        content: { type: 'string', required: true },
                        tags: { type: 'array', items: { type: 'string' } },
                        importance: { type: 'integer' },
                        updatedAt: { type: 'string', required: true }
                    }
                }
            },
            render: (_args, value) => [{ type: 'text', text: renderEntryList(value) }]
        },
        execute: async (args, exec) => {
            const project = args.scope === 'project' ? agentProjectSlug(exec.agent) : undefined;
            if (args.scope === 'project' && project === undefined) {
                throw new Error('project 作用域需要会话工作目录；当前会话没有 cwd');
            }
            const entries = store.list(args.scope, project, {
                type: args.type,
                limit: args.limit
            });
            return entries.map((entry) => ({
                id: entry.id,
                type: entry.type,
                scope: entry.scope,
                content: entry.content,
                tags: entry.tags,
                importance: entry.importance,
                updatedAt: entry.updatedAt
            }));
        }
    });
}
function searchTool(store, limit) {
    return defineTool({
        name: 'memory_search',
        description: '在全局与当前项目记忆中按关键词/标签/类型搜索。query 对内容与标签做不区分大小写的包含匹配（多词须全部命中）。' +
            '结果按重要度、再按更新时间排序。',
        parameters: {
            query: {
                type: 'string',
                description: '搜索关键词（可选，与 tags 可同时使用）'
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: '须全部命中的标签（可选）'
            },
            type: {
                type: 'string',
                enum: MEMORY_TYPES,
                description: '按类型过滤（可选）'
            },
            limit: {
                type: 'integer',
                description: `最多返回条数，默认 ${limit}`
            }
        },
        output: {
            schema: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        id: { type: 'string', required: true },
                        type: { type: 'string', required: true },
                        scope: { type: 'string', required: true },
                        content: { type: 'string', required: true },
                        tags: { type: 'array', items: { type: 'string' } },
                        importance: { type: 'integer' },
                        updatedAt: { type: 'string', required: true }
                    }
                }
            },
            render: (_args, value) => [{ type: 'text', text: renderEntryList(value) }]
        },
        execute: async (args, exec) => {
            const project = agentProjectSlug(exec.agent);
            const entries = store.search(project, {
                query: args.query,
                tags: args.tags,
                type: args.type,
                limit: args.limit
            });
            return entries.map((entry) => ({
                id: entry.id,
                type: entry.type,
                scope: entry.scope,
                content: entry.content,
                tags: entry.tags,
                importance: entry.importance,
                updatedAt: entry.updatedAt
            }));
        }
    });
}
function deleteTool(store) {
    return defineTool({
        name: 'memory_delete',
        description: '删除一条 dsh-memory 长期记忆。需要 id 与 scope；project 作用域还需要当前项目上下文（自动推断）。' +
            '返回是否真的删除了该条。',
        parameters: {
            id: {
                type: 'string',
                required: true,
                description: '要删除的记忆 id'
            },
            scope: {
                type: 'string',
                required: true,
                enum: MEMORY_SCOPES,
                description: '该记忆的作用域：global | project'
            }
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    deleted: { type: 'boolean', required: true },
                    id: { type: 'string', required: true }
                }
            },
            render: (_args, value) => [
                { type: 'text', text: value.deleted ? `已删除记忆 ${value.id}` : `未找到记忆 ${value.id}` }
            ]
        },
        execute: async (args, exec) => {
            const project = args.scope === 'project' ? agentProjectSlug(exec.agent) : undefined;
            if (args.scope === 'project' && project === undefined) {
                throw new Error('project 作用域需要会话工作目录；当前会话没有 cwd');
            }
            const deleted = store.remove(args.scope, args.id, project);
            return { deleted, id: args.id };
        }
    });
}
function renderEntryList(entries) {
    if (entries.length === 0)
        return '（没有匹配的记忆）';
    const lines = entries.map((entry) => {
        const importance = entry.importance !== undefined ? ` [重要度 ${entry.importance}]` : '';
        const tags = Array.isArray(entry.tags) && entry.tags.length > 0 ? ` 标签: ${entry.tags.join(', ')}` : '';
        return `- [${String(entry.type)}${importance}] ${String(entry.content)}${tags}  (${String(entry.id)})`;
    });
    return lines.join('\n');
}
// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------
/**
 * Compose the session-start memory block, or undefined when there is nothing
 * to inject or the budget cannot fit even one section.
 */
function composeInjection(store, project, config) {
    const globalEntries = store.list('global');
    const projectEntries = project === undefined ? [] : store.list('project', project);
    const text = renderMemoryBlock(globalEntries, projectEntries, project, config.maxBytes, config.maxEntryBytes);
    return text.length > 0 ? text : undefined;
}
/**
 * Mount the plugin: build the store, register the four tools, and wire the
 * one-shot session-start injection.
 */
function apply(ctx, rawConfig) {
    const config = Config(rawConfig);
    if (!config.enabled)
        return;
    const store = new MemoryStore(memoryRoot(config));
    ctx.tools.register(writeTool(store));
    ctx.tools.register(readTool(store));
    ctx.tools.register(searchTool(store, config.searchLimit));
    ctx.tools.register(deleteTool(store));
    if (config.injectOnStart) {
        ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
            const decision = await next();
            if (decision.kind === 'reject' || step !== 1)
                return decision;
            signal.throwIfAborted();
            if (decision.messages.length === 0)
                return decision;
            if (alreadyInjected(agent))
                return decision;
            const project = agentProjectSlug(agent);
            const text = composeInjection(store, project, config);
            if (text === undefined)
                return decision;
            const injected = memoryMessage(text, digestOf(text));
            // Append the memory block right after the claimed messages so it
            // enters the first request, before the model's own turn.
            return { kind: 'enter', messages: [...decision.messages, injected] };
        });
    }
    ctx.effect(() => () => {
        // store holds no timers or handles; nothing to dispose
    });
}
export { Config, apply, inject, name };
export { MemoryStore, projectSlug } from './store.js';
export { renderMemoryBlock } from './render.js';
