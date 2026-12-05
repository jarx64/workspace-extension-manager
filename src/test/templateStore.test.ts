import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { TemplateStore, TemplateStoreError } from '../templates/templateStore';
import { TemplateExtension } from '../shared/protocol';

const eslint: TemplateExtension = { id: 'dbaeumer.vscode-eslint', uuid: 'u-eslint', displayName: 'ESLint', enabled: true };
const python: TemplateExtension = { id: 'ms-python.python', uuid: 'u-python', displayName: 'Python', enabled: false };

suite('TemplateStore', () => {
	let dir: string;
	let store: TemplateStore;
	const file = () => path.join(dir, 'templates.json');
	const readFile = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wem-templates-'));
		store = new TemplateStore(vscode.Uri.file(dir));
	});

	teardown(() => {
		store.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test('no file means no templates', async () => {
		assert.deepStrictEqual(await store.list(), []);
	});

	test('create stores the template in the file format', async () => {
		const created = await store.create('  Web dev  ', [eslint, { ...python, id: 'MS-Python.Python' }, python]);
		assert.strictEqual(created.name, 'Web dev');
		const data = readFile();
		assert.strictEqual(data.version, 1);
		assert.strictEqual(data.templates.length, 1);
		assert.strictEqual(data.templates[0].id, created.id);
		// IDs are lower-cased and an extension appears once.
		assert.deepStrictEqual(data.templates[0].extensions, [eslint, python]);
		assert.deepStrictEqual((await store.list()).map(t => t.name), ['Web dev']);
	});

	test('names must be non-empty and unique ignoring case', async () => {
		await store.create('Web dev', [eslint]);
		await assert.rejects(store.create('   ', [eslint]), TemplateStoreError);
		await assert.rejects(store.create('WEB DEV', [eslint]), /already exists/);
		assert.strictEqual(await store.validateName('web dev'), 'A template named "web dev" already exists.');
		assert.strictEqual(await store.validateName('Python'), undefined);
	});

	test('update renames and replaces states; keeping its own name is allowed', async () => {
		const created = await store.create('Web dev', [eslint]);
		await new Promise(resolve => setTimeout(resolve, 5));
		const updated = await store.update(created.id, 'Web dev', [{ ...eslint, enabled: false }]);
		assert.strictEqual(updated.extensions[0].enabled, false);
		const renamed = await store.update(created.id, 'Frontend', [eslint, python]);
		assert.strictEqual(renamed.name, 'Frontend');
		assert.strictEqual(renamed.createdAt, created.createdAt);
		assert.notStrictEqual(renamed.updatedAt, created.updatedAt);
		assert.deepStrictEqual((await store.get(created.id))?.extensions, [eslint, python]);
	});

	test('update of a deleted template fails', async () => {
		await assert.rejects(store.update('missing', 'X', []), /no longer exists/);
	});

	test('delete removes the template', async () => {
		const a = await store.create('A', [eslint]);
		await store.create('B', [python]);
		assert.strictEqual(await store.delete(a.id), true);
		assert.strictEqual(await store.delete(a.id), false);
		assert.deepStrictEqual((await store.list()).map(t => t.name), ['B']);
	});

	test('list is sorted by name', async () => {
		await store.create('beta', []);
		await store.create('Alpha', []);
		await store.create('gamma', []);
		assert.deepStrictEqual((await store.list()).map(t => t.name), ['Alpha', 'beta', 'gamma']);
	});

	test('an unreadable file is reported and never overwritten', async () => {
		fs.writeFileSync(file(), '{ not json');
		await assert.rejects(store.list(), TemplateStoreError);
		await assert.rejects(store.create('X', []), /not valid JSON/);
		assert.strictEqual(fs.readFileSync(file(), 'utf8'), '{ not json');
	});

	test('entries that are not templates are kept when saving', async () => {
		const broken = { id: 'b', note: 'no name' };
		fs.writeFileSync(file(), JSON.stringify({ version: 1, templates: [broken] }));
		await store.create('A', [eslint]);
		const data = readFile();
		assert.deepStrictEqual(data.templates.map((t: { name?: string }) => t.name), ['A', undefined]);
		assert.deepStrictEqual(data.templates[1], broken);
	});

	test('concurrent changes from one window are all kept', async () => {
		await Promise.all(['A', 'B', 'C', 'D'].map(name => store.create(name, [])));
		assert.deepStrictEqual((await store.list()).map(t => t.name), ['A', 'B', 'C', 'D']);
	});

	test('a second store (another window) sees and keeps the first one\'s changes', async () => {
		const other = new TemplateStore(vscode.Uri.file(dir));
		try {
			await store.create('A', []);
			await other.create('B', []);
			assert.deepStrictEqual((await store.list()).map(t => t.name), ['A', 'B']);
		} finally {
			other.dispose();
		}
	});

	test('a change written by someone else fires onDidChange', async function () {
		this.timeout(10000);
		await store.create('A', []); // creates the folder and file so the watcher has something to watch
		await new Promise(resolve => setTimeout(resolve, 500));
		const changed = new Promise<void>(resolve => {
			const listener = store.onDidChange(() => {
				listener.dispose();
				resolve();
			});
		});
		fs.writeFileSync(file(), JSON.stringify({ version: 1, templates: [] }));
		await changed;
	});
});
