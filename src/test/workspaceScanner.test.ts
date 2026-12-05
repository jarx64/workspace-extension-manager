import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { listWorkspaces, storageIdFor } from '../workspaces/workspaceScanner';

suite('workspaceScanner', () => {
	let root: string;
	let storageHome: string;

	// Creates <storageHome>/<id>/ with workspace.json (if given) and state.vscdb (unless told not to).
	function addStorage(id: string, meta: object | undefined, options: { db?: boolean; mtime?: number } = {}): void {
		const dir = path.join(storageHome, id);
		fs.mkdirSync(dir, { recursive: true });
		if (meta) {
			fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(meta));
		}
		if (options.db !== false) {
			const db = path.join(dir, 'state.vscdb');
			fs.writeFileSync(db, '');
			if (options.mtime) {
				fs.utimesSync(db, options.mtime / 1000, options.mtime / 1000);
			}
		}
	}

	const folderUri = (p: string) => pathToFileURL(p).toString();

	setup(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'wem-scan-'));
		storageHome = path.join(root, 'workspaceStorage');
		fs.mkdirSync(storageHome);
	});

	teardown(() => fs.rmSync(root, { recursive: true, force: true }));

	test('keeps existing folders and workspace files, skips everything else', async () => {
		const project = path.join(root, 'project');
		fs.mkdirSync(project);
		const wsFile = path.join(root, 'team.code-workspace');
		fs.writeFileSync(wsFile, '{}');

		addStorage(storageIdFor('folder', project, fs.statSync(project)), { folder: folderUri(project) });
		addStorage(storageIdFor('workspace', wsFile, fs.statSync(wsFile)), { workspace: folderUri(wsFile) });
		addStorage('gone', { folder: folderUri(path.join(root, 'deleted')) });
		addStorage('nometa', undefined);
		addStorage('nodb', { folder: folderUri(project) }, { db: false });
		addStorage('remote', { folder: 'vscode-remote://ssh-remote+box/home/me/app' });
		addStorage('fileasfolder', { folder: folderUri(wsFile) }); // "folder" that is really a file

		const result = await listWorkspaces(storageHome);
		assert.deepStrictEqual(result.map(w => [w.kind, w.label, w.fsPath]).sort(), [
			['folder', 'project', project],
			['workspace', 'team (Workspace)', wsFile],
		]);
	});

	test('of several storage folders for one path, keeps the one VS Code uses now', async () => {
		const project = path.join(root, 'project');
		fs.mkdirSync(project);
		const liveId = storageIdFor('folder', project, fs.statSync(project));
		const now = Date.now();
		addStorage('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { folder: folderUri(project) }, { mtime: now }); // older copy, used more recently
		addStorage(liveId, { folder: folderUri(project) }, { mtime: now - 60_000 });

		const result = await listWorkspaces(storageHome);
		assert.deepStrictEqual(result.map(w => w.storageId), [liveId]);
	});

	test('without a matching ID, keeps the most recently used storage folder', async () => {
		const project = path.join(root, 'project');
		fs.mkdirSync(project);
		const now = Date.now();
		addStorage('old', { folder: folderUri(project) }, { mtime: now - 60_000 });
		addStorage('new', { folder: folderUri(project) }, { mtime: now });

		assert.deepStrictEqual((await listWorkspaces(storageHome)).map(w => w.storageId), ['new']);
	});

	test('current workspace first, then most recently used', async () => {
		const now = Date.now();
		const ids: string[] = [];
		for (const [name, age] of [['a', 3], ['b', 1], ['c', 2]] as const) {
			const dir = path.join(root, name);
			fs.mkdirSync(dir);
			const id = storageIdFor('folder', dir, fs.statSync(dir));
			ids.push(id);
			addStorage(id, { folder: folderUri(dir) }, { mtime: now - age * 60_000 });
		}
		const result = await listWorkspaces(storageHome, ids[0]);
		assert.deepStrictEqual(result.map(w => w.label), ['a', 'b', 'c']);
		assert.deepStrictEqual(result.map(w => w.isCurrent), [true, false, false]);
	});

	test('a missing workspaceStorage folder means no workspaces', async () => {
		assert.deepStrictEqual(await listWorkspaces(path.join(root, 'nope')), []);
	});
});
