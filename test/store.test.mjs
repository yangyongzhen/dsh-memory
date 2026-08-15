import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, projectSlug } from '../lib/index.js';
import { renderMemoryBlock, utf8Length } from '../lib/render.js';

function tempRoot() {
	return mkdtempSync(join(tmpdir(), 'dsh-memory-test-'));
}

test('projectSlug derives a stable slug from a cwd', () => {
	assert.equal(projectSlug('C:/Users/me/projects/my-app'), 'projects__my-app');
	assert.equal(projectSlug('C:\\Users\\me\\projects\\my-app'), 'projects__my-app');
	assert.equal(projectSlug('/home/user/proj'), 'user__proj');
	assert.equal(projectSlug('C:/'), 'root');
});

test('put creates and updates entries atomically on disk', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		const entry = store.put({
			type: 'preference',
			scope: 'global',
			content: '用户偏好中文回复',
			tags: ['language']
		});
		assert.ok(entry.id.length > 0);
		assert.equal(entry.scope, 'global');

		const file = join(root, 'global.json');
		const raw = JSON.parse(readFileSync(file, 'utf8'));
		assert.equal(raw.version, 1);
		assert.equal(raw.entries.length, 1);

		const updated = store.put({
			id: entry.id,
			type: 'preference',
			scope: 'global',
			content: '用户偏好中文回复（更新）',
			tags: ['language', 'style']
		});
		assert.equal(updated.id, entry.id);
		const listed = store.list('global');
		assert.equal(listed.length, 1);
		assert.equal(listed[0].content, '用户偏好中文回复（更新）');
		assert.equal(listed[0].tags.length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('project-scoped entries are isolated per project', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		store.put({ type: 'fact', scope: 'project', project: 'proj-a', content: 'A 使用 pnpm' });
		store.put({ type: 'fact', scope: 'project', project: 'proj-b', content: 'B 使用 npm' });
		const a = store.list('project', 'proj-a');
		const b = store.list('project', 'proj-b');
		assert.equal(a.length, 1);
		assert.equal(a[0].content, 'A 使用 pnpm');
		assert.equal(b[0].content, 'B 使用 npm');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('search matches content and tags, respects importance order', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		store.put({ type: 'fact', scope: 'global', content: '构建命令是 pnpm build', tags: ['build'], importance: 1 });
		store.put({ type: 'fact', scope: 'global', content: '部署走 docker compose', tags: ['deploy'], importance: 5 });
		store.put({ type: 'preference', scope: 'global', content: '回复用中文', tags: ['language'] });

		const byQuery = store.search(undefined, { query: 'docker' });
		assert.equal(byQuery.length, 1);
		assert.equal(byQuery[0].content, '部署走 docker compose');

		const byTag = store.search(undefined, { tags: ['deploy'] });
		assert.equal(byTag.length, 1);

		const byType = store.search(undefined, { type: 'preference' });
		assert.equal(byType.length, 1);

		// importance 5 sorts first
		const all = store.search(undefined, {});
		assert.equal(all.length, 3);
		assert.equal(all[0].content, '部署走 docker compose');

		// multi-word query requires all words
		const multi = store.search(undefined, { query: 'docker compose' });
		assert.equal(multi.length, 1);
		const miss = store.search(undefined, { query: 'docker kubernetes' });
		assert.equal(miss.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('search spans global + project when a project slug is given', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		store.put({ type: 'fact', scope: 'global', content: '团队用中文沟通' });
		store.put({ type: 'fact', scope: 'project', project: 'proj-x', content: '此项目用 vitest 测试' });
		const hits = store.search('proj-x', { query: '测试' });
		assert.equal(hits.length, 1);
		assert.equal(hits[0].content, '此项目用 vitest 测试');
		const globalHits = store.search('proj-x', { query: '团队' });
		assert.equal(globalHits.length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('remove and clear work', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		const a = store.put({ type: 'knowledge', scope: 'global', content: '知识 A' });
		store.put({ type: 'knowledge', scope: 'global', content: '知识 B' });
		assert.equal(store.remove('global', a.id), true);
		assert.equal(store.remove('global', 'nope'), false);
		assert.equal(store.list('global').length, 1);
		store.clear('global');
		assert.equal(store.list('global').length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('external edit is reconciled on the next read (mtime cache)', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		store.put({ type: 'fact', scope: 'global', content: '第一版' });
		assert.equal(store.list('global').length, 1);

		// Simulate another dsh process appending to the unit file.
		const file = join(root, 'global.json');
		const doc = JSON.parse(readFileSync(file, 'utf8'));
		doc.entries.push({
			id: 'external-1',
			type: 'knowledge',
			scope: 'global',
			content: '外部进程写入的知识',
			tags: [],
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');

		const listed = store.list('global');
		assert.equal(listed.length, 2, 'external edit must be visible on next read');
		assert.ok(listed.some((e) => e.id === 'external-1'));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('corrupted unit file degrades to empty instead of crashing', () => {
	const root = tempRoot();
	try {
		const store = new MemoryStore(root);
		store.put({ type: 'fact', scope: 'global', content: '好数据' });
		const file = join(root, 'global.json');
		// corrupt the file, then read through a fresh store
		rmSync(file, { force: true });
		writeFileSync(file, '{ broken json', 'utf8');
		const fresh = new MemoryStore(root);
		assert.equal(fresh.list('global').length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('renderMemoryBlock respects the byte budget', () => {
	const entries = [];
	for (let i = 0; i < 10; i++) {
		entries.push({
			id: `e${i}`,
			type: 'fact',
			scope: 'global',
			content: `事实条目第 ${i} 号：这是一段用于测试渲染预算的中文内容。`,
			tags: [],
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
	}
	const text = renderMemoryBlock(entries, [], 'proj', 800, 256);
	assert.ok(text.length > 0);
	assert.ok(utf8Length(text) <= 800, `render exceeded budget: ${utf8Length(text)}`);
	assert.match(text, /<system-reminder>/);
	assert.match(text, /<\/system-reminder>/);
});

test('renderMemoryBlock returns empty for no entries', () => {
	assert.equal(renderMemoryBlock([], [], 'proj', 1000, 256), '');
	assert.equal(renderMemoryBlock([], [], undefined, 1000, 256), '');
});

test('renderMemoryBlock renders project section with slug header', () => {
	const globalEntries = [
		{
			id: 'g1',
			type: 'preference',
			scope: 'global',
			content: '回复用中文',
			tags: [],
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		}
	];
	const projectEntries = [
		{
			id: 'p1',
			type: 'fact',
			scope: 'project',
			project: 'proj',
			content: '此项目用 vitest',
			tags: ['test'],
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		}
	];
	const text = renderMemoryBlock(globalEntries, projectEntries, 'proj', 2000, 256);
	assert.match(text, /## 全局记忆/);
	assert.match(text, /## 项目记忆（proj）/);
	assert.match(text, /回复用中文/);
	assert.match(text, /vitest/);
});
