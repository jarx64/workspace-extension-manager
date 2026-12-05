import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { InstalledExtension } from '../installedExtensions';
import { ExtensionTemplate } from '../shared/protocol';
import { ApplicationStore } from '../workspaces/applicationStore';
import { applicationStatuses, applyTemplateToWorkspace, computeDesiredStates, removeApplication } from '../workspaces/applyTemplate';
import { WorkspaceEntry } from '../workspaces/workspaceScanner';

const ENABLED = 'extensionsIdentifiers/enabled';
const DISABLED = 'extensionsIdentifiers/disabled';

const installed = (id: string, uuid: string, enabled: boolean): InstalledExtension =>
	({ id, uuid, displayName: id, version: '1.0.0', enabled });

const template: ExtensionTemplate = {
	id: 't1',
	name: 'Web dev',
	createdAt: '2026-12-01T00:00:00.000Z',
	updatedAt: '2026-12-01T00:00:00.000Z',
	extensions: [
		{ id: 'dbaeumer.vscode-eslint', uuid: 'u-eslint', displayName: 'ESLint', enabled: true },
		{ id: 'ms-python.python', uuid: 'u-python', displayName: 'Python', enabled: true },
		{ id: 'other.not-installed-here', uuid: '', displayName: 'Elsewhere', enabled: false },
	],
};

// Installed in "this profile": ESLint and Python are in the template; GitLens isn't.
const profileExtensions = [
	installed('dbaeumer.vscode-eslint', 'u-eslint', false),
	installed('MS-Python.Python', 'u-python', false),
	installed('eamodio.gitlens', 'u-gitlens', false),
	installed('github.copilot', 'u-copilot', true),
];

suite('applyTemplate', () => {
	let dir: string;
	let dbPath: string;
	let store: ApplicationStore;
	let workspace: WorkspaceEntry;

	// A state.vscdb as VS Code creates it, already holding some workspace choices.
	function createDb(rows: Record<string, unknown>): void {
		const db = new DatabaseSync(dbPath);
		db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
		for (const [key, value] of Object.entries(rows)) {
			db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(key, JSON.stringify(value));
		}
		db.close();
	}

	function readDb(): Record<string, { type: string; value: string }> {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const rows = db.prepare(`SELECT key, typeof(value) AS type, value FROM ItemTable WHERE key IN (?, ?)`).all(ENABLED, DISABLED);
			return Object.fromEntries(rows.map(r => [String(r.key), { type: String(r.type), value: String(r.value) }]));
		} finally {
			db.close();
		}
	}

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wem-apply-'));
		dbPath = path.join(dir, 'state.vscdb');
		store = new ApplicationStore(vscode.Uri.file(path.join(dir, 'records')));
		workspace = {
			storageId: 'ws1', kind: 'folder', uri: 'file:///tmp/project', fsPath: '/tmp/project', dbPath,
			label: 'project', lastUsed: 0, isCurrent: false,
		};
	});

	teardown(() => {
		store.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test('template states win; unlisted installed extensions keep their global state', () => {
		const desired = computeDesiredStates(template, profileExtensions);
		assert.deepStrictEqual(desired, [
			{ id: 'dbaeumer.vscode-eslint', uuid: 'u-eslint', enabled: true },
			{ id: 'ms-python.python', uuid: 'u-python', enabled: true },
			{ id: 'other.not-installed-here', uuid: '', enabled: false },
			{ id: 'eamodio.gitlens', uuid: 'u-gitlens', enabled: false },
			{ id: 'github.copilot', uuid: 'u-copilot', enabled: true },
		]);
	});

	test('writes VS Code\'s format, keeps unrelated entries and records what was written', async () => {
		createDb({
			[ENABLED]: [{ id: 'someone.unrelated' }],
			[DISABLED]: [{ id: 'ms-python.python', uuid: 'u-python' }],
		});
		const application = await applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store });

		const rows = readDb();
		assert.strictEqual(rows[ENABLED].type, 'text');
		assert.strictEqual(rows[ENABLED].value, JSON.stringify([
			{ id: 'dbaeumer.vscode-eslint', uuid: 'u-eslint' },
			{ id: 'ms-python.python', uuid: 'u-python' },
			{ id: 'github.copilot', uuid: 'u-copilot' },
			{ id: 'someone.unrelated' },
		]));
		assert.strictEqual(rows[DISABLED].value, JSON.stringify([
			{ id: 'other.not-installed-here' },
			{ id: 'eamodio.gitlens', uuid: 'u-gitlens' },
		]));

		assert.deepStrictEqual(await store.get('ws1'), application);
		assert.deepStrictEqual(application.written, {
			enabled: ['dbaeumer.vscode-eslint', 'ms-python.python', 'github.copilot'],
			disabled: ['other.not-installed-here', 'eamodio.gitlens'],
		});
		assert.strictEqual(application.templateUpdatedAt, template.updatedAt);
	});

	test('statuses: up to date, restart pending, template updated or deleted, changed outside', async () => {
		createDb({});
		const application = await applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store });

		assert.deepStrictEqual(applicationStatuses(application, template, dbPath, false), []);
		assert.deepStrictEqual(applicationStatuses(application, template, dbPath, true), ['restartPending']);
		assert.deepStrictEqual(applicationStatuses(application, { ...template, updatedAt: '2026-12-09T00:00:00.000Z' }, dbPath, false), ['templateUpdated']);
		assert.deepStrictEqual(applicationStatuses(application, undefined, dbPath, false), ['templateDeleted']);

		// The user disables ESLint for the workspace in VS Code.
		const db = new DatabaseSync(dbPath);
		db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(DISABLED, JSON.stringify([{ id: 'dbaeumer.vscode-eslint', uuid: 'u-eslint' }]));
		db.close();
		assert.deepStrictEqual(applicationStatuses(application, template, dbPath, false), ['changedOutside']);
	});

	test('applying again replaces the record', async () => {
		createDb({});
		await applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store });
		const other = { ...template, id: 't2', name: 'Other', extensions: [] };
		await applyTemplateToWorkspace({ workspace, template: other, installed: profileExtensions, profileName: 'Work', applications: store });
		const records = await store.list();
		assert.deepStrictEqual(records.map(r => [r.templateId, r.profileName]), [['t2', 'Work']]);
	});

	test('remove forgets the record; with reset, also clears the workspace lists', async () => {
		createDb({});
		await applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store });

		await removeApplication({ workspace, workspaceStorageId: 'ws1', reset: false, applications: store });
		assert.strictEqual(await store.get('ws1'), undefined);
		assert.ok(readDb()[ENABLED], 'lists are kept without reset');

		await applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store });
		await removeApplication({ workspace, workspaceStorageId: 'ws1', reset: true, applications: store });
		assert.deepStrictEqual(readDb(), {});
		assert.strictEqual(await store.get('ws1'), undefined);
	});

	test('a malformed list in the database is not overwritten and nothing is recorded', async () => {
		const db = new DatabaseSync(dbPath);
		db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
		db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(ENABLED, 'not json');
		db.close();
		await assert.rejects(
			applyTemplateToWorkspace({ workspace, template, installed: profileExtensions, profileName: 'Default', applications: store }),
			/not valid JSON/,
		);
		assert.strictEqual(readDb()[ENABLED].value, 'not json');
		assert.deepStrictEqual(await store.list(), []);
	});
});
