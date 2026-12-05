// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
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
		const workspace = loadWorkspaceSection(context);
		const installed = await loadInstalledSection(context);
		showStatePanel({ workspace, installed });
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
const EXTENSION_STATE_KEYS = ['extensionsIdentifiers/disabled', 'extensionsIdentifiers/enabled'];
const DISABLED_KEY = 'extensionsIdentifiers/disabled';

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
	version: string;
	enabled: boolean;
}

type InstalledSection =
	| { kind: 'error'; extensionsJsonPath?: string; globalDbPath?: string; message: string }
	| { kind: 'ok'; extensionsJsonPath: string; globalDbPath: string; extensions: InstalledExtension[] };

// All installed extensions from <extensionsDir>/extensions.json, marked enabled/disabled
// by the global (all workspaces) disabled list in User/globalStorage/state.vscdb.
async function loadInstalledSection(context: vscode.ExtensionContext): Promise<InstalledSection> {
	let extensionsJsonPath: string | undefined;
	let globalDbPath: string | undefined;
	try {
		const extensionsDir = await findExtensionsDir(context);
		const extensionsJson = vscode.Uri.joinPath(extensionsDir, 'extensions.json');
		extensionsJsonPath = extensionsJson.fsPath;
		globalDbPath = getGlobalStateDbPath(context);
		console.log(`Extensions manifest: ${extensionsJsonPath}`);
		console.log(`Global state DB: ${globalDbPath}`);

		const manifest = await readJson(extensionsJson);
		if (!Array.isArray(manifest)) {
			throw new Error('extensions.json is not a JSON array');
		}

		// Folders listed in .obsolete were uninstalled or replaced and are waiting to be deleted.
		let obsolete: Record<string, unknown> = {};
		const obsoleteUri = vscode.Uri.joinPath(extensionsDir, '.obsolete');
		if (await exists(obsoleteUri)) {
			obsolete = ((await readJson(obsoleteUri)) ?? {}) as Record<string, unknown>;
		}

		const disabledRow = readStateDb(globalDbPath, [DISABLED_KEY])[0];
		const disabled = disabledRow ? parseEntries(disabledRow.value) : [];
		const disabledIds = new Set(disabled.map(e => e.id.toLowerCase()));
		const disabledUuids = new Set(disabled.map(e => e.uuid).filter(Boolean));

		const byId = new Map<string, InstalledExtension>();
		for (const item of manifest) {
			const entry = (item ?? {}) as {
				identifier?: { id?: unknown; uuid?: unknown };
				version?: unknown;
				relativeLocation?: unknown;
			};
			const id = typeof entry.identifier?.id === 'string' ? entry.identifier.id : '';
			if (!id || (typeof entry.relativeLocation === 'string' && obsolete[entry.relativeLocation])) {
				continue;
			}
			const uuid = typeof entry.identifier?.uuid === 'string' ? entry.identifier.uuid : '';
			const isDisabled = disabledIds.has(id.toLowerCase()) || (uuid !== '' && disabledUuids.has(uuid));
			byId.set(id.toLowerCase(), { id, version: String(entry.version ?? ''), enabled: !isDisabled });
		}

		const extensions = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
		console.log(`Installed extensions: ${extensions.length} (${extensions.filter(e => !e.enabled).length} disabled globally)`);
		return { kind: 'ok', extensionsJsonPath, globalDbPath, extensions };
	} catch (err) {
		console.error('Failed to load installed extensions:', err);
		return { kind: 'error', extensionsJsonPath, globalDbPath, message: errorMessage(err) };
	}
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
	return JSON.parse(new TextDecoder('utf-8').decode(bytes));
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

interface PanelContent {
	workspace: WorkspaceSection;
	installed: InstalledSection;
}

function showStatePanel(content: PanelContent) {
	if (statePanel) {
		statePanel.reveal(vscode.ViewColumn.Active);
	} else {
		statePanel = vscode.window.createWebviewPanel(
			'workspaceExtensionManager.state',
			'Workspace Extension State',
			vscode.ViewColumn.Active,
			{ enableScripts: false },
		);
		statePanel.onDidDispose(() => {
			statePanel = undefined;
		});
	}
	statePanel.webview.html = renderStateHtml(statePanel.webview, content);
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

function renderInstalledSection(section: InstalledSection): string {
	const paths = [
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
	return `${heading}
<table>
<thead><tr><th>#</th><th>Status</th><th>Extension ID</th><th>Version</th></tr></thead>
<tbody>
${section.extensions.map((e, i) => `<tr><td class="num">${i + 1}</td><td>${e.enabled
		? '<span class="badge on">✓ Enabled Globally</span>'
		: '<span class="badge off">✕ Disabled Globally</span>'}</td><td>${escapeHtml(e.id)}</td><td class="mono">${escapeHtml(e.version)}</td></tr>`).join('\n')}
</tbody>
</table>`;
}

function renderStateHtml(webview: vscode.Webview, content: PanelContent): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline';">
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
</style>
</head>
<body>
<h1>Workspace Extension State</h1>
<section>
${renderWorkspaceSection(content.workspace)}
</section>
<section>
${renderInstalledSection(content.installed)}
</section>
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
