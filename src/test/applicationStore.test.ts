import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ApplicationStore, TemplateApplication } from '../workspaces/applicationStore';

const record = (workspaceStorageId: string, templateId: string): TemplateApplication => ({
	workspaceStorageId,
	workspaceUri: `file:///tmp/${workspaceStorageId}`,
	templateId,
	templateName: templateId,
	templateUpdatedAt: '2026-12-01T00:00:00.000Z',
	appliedAt: '2026-12-02T00:00:00.000Z',
	profileName: 'Default',
	written: { enabled: ['a.a'], disabled: ['b.b'] },
});

suite('ApplicationStore', () => {
	let dir: string;
	let store: ApplicationStore;
	const file = () => path.join(dir, 'applied-templates.json');

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wem-applied-'));
		store = new ApplicationStore(vscode.Uri.file(dir));
	});

	teardown(() => {
		store.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test('record, replace and remove', async () => {
		assert.deepStrictEqual(await store.list(), []);
		await store.record(record('ws1', 't1'));
		await store.record(record('ws2', 't1'));
		await store.record(record('ws1', 't2'));
		assert.deepStrictEqual((await store.list()).map(r => [r.workspaceStorageId, r.templateId]), [['ws2', 't1'], ['ws1', 't2']]);
		assert.strictEqual(await store.remove('ws2'), true);
		assert.strictEqual(await store.remove('ws2'), false);
		assert.deepStrictEqual(await store.list(), [record('ws1', 't2')]);

		const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
		assert.strictEqual(data.version, 1);
		assert.deepStrictEqual(data.applications, [record('ws1', 't2')]);
	});

	test('entries it does not understand are kept; an unreadable file is never overwritten', async () => {
		fs.writeFileSync(file(), JSON.stringify({ version: 1, applications: [{ note: 'hand edit' }] }));
		await store.record(record('ws1', 't1'));
		const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
		assert.deepStrictEqual(data.applications[1], { note: 'hand edit' });

		fs.writeFileSync(file(), '{ broken');
		await assert.rejects(store.record(record('ws2', 't1')), /not valid JSON/);
		assert.strictEqual(fs.readFileSync(file(), 'utf8'), '{ broken');
	});
});
