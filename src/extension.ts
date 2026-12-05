// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The editor panel showing the state.vscdb records; reused if the command runs again.
let statePanel: vscode.WebviewPanel | undefined;

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {

	// Use the console to output diagnostic information (console.log) and errors (console.error)
	// This line of code will only be executed once when your extension is activated
	console.log('Congratulations, your extension "workspace-extension-manager" is now active!');

	// context.storageUri = .../User/workspaceStorage/<workspace-hash>/<publisher>.<extension-name>
	// Its parent is this workspace's storage directory. It is undefined when no folder/workspace is open.
	const workspaceStorageDir = getWorkspaceStorageDir(context);
	if (workspaceStorageDir) {
		console.log(`Workspace storage directory: ${workspaceStorageDir.fsPath}`);
	} else {
		console.log('Workspace storage directory: none (no folder or workspace is open)');
	}

	// The command has been defined in the package.json file
	// Now provide the implementation of the command with registerCommand
	// The commandId parameter must match the command field in package.json
	const disposable = vscode.commands.registerCommand('workspace-extension-manager.helloWorld', async () => {
		// The code you place here will be executed every time your command is executed
		// Display a message box to the user
		vscode.window.showInformationMessage('Hello World from Workspace Exxxxtension Manager!');
		await showStatePanel(context);
	});

	context.subscriptions.push(disposable);
}

// ---------------------------------------------------------------------------
// Locations (all derived from VS Code, so they work on Linux, macOS and Windows,
// and for Insiders, VSCodium, --user-data-dir and --extensions-dir)
// ---------------------------------------------------------------------------

function getWorkspaceStorageDir(context: vscode.ExtensionContext): vscode.Uri | undefined {
	if (!context.storageUri) {
		return undefined;
	}
	return vscode.Uri.joinPath(context.storageUri, '..');
}

// context.globalStorageUri = .../User/globalStorage/<publisher>.<extension-name>
//   Linux:   ~/.config/Code/User/globalStorage
//   macOS:   ~/Library/Application Support/Code/User/globalStorage
//   Windows: %APPDATA%\Code\User\globalStorage
function getGlobalStateDbPath(context: vscode.ExtensionContext): string {
	return vscode.Uri.joinPath(context.globalStorageUri, '..', 'state.vscdb').fsPath;
}

// There is no API for the extensions folder, so use the folder that installed
// (non-built-in) extensions are loaded from. Falls back to <home>/<dataFolderName>/extensions,
// e.g. ~/.vscode/extensions, ~/.vscode-insiders/extensions, ~/.vscode-oss/extensions.
async function findExtensionsDir(context: vscode.ExtensionContext): Promise<vscode.Uri> {
	const counts = new Map<string, { uri: vscode.Uri; count: number }>();
	for (const ext of vscode.extensions.all) {
		// Skip built-ins and this extension (under F5 it is loaded from the project folder).
		if (ext.packageJSON?.isBuiltin || ext.id === context.extension.id || ext.extensionUri.scheme !== 'file') {
			continue;
		}
		const parent = vscode.Uri.joinPath(ext.extensionUri, '..');
		const entry = counts.get(parent.toString()) ?? { uri: parent, count: 0 };
		entry.count++;
		counts.set(parent.toString(), entry);
	}
	const candidates = [...counts.values()].sort((a, b) => b.count - a.count).map(c => c.uri);
	for (const dir of candidates) {
		if (await exists(vscode.Uri.joinPath(dir, 'extensions.json'))) {
			return dir;
		}
	}
	return vscode.Uri.file(path.join(os.homedir(), await getDataFolderName(), 'extensions'));
}

// product.json's dataFolderName: ".vscode" for VS Code, ".vscode-insiders", ".vscode-oss" for VSCodium, ...
async function getDataFolderName(): Promise<string> {
	try {
		const product = await readJson(vscode.Uri.file(path.join(vscode.env.appRoot, 'product.json')));
		const name = (product as { dataFolderName?: unknown })?.dataFolderName;
		if (typeof name === 'string' && name) {
			return name;
		}
	} catch {
		// fall through to the default
	}
	return '.vscode';
}

// ---------------------------------------------------------------------------
// Reading data
// ---------------------------------------------------------------------------

// Per-workspace extension enablement, as stored by VS Code.
const ENABLED_KEY = 'extensionsIdentifiers/enabled';
const DISABLED_KEY = 'extensionsIdentifiers/disabled';
const EXTENSION_STATE_KEYS = [DISABLED_KEY, ENABLED_KEY];

interface StateRow {
	key: string;
	value: string;
}

interface ExtensionEntry {
	id: string;
	uuid: string;
}

// Reads rows of a state.vscdb (table ItemTable: key TEXT, value BLOB).
function readStateDb(dbPath: string, keys: string[]): StateRow[] {
	// Read-only, so we never lock or modify the file VS Code is using.
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const placeholders = keys.map(() => '?').join(', ');
		const rows = db
			.prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders}) ORDER BY key`)
			.all(...keys);
		return rows.map(row => ({
			key: String(row.key),
			value: row.value instanceof Uint8Array
				? Buffer.from(row.value).toString('utf8')
				: String(row.value),
		}));
	} finally {
		db.close();
	}
}

// A value is a JSON array of { id, uuid }; anything else is shown as-is in a single row.
function parseEntries(value: string): ExtensionEntry[] {
	let entries: unknown;
	try {
		entries = JSON.parse(value);
	} catch {
		entries = undefined;
	}
	if (!Array.isArray(entries)) {
		return [{ id: value, uuid: '' }];
	}
	return entries.map(entry => {
		const e = (entry ?? {}) as { id?: unknown; uuid?: unknown };
		return { id: String(e.id ?? ''), uuid: String(e.uuid ?? '') };
	});
}

type WorkspaceSection =
	| { kind: 'noWorkspace' }
	| { kind: 'error'; dbPath: string; message: string }
	| { kind: 'rows'; dbPath: string; rows: StateRow[] };

function loadWorkspaceSection(context: vscode.ExtensionContext): WorkspaceSection {
	const workspaceStorageDir = getWorkspaceStorageDir(context);
	if (!workspaceStorageDir) {
		console.log('Workspace storage directory: none (no folder or workspace is open)');
		return { kind: 'noWorkspace' };
	}
	console.log(`Workspace storage directory: ${workspaceStorageDir.fsPath}`);
	const dbPath = vscode.Uri.joinPath(workspaceStorageDir, 'state.vscdb').fsPath;
	try {
		const rows = readStateDb(dbPath, EXTENSION_STATE_KEYS);
		console.log(`state.vscdb: ${dbPath} (${rows.length} rows)`);
		for (const row of rows) {
			console.log(`${row.key} = ${row.value}`);
		}
		return { kind: 'rows', dbPath, rows };
	} catch (err) {
		console.error(`Failed to read ${dbPath}:`, err);
		return { kind: 'error', dbPath, message: errorMessage(err) };
	}
}

interface InstalledExtension {
	id: string;
	uuid: string;
	displayName: string;
	icon?: vscode.Uri;
	// Listed in extensions.json but its folder / package.json is gone (VS Code shows such entries as invalid).
	manifestMissing?: boolean;
	version: string;
	enabled: boolean;
}

type InstalledSection =
	| { kind: 'error'; profileName?: string; extensionsJsonPath?: string; globalDbPath?: string; message: string }
	| { kind: 'ok'; profileName: string; extensionsJsonPath: string; globalDbPath: string; extensions: InstalledExtension[]; resourceRoots: vscode.Uri[] };

// The folder an extensions.json entry is installed in: relativeLocation is relative to the
// extensions folder; location is a serialized URI ({ scheme, path, ... }).
function extensionFolder(entry: { relativeLocation?: unknown; location?: unknown }, extensionsDir: vscode.Uri): vscode.Uri | undefined {
	if (typeof entry.relativeLocation === 'string' && entry.relativeLocation) {
		return vscode.Uri.joinPath(extensionsDir, entry.relativeLocation);
	}
	const location = entry.location as { scheme?: unknown; path?: unknown } | string | undefined;
	if (typeof location === 'string') {
		try {
			return vscode.Uri.parse(location, true);
		} catch {
			return undefined;
		}
	}
	if (location && typeof location.path === 'string') {
		return vscode.Uri.from({ scheme: typeof location.scheme === 'string' ? location.scheme : 'file', path: location.path });
	}
	return undefined;
}

interface ManifestInfo {
	displayName: string;
	icon?: vscode.Uri;
}

// displayName and icon from the extension's own package.json. A displayName like "%extension.title%"
// is a placeholder resolved from package.nls.<language>.json, falling back to package.nls.json.
async function readManifestInfo(folder: vscode.Uri): Promise<ManifestInfo | undefined> {
	let manifest: { displayName?: unknown; name?: unknown; icon?: unknown };
	try {
		manifest = ((await readJson(vscode.Uri.joinPath(folder, 'package.json'))) ?? {}) as typeof manifest;
	} catch {
		return undefined;
	}
	let displayName = typeof manifest.displayName === 'string' ? manifest.displayName.trim() : '';
	const placeholder = /^%(.+)%$/.exec(displayName);
	if (placeholder) {
		displayName = (await readNlsString(folder, placeholder[1])) ?? '';
	}
	if (!displayName && typeof manifest.name === 'string') {
		displayName = manifest.name;
	}
	const icon = typeof manifest.icon === 'string' && manifest.icon ? vscode.Uri.joinPath(folder, manifest.icon) : undefined;
	return { displayName, icon: icon && (await exists(icon)) ? icon : undefined };
}

async function readNlsString(folder: vscode.Uri, key: string): Promise<string | undefined> {
	const language = vscode.env.language.toLowerCase();
	const files = language && language !== 'en' ? [`package.nls.${language}.json`, 'package.nls.json'] : ['package.nls.json'];
	for (const file of files) {
		try {
			const value = ((await readJson(vscode.Uri.joinPath(folder, file))) as Record<string, unknown> | undefined)?.[key];
			// Either "text" or { "message": "text", "comment": [...] }.
			if (typeof value === 'string') {
				return value;
			}
			const message = (value as { message?: unknown } | undefined)?.message;
			if (typeof message === 'string') {
				return message;
			}
		} catch {
			// missing or unreadable file: try the next one
		}
	}
	return undefined;
}

interface ProfileExtensions {
	profileName: string;
	extensionsJson: vscode.Uri;
	isDefaultList: boolean;
}

// The extensions.json of the profile this window uses. There is no API for the current
// profile, so it is derived from context.globalStorageUri (= <profile>/globalStorage/<extension>):
//   Default profile:       <User>/globalStorage/...         -> <extensionsDir>/extensions.json
//   Other profile <id>:    <User>/profiles/<id>/globalStorage/... -> <User>/profiles/<id>/extensions.json,
//                          unless the profile uses the Default profile's extensions.
// The profile list (names, "use Default" flags) is the userDataProfiles key of
// <User>/globalStorage/storage.json.
// Limitation: a profile that shares the Default profile's UI state also shares its globalStorageUri,
// so it cannot be told apart from Default and gets the Default profile's list.
async function resolveProfileExtensions(context: vscode.ExtensionContext, extensionsDir: vscode.Uri): Promise<ProfileExtensions> {
	const defaultList: ProfileExtensions = {
		profileName: 'Default',
		extensionsJson: vscode.Uri.joinPath(extensionsDir, 'extensions.json'),
		isDefaultList: true,
	};
	const profileHome = vscode.Uri.joinPath(context.globalStorageUri, '..', '..');
	const profilesHome = vscode.Uri.joinPath(profileHome, '..');
	if (path.posix.basename(profilesHome.path) !== 'profiles') {
		return defaultList;
	}

	const profileId = path.posix.basename(profileHome.path);
	let stored: { name?: unknown; useDefaultFlags?: { extensions?: unknown } } | undefined;
	try {
		const state = (await readJson(vscode.Uri.joinPath(profilesHome, '..', 'globalStorage', 'storage.json'))) as { userDataProfiles?: unknown };
		const profiles = Array.isArray(state?.userDataProfiles) ? state.userDataProfiles : [];
		stored = profiles.find(p => {
			// location is stored relative to <User>/profiles (normally just the id), or as a URI.
			const location = (p ?? {}).location;
			const locationPath = typeof location === 'string' ? location : typeof location?.path === 'string' ? location.path : '';
			return path.posix.basename(locationPath) === profileId;
		});
	} catch (err) {
		console.error('Failed to read the profile list from storage.json:', err);
	}
	const name = typeof stored?.name === 'string' ? stored.name : profileId;

	if (stored?.useDefaultFlags?.extensions === true) {
		return { ...defaultList, profileName: `${name} (uses the Default profile's extensions)` };
	}
	return { profileName: name, extensionsJson: vscode.Uri.joinPath(profileHome, 'extensions.json'), isDefaultList: false };
}

// All extensions installed in the current profile (its extensions.json), marked enabled/disabled
// by the profile's global (all workspaces) disabled list in <profile>/globalStorage/state.vscdb.
async function loadInstalledSection(context: vscode.ExtensionContext): Promise<InstalledSection> {
	let profileName: string | undefined;
	let extensionsJsonPath: string | undefined;
	let globalDbPath: string | undefined;
	try {
		const extensionsDir = await findExtensionsDir(context);
		const profile = await resolveProfileExtensions(context, extensionsDir);
		profileName = profile.profileName;
		extensionsJsonPath = profile.extensionsJson.fsPath;
		globalDbPath = getGlobalStateDbPath(context);
		console.log(`Profile: ${profileName}`);
		console.log(`Extensions manifest: ${extensionsJsonPath}`);
		console.log(`Global state DB: ${globalDbPath}`);

		// A profile that has never had an extension installed has no extensions.json yet.
		const manifest = !profile.isDefaultList && !(await exists(profile.extensionsJson))
			? []
			: await readJson(profile.extensionsJson);
		if (!Array.isArray(manifest)) {
			throw new Error('extensions.json is not a JSON array');
		}

		// Folders listed in .obsolete were uninstalled or replaced and are waiting to be deleted.
		let obsolete: Record<string, unknown> = {};
		const obsoleteUri = vscode.Uri.joinPath(extensionsDir, '.obsolete');
		if (await exists(obsoleteUri)) {
			obsolete = ((await readJson(obsoleteUri)) ?? {}) as Record<string, unknown>;
		}

		// A new profile may not have its state.vscdb yet, which means nothing is disabled.
		const disabledRow = fs.existsSync(globalDbPath) ? readStateDb(globalDbPath, [DISABLED_KEY])[0] : undefined;
		const disabled = disabledRow ? parseEntries(disabledRow.value) : [];
		const disabledIds = new Set(disabled.map(e => e.id.toLowerCase()));
		const disabledUuids = new Set(disabled.map(e => e.uuid).filter(Boolean));

		const byId = new Map<string, InstalledExtension>();
		const folders = new Map<string, vscode.Uri>();
		for (const item of manifest) {
			const entry = (item ?? {}) as {
				identifier?: { id?: unknown; uuid?: unknown };
				version?: unknown;
				relativeLocation?: unknown;
				location?: unknown;
			};
			const id = typeof entry.identifier?.id === 'string' ? entry.identifier.id : '';
			if (!id || (typeof entry.relativeLocation === 'string' && obsolete[entry.relativeLocation])) {
				continue;
			}
			const uuid = typeof entry.identifier?.uuid === 'string' ? entry.identifier.uuid : '';
			const isDisabled = disabledIds.has(id.toLowerCase()) || (uuid !== '' && disabledUuids.has(uuid));
			byId.set(id.toLowerCase(), { id, uuid, displayName: id, version: String(entry.version ?? ''), enabled: !isDisabled });
			const folder = extensionFolder(entry, extensionsDir);
			if (folder) {
				folders.set(id.toLowerCase(), folder);
			} else {
				folders.delete(id.toLowerCase());
			}
		}

		// Name and icon from each extension's package.json, read in parallel.
		await Promise.all([...byId].map(async ([key, ext]) => {
			const folder = folders.get(key);
			const info = folder ? await readManifestInfo(folder) : undefined;
			if (info) {
				ext.displayName = info.displayName || ext.id;
				ext.icon = info.icon;
			} else {
				ext.manifestMissing = true;
			}
		}));
		// The webview may only load icons from these folders.
		const resourceRoots = [...byId].filter(([, ext]) => ext.icon).map(([key]) => folders.get(key)!);

		const extensions = [...byId.values()].sort((a, b) =>
			a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
		console.log(`Installed extensions: ${extensions.length} (${extensions.filter(e => !e.enabled).length} disabled globally)`);
		return { kind: 'ok', profileName, extensionsJsonPath, globalDbPath, extensions, resourceRoots };
	} catch (err) {
		console.error('Failed to load installed extensions:', err);
		return { kind: 'error', profileName, extensionsJsonPath, globalDbPath, message: errorMessage(err) };
	}
}

// ---------------------------------------------------------------------------
// Writing data
// ---------------------------------------------------------------------------

// The state Sync writes for one installed extension.
interface DesiredState {
	id: string;
	uuid: string;
	enabled: boolean;
}

// Same rule as VS Code's areSameExtensions(): equal UUIDs, or IDs equal ignoring case.
function isSameExtension(entry: unknown, ext: { id: string; uuid: string }): boolean {
	const e = (entry ?? {}) as { id?: unknown; uuid?: unknown };
	if (ext.uuid && typeof e.uuid === 'string' && e.uuid === ext.uuid) {
		return true;
	}
	return typeof e.id === 'string' && e.id.toLowerCase() === ext.id.toLowerCase();
}

// Parses a stored identifier list strictly. Entries are kept as the raw objects so the
// ones we don't touch are written back exactly as they were.
function parseIdentifierList(key: string, value: string | undefined): unknown[] {
	if (value === undefined) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error(`${key} is not valid JSON; refusing to overwrite it`);
	}
	if (!Array.isArray(parsed)) {
		throw new Error(`${key} is not a JSON array; refusing to overwrite it`);
	}
	return parsed;
}

// Writes a list the way VS Code's extension enablement StorageManager does:
// compact JSON text of [{ id, uuid }], and the key is removed when the list is empty.
function writeIdentifierList(db: DatabaseSync, key: string, list: unknown[]): void {
	if (list.length === 0) {
		db.prepare('DELETE FROM ItemTable WHERE key = ?').run(key);
	} else {
		db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(key, JSON.stringify(list));
	}
}

// Writes the full state to this workspace's state.vscdb: every installed extension goes into
// extensionsIdentifiers/enabled or extensionsIdentifiers/disabled (never both), in table order.
// Entries for extensions that are not installed are kept in whichever list they were in.
function writeWorkspaceEnablement(dbPath: string, extensions: DesiredState[]): void {
	if (!fs.existsSync(dbPath)) {
		throw new Error(`${dbPath} does not exist`);
	}
	const db = new DatabaseSync(dbPath);
	try {
		// VS Code has this file open too; wait for its write lock instead of failing at once.
		db.exec('PRAGMA busy_timeout = 5000');
		db.exec('BEGIN IMMEDIATE');
		try {
			const read = (key: string) => {
				const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
				if (!row) {
					return undefined;
				}
				return row.value instanceof Uint8Array ? Buffer.from(row.value).toString('utf8') : String(row.value);
			};
			// Parsed even though they are rebuilt, so a malformed value aborts instead of being lost.
			const oldEnabled = parseIdentifierList(ENABLED_KEY, read(ENABLED_KEY));
			const oldDisabled = parseIdentifierList(DISABLED_KEY, read(DISABLED_KEY));
			const notInstalled = (entry: unknown) => !extensions.some(ext => isSameExtension(entry, ext));

			const enabled: unknown[] = [];
			const disabled: unknown[] = [];
			for (const ext of extensions) {
				// VS Code stores lower-case IDs; a missing UUID is left out, as JSON.stringify does there.
				const entry = ext.uuid ? { id: ext.id.toLowerCase(), uuid: ext.uuid } : { id: ext.id.toLowerCase() };
				(ext.enabled ? enabled : disabled).push(entry);
			}
			enabled.push(...oldEnabled.filter(notInstalled));
			disabled.push(...oldDisabled.filter(notInstalled));

			writeIdentifierList(db, ENABLED_KEY, enabled);
			writeIdentifierList(db, DISABLED_KEY, disabled);
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	} finally {
		db.close();
	}
}

// Handles the webview's Sync. Every installed extension gets its global status, flipped if the
// user clicked its Enable/Disable button, and the whole state is written. IDs and UUIDs come
// from extensions.json, not from the webview.
async function syncWorkspaceEnablement(context: vscode.ExtensionContext, requested: unknown): Promise<Notice> {
	const workspace = loadWorkspaceSection(context);
	if (workspace.kind !== 'rows') {
		return { kind: 'error', text: 'Sync failed: this workspace\'s state.vscdb could not be read.' };
	}
	const installed = await loadInstalledSection(context);
	if (installed.kind !== 'ok') {
		return { kind: 'error', text: `Sync failed: ${installed.message}` };
	}
	const actions = new Map<string, 'enable' | 'disable'>();
	for (const item of Array.isArray(requested) ? requested : []) {
		const { id, action } = (item ?? {}) as { id?: unknown; action?: unknown };
		if (typeof id === 'string' && (action === 'enable' || action === 'disable')) {
			actions.set(id.toLowerCase(), action);
		}
	}
	const desired: DesiredState[] = installed.extensions.map(ext => {
		const action = actions.get(ext.id.toLowerCase());
		return { id: ext.id, uuid: ext.uuid, enabled: action ? action === 'enable' : ext.enabled };
	});
	if (desired.length === 0) {
		return { kind: 'error', text: 'Nothing to sync: no installed extensions found.' };
	}
	try {
		writeWorkspaceEnablement(workspace.dbPath, desired);
	} catch (err) {
		console.error(`Failed to write ${workspace.dbPath}:`, err);
		return { kind: 'error', text: `Sync failed: ${errorMessage(err)}` };
	}
	const enabledCount = desired.filter(d => d.enabled).length;
	const summary = `Synced all ${desired.length} extensions to this workspace (${actions.size} changed by you): ${enabledCount} enabled, ${desired.length - enabledCount} disabled.`;
	console.log(summary);
	return {
		kind: 'info',
		text: `${summary} VS Code keeps this workspace's state in memory until it quits, so quit VS Code (all windows) and start it again for the change to take effect.`,
	};
}

async function exists(uri: vscode.Uri): Promise<boolean> {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

async function readJson(uri: vscode.Uri): Promise<unknown> {
	const bytes = await vscode.workspace.fs.readFile(uri);
	// Some extensions ship package.json / package.nls.json with a byte order mark.
	return JSON.parse(new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, ''));
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

interface Notice {
	kind: 'info' | 'error';
	text: string;
}

interface PanelContent {
	workspace: WorkspaceSection;
	installed: InstalledSection;
	notice?: Notice;
}

async function showStatePanel(context: vscode.ExtensionContext, notice?: Notice) {
	if (statePanel) {
		statePanel.reveal(vscode.ViewColumn.Active);
	} else {
		const panel = vscode.window.createWebviewPanel(
			'workspaceExtensionManager.state',
			'Workspace Extension State',
			vscode.ViewColumn.Active,
			{ enableScripts: true },
		);
		statePanel = panel;
		panel.onDidDispose(() => {
			statePanel = undefined;
		}, undefined, context.subscriptions);
		panel.webview.onDidReceiveMessage(async (message: { type?: unknown; changes?: unknown }) => {
			if (message?.type !== 'sync') {
				return;
			}
			const result = await syncWorkspaceEnablement(context, message.changes);
			if (result.kind === 'error') {
				vscode.window.showErrorMessage(result.text);
			} else {
				// Not awaited: the panel refreshes now, VS Code quits only if the user asks.
				// A window reload is not enough: the main process caches workspace storage until the app quits.
				const quit = 'Quit VS Code';
				vscode.window.showInformationMessage(result.text, quit).then(choice => {
					if (choice === quit) {
						vscode.commands.executeCommand('workbench.action.quit');
					}
				});
			}
			// Re-read everything so the tables show what is now in the database.
			await showStatePanel(context, result);
		}, undefined, context.subscriptions);
	}
	const workspace = loadWorkspaceSection(context);
	const installed = await loadInstalledSection(context);
	if (statePanel) {
		// Icons are loaded from the extensions' own folders, so those must be allowed.
		statePanel.webview.options = {
			enableScripts: true,
			localResourceRoots: installed.kind === 'ok' ? installed.resourceRoots : [],
		};
		statePanel.webview.html = renderStateHtml(statePanel.webview, { workspace, installed, notice });
	}
}

// One table per key, in this order.
const STATE_TABLES = [
	{ key: 'extensionsIdentifiers/enabled', title: 'Enabled for this workspace' },
	{ key: 'extensionsIdentifiers/disabled', title: 'Disabled for this workspace' },
];

function renderEntriesTable(title: string, key: string, row: StateRow | undefined): string {
	const entries = row ? parseEntries(row.value) : [];
	const heading = `<h2>${escapeHtml(title)} <span class="count">(${entries.length})</span></h2>
<p class="note"><code>${escapeHtml(key)}</code></p>`;
	if (entries.length === 0) {
		return `${heading}
<p class="note">${row ? 'The list is empty.' : 'No record for this key in the database.'}</p>`;
	}
	return `${heading}
<table>
<thead><tr><th>#</th><th>Extension ID</th><th>UUID</th></tr></thead>
<tbody>
${entries.map((e, i) => `<tr><td class="num">${i + 1}</td><td>${escapeHtml(e.id)}</td><td class="uuid">${escapeHtml(e.uuid)}</td></tr>`).join('\n')}
</tbody>
</table>`;
}

function renderWorkspaceSection(section: WorkspaceSection): string {
	if (section.kind === 'noWorkspace') {
		return '<p class="note">No folder or workspace is open, so there is no workspace storage to read.</p>';
	}
	if (section.kind === 'error') {
		return `<p class="path">${escapeHtml(section.dbPath)}</p>
<p class="error">Failed to read the database: ${escapeHtml(section.message)}</p>`;
	}
	const tables = STATE_TABLES
		.map(t => renderEntriesTable(t.title, t.key, section.rows.find(r => r.key === t.key)))
		.join('\n');
	return `<p class="path">${escapeHtml(section.dbPath)}</p>
${tables}`;
}

function renderExtensionCell(webview: vscode.Webview, ext: InstalledExtension): string {
	const icon = ext.icon
		? `<img class="ext-icon" src="${escapeHtml(webview.asWebviewUri(ext.icon).toString())}" alt="">`
		: `<span class="ext-icon placeholder" aria-hidden="true">${escapeHtml((ext.displayName.trim()[0] ?? '?').toUpperCase())}</span>`;
	return `<div class="ext">${icon}<div class="ext-text"><div class="ext-name">${escapeHtml(ext.displayName)}</div><div class="ext-id">${escapeHtml(ext.id)}</div>${ext.manifestMissing
		? '<div class="ext-missing">Files not found: listed in extensions.json, but its folder or package.json is missing</div>'
		: ''}</div></div>`;
}

function renderInstalledSection(webview: vscode.Webview, section: InstalledSection, canSync: boolean): string {
	const paths = [
		section.profileName && `<p class="path">Profile: ${escapeHtml(section.profileName)}</p>`,
		section.extensionsJsonPath && `<p class="path">Installed: ${escapeHtml(section.extensionsJsonPath)}</p>`,
		section.globalDbPath && `<p class="path">Disabled list: ${escapeHtml(section.globalDbPath)} <code>${escapeHtml(DISABLED_KEY)}</code></p>`,
	].filter(Boolean).join('\n');

	if (section.kind === 'error') {
		return `<h2>All installed extensions</h2>
${paths}
<p class="error">Failed to load installed extensions: ${escapeHtml(section.message)}</p>`;
	}

	const disabledCount = section.extensions.filter(e => !e.enabled).length;
	const heading = `<h2>All installed extensions <span class="count">(${section.extensions.length} — ${section.extensions.length - disabledCount} enabled, ${disabledCount} disabled)</span></h2>
${paths}`;
	if (section.extensions.length === 0) {
		return `${heading}
<p class="note">No installed extensions found.</p>`;
	}
	const syncBar = `<div class="sync-bar">
<button id="sync" data-available="${canSync}" ${canSync ? '' : 'disabled'}>Sync</button>
<span id="pending-summary" class="note">${canSync
		? 'No pending changes.'
		: 'Sync is unavailable: no workspace is open or its state.vscdb could not be read.'}</span>
</div>
${canSync ? '<p class="note">Sync writes every extension below into this workspace\'s enabled or disabled list, replacing the current lists.</p>' : ''}`;
	return `${heading}
${syncBar}
<table>
<thead><tr><th>#</th><th>Status</th><th>Extension</th><th>Version</th><th>Action</th></tr></thead>
<tbody>
${section.extensions.map((e, i) => `<tr><td class="num">${i + 1}</td><td>${e.enabled
		? '<span class="badge on">✓ Enabled Globally</span>'
		: '<span class="badge off">✕ Disabled Globally</span>'}</td><td>${renderExtensionCell(webview, e)}</td><td class="mono">${escapeHtml(e.version)}</td><td class="action"><button class="toggle" data-id="${escapeHtml(e.id)}" data-global="${e.enabled ? 'enabled' : 'disabled'}" ${canSync ? '' : 'disabled'}>${e.enabled ? 'Disable' : 'Enable'}</button><span class="pending"></span></td></tr>`).join('\n')}
</tbody>
</table>`;
}

// Runs in the webview. Clicks only record pending changes; nothing is written until Sync.
const WEBVIEW_SCRIPT = `
(function () {
	const vscode = acquireVsCodeApi();
	const pending = new Map(); // extension id -> 'enable' | 'disable'
	const syncButton = document.getElementById('sync');
	const summary = document.getElementById('pending-summary');
	if (!syncButton) {
		return;
	}
	const canSync = syncButton.dataset.available === 'true';

	function renderRow(button) {
		const action = pending.get(button.dataset.id);
		const enabledNow = action ? action === 'enable' : button.dataset.global === 'enabled';
		button.textContent = enabledNow ? 'Disable' : 'Enable';
		const row = button.closest('tr');
		row.classList.toggle('changed', Boolean(action));
		row.querySelector('.pending').textContent = action === 'enable'
			? 'Will be enabled for this workspace'
			: action === 'disable' ? 'Will be disabled for this workspace' : '';
	}

	function renderSummary() {
		if (!canSync) {
			return;
		}
		summary.textContent = pending.size === 0
			? 'No pending changes.'
			: pending.size + ' pending change' + (pending.size === 1 ? '' : 's') + '.';
	}

	for (const button of document.querySelectorAll('button.toggle')) {
		button.addEventListener('click', () => {
			const id = button.dataset.id;
			if (pending.has(id)) {
				pending.delete(id); // clicking again undoes the change
			} else {
				pending.set(id, button.dataset.global === 'enabled' ? 'disable' : 'enable');
			}
			renderRow(button);
			renderSummary();
		});
	}

	syncButton.addEventListener('click', () => {
		syncButton.disabled = true;
		summary.textContent = 'Syncing…';
		vscode.postMessage({ type: 'sync', changes: [...pending].map(([id, action]) => ({ id, action })) });
	});
})();
`;

function renderStateHtml(webview: vscode.Webview, content: PanelContent): string {
	const nonce = crypto.randomBytes(16).toString('base64');
	const canSync = content.workspace.kind === 'rows';
	const notice = content.notice
		? `<p class="notice ${content.notice.kind}">${escapeHtml(content.notice.text)}</p>`
		: '';
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Workspace Extension State</title>
<style>
	body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 20px 20px; }
	h1 { font-size: 1.4em; font-weight: 600; }
	h2 { font-size: 1.15em; font-weight: 600; margin: 28px 0 0; }
	h2 + .note, h2 + .path { margin-top: 4px; }
	section + section { margin-top: 36px; border-top: 1px solid var(--vscode-panel-border); }
	.count { color: var(--vscode-descriptionForeground); font-weight: normal; }
	.path { color: var(--vscode-descriptionForeground); word-break: break-all; margin: 2px 0; }
	.note { color: var(--vscode-descriptionForeground); }
	.error { color: var(--vscode-errorForeground); }
	code, .mono { font-family: var(--vscode-editor-font-family); }
	table { border-collapse: collapse; width: 100%; margin-top: 12px; }
	th, td { text-align: left; padding: 4px 10px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
	th { position: sticky; top: 0; background: var(--vscode-editor-background); font-weight: 600; }
	tbody tr:hover { background: var(--vscode-list-hoverBackground); }
	td.num { color: var(--vscode-descriptionForeground); text-align: right; width: 1%; }
	td.uuid { font-family: var(--vscode-editor-font-family); color: var(--vscode-descriptionForeground); }
	td { word-break: break-all; }
	.badge { white-space: nowrap; font-weight: 600; }
	.badge.on { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
	.badge.off { color: var(--vscode-errorForeground); }
	button { font-family: inherit; font-size: inherit; padding: 3px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer;
		color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
	button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
	button:disabled { opacity: 0.5; cursor: default; }
	#sync { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
	#sync:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
	.sync-bar { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
	td { vertical-align: middle; }
	.ext { display: flex; align-items: center; gap: 10px; min-width: 0; }
	.ext-icon { width: 32px; height: 32px; flex: none; object-fit: contain; border-radius: 4px; }
	.ext-icon.placeholder { display: inline-flex; align-items: center; justify-content: center; font-weight: 600; font-size: 1.1em;
		color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
	.ext-text { min-width: 0; }
	.ext-name { font-weight: 600; word-break: normal; overflow-wrap: anywhere; }
	.ext-id { font-family: var(--vscode-editor-font-family); font-size: 0.9em; color: var(--vscode-descriptionForeground); }
	.ext-missing { font-size: 0.9em; color: var(--vscode-editorWarning-foreground); }
	td.action { white-space: nowrap; word-break: normal; }
	td.action button { min-width: 72px; }
	.pending { margin-left: 8px; color: var(--vscode-editorWarning-foreground); }
	tr.changed { background: var(--vscode-diffEditor-insertedLineBackground, var(--vscode-list-inactiveSelectionBackground)); }
	.notice { padding: 8px 12px; border-left: 3px solid; }
	.notice.info { border-color: var(--vscode-notificationsInfoIcon-foreground); background: var(--vscode-textBlockQuote-background); }
	.notice.error { border-color: var(--vscode-errorForeground); color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); }
</style>
</head>
<body>
<h1>Workspace Extension State</h1>
${notice}
<section>
${renderWorkspaceSection(content.workspace)}
</section>
<section>
${renderInstalledSection(webview, content.installed, canSync)}
</section>
<script nonce="${nonce}">${WEBVIEW_SCRIPT}</script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

// This method is called when your extension is deactivated
export function deactivate() {}
