/**
 * dsh-memory smoke test: mount the plugin on a real Cordis context with a
 * fake `tools` service and a fake agent, then verify tool registration and
 * the session-start injection waterfall.
 *
 * Run: node test/smoke.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { apply, Config } from '../lib/index.js';

function tempRoot() {
	return mkdtempSync(join(tmpdir(), 'dsh-memory-smoke-'));
}

/** Minimal stand-in for the `tools` service. */
function fakeTools() {
	const registered = [];
	return {
		registered,
		service: {
			register(def) {
				registered.push(def);
				return () => {};
			}
		}
	};
}

/** Minimal agent with an empty event surface. */
function fakeAgent(cwd) {
	return {
		session: {
			header: { cwd },
			surface: { nodes: [] },
			events: {}
		},
		inbox: { nextStep: [] }
	};
}

test('apply registers all four tools', () => {
	const root = tempRoot();
	try {
		const ctx = new Context();
		const tools = fakeTools();
		ctx.provide('tools', tools.service);
		const config = Config({ enabled: true, root, maxBytes: 2000, maxEntryBytes: 256, injectOnStart: true, searchLimit: 10 });
		apply(ctx, config);
		const names = tools.registered.map((def) => def.name);
		assert.deepEqual(names.sort(), ['memory_delete', 'memory_read', 'memory_search', 'memory_write']);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('memory_write persists global entries and returns id', async () => {
	const root = tempRoot();
	try {
		const ctx = new Context();
		const tools = fakeTools();
		ctx.provide('tools', tools.service);
		const config = Config({ enabled: true, root, maxBytes: 2000, maxEntryBytes: 256, injectOnStart: true, searchLimit: 10 });
		apply(ctx, config);
		const write = tools.registered.find((def) => def.name === 'memory_write');
		const result = await write.execute(
			{ type: 'preference', scope: 'global', content: '用户偏好中文回复', tags: ['language'], importance: 4 },
			{ signal: new AbortController().signal }
		);
		assert.equal(result.created, true);
		assert.ok(result.id.length > 0);

		// idempotent update by id
		const updated = await write.execute(
			{ id: result.id, type: 'preference', scope: 'global', content: '用户偏好中文回复（修订）' },
			{ signal: new AbortController().signal }
		);
		assert.equal(updated.created, false);
		assert.equal(updated.id, result.id);

		const read = tools.registered.find((def) => def.name === 'memory_read');
		const listed = await read.execute({ scope: 'global' }, { signal: new AbortController().signal });
		assert.equal(listed.length, 1);
		assert.equal(listed[0].content, '用户偏好中文回复（修订）');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('memory_search finds project entries via agent cwd', async () => {
	const root = tempRoot();
	try {
		const ctx = new Context();
		const tools = fakeTools();
		ctx.provide('tools', tools.service);
		const config = Config({ enabled: true, root, maxBytes: 2000, maxEntryBytes: 256, injectOnStart: true, searchLimit: 10 });
		apply(ctx, config);
		const write = tools.registered.find((def) => def.name === 'memory_write');
		const agent = fakeAgent('C:/Users/me/projects/my-app');
		await write.execute(
			{ type: 'fact', scope: 'project', content: '此项目用 vitest 测试', tags: ['test'] },
			{ signal: new AbortController().signal, agent }
		);
		const search = tools.registered.find((def) => def.name === 'memory_search');
		const hits = await search.execute({ query: 'vitest' }, { signal: new AbortController().signal, agent });
		assert.equal(hits.length, 1);
		assert.equal(hits[0].scope, 'project');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('session-start injection appends a memory message on step 1', async () => {
	const root = tempRoot();
	try {
		const ctx = new Context();
		const tools = fakeTools();
		ctx.provide('tools', tools.service);
		const config = Config({ enabled: true, root, maxBytes: 4000, maxEntryBytes: 256, injectOnStart: true, searchLimit: 10 });
		apply(ctx, config);
		const write = tools.registered.find((def) => def.name === 'memory_write');
		await write.execute(
			{ type: 'preference', scope: 'global', content: '用户偏好中文回复' },
			{ signal: new AbortController().signal }
		);

		// Capture the waterfall: register BEFORE the plugin (prepend) so this
		// listener wraps the plugin's listener and sees its final decision.
		const agent = fakeAgent('C:/Users/me/projects/my-app');
		let injected = null;
		ctx.on(
			'agent/pre-step',
			async (payload, next) => {
				const decision = await next();
				if (decision.kind === 'enter') {
					const last = decision.messages[decision.messages.length - 1];
					if (last?.source?.plugin === 'memory') injected = last;
				}
				return decision;
			},
			{ prepend: true }
		);

		const call = async (step) => {
			injected = null;
			await ctx.waterfall('agent/pre-step', { agent, messages: [], turn: 1, step, signal: new AbortController().signal }, async () => ({
				kind: 'enter',
				messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }]
			}));
			return injected;
		};

		const step1 = await call(1);
		assert.ok(step1 !== null, 'step 1 should inject memory');
		assert.match(step1.content[0].text, /<system-reminder>/);
		assert.match(step1.content[0].text, /用户偏好中文回复/);
		assert.equal(step1.source.plugin, 'memory');

		// step 2 must not inject again
		const step2 = await call(2);
		assert.equal(step2, null, 'step 2 must not inject');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('disabled config registers nothing', () => {
	const root = tempRoot();
	try {
		const ctx = new Context();
		const tools = fakeTools();
		ctx.provide('tools', tools.service);
		const config = Config({ enabled: false, root, maxBytes: 2000, maxEntryBytes: 256, injectOnStart: true, searchLimit: 10 });
		apply(ctx, config);
		assert.equal(tools.registered.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
