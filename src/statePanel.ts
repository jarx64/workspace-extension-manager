import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { InstalledExtension, InstalledSection, loadInstalledSection } from './installedExtensions';
import { DesiredState, DISABLED_KEY, loadWorkspaceSection, parseEntries, StateRow, WorkspaceSection, writeWorkspaceEnablement } from './stateDb';
import { errorMessage, escapeHtml } from './util';

// The editor panel showing the state.vscdb records; reused if the command runs again.
let statePanel: vscode.WebviewPanel | undefined;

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

export async function showStatePanel(context: vscode.ExtensionContext, notice?: Notice) {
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
