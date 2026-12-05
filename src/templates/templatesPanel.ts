import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { InstalledSection, loadInstalledSection } from '../installedExtensions';
import {
	ApplicationInfo, EditorOpenRequest, ExtensionInfo, ExtensionTemplate, HostMessage, TemplateExtension, WebviewMessage, WorkspacesData,
} from '../shared/protocol';
import { errorMessage, escapeHtml } from '../util';
import { ApplicationStore, TemplateApplication } from '../workspaces/applicationStore';
import { applicationStatuses, applyTemplateToWorkspace, computeDesiredStates, removeApplication } from '../workspaces/applyTemplate';
import { listWorkspacesFor, WorkspaceEntry } from '../workspaces/workspaceScanner';
import { TemplateStore, TemplateStoreError } from './templateStore';

// The "Manage Extension Templates" page; one panel, revealed again if the command runs twice.
let current: TemplatesPanel | undefined;

// Workspaces whose state.vscdb was changed from this window. VS Code reads workspace storage once per
// app session, so these only take effect after it fully quits and starts again.
const changedThisSession = new Set<string>();

const RESTART_HINT = 'VS Code only picks this up after it fully quits: quit VS Code (all windows) and start it again.';

export async function showTemplatesPanel(context: vscode.ExtensionContext, store: TemplateStore, applications: ApplicationStore): Promise<void> {
	if (current) {
		current.reveal();
		await current.refresh();
		return;
	}
	current = new TemplatesPanel(context, store, applications);
	await current.load();
}

class TemplatesPanel {
	private readonly panel: vscode.WebviewPanel;
	private readonly disposables: vscode.Disposable[] = [];
	private installed: InstalledSection | undefined;
	private refreshTimer: NodeJS.Timeout | undefined;
	private workspacesTimer: NodeJS.Timeout | undefined;
	/** From the last scan; used to resolve the storage IDs the page sends back. */
	private workspaces: WorkspaceEntry[] = [];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly store: TemplateStore,
		private readonly applications: ApplicationStore,
	) {
		this.panel = vscode.window.createWebviewPanel(
			'workspaceExtensionManager.templates',
			'Extension Templates',
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				// Keeps an unsaved template draft when the user switches to another tab.
				retainContextWhenHidden: true,
				localResourceRoots: this.staticRoots(),
			},
		);
		this.panel.iconPath = new vscode.ThemeIcon('extensions');
		this.disposables.push(
			this.panel.onDidDispose(() => this.dispose()),
			this.panel.webview.onDidReceiveMessage((message: WebviewMessage) => this.onMessage(message)),
			// Covers changes from this window and, through the file watcher, from other windows.
			this.store.onDidChange(() => {
				this.scheduleTemplatesRefresh();
				this.scheduleWorkspacesRefresh(); // statuses such as "template updated" depend on templates
			}),
			this.applications.onDidChange(() => this.scheduleWorkspacesRefresh()),
		);
	}

	reveal(): void {
		this.panel.reveal(vscode.ViewColumn.Active);
	}

	/** Reads the installed extensions and renders the page; the page then asks for its data ('ready'). */
	async load(): Promise<void> {
		await this.loadInstalled();
		this.panel.webview.html = this.renderHtml();
	}

	/** Re-reads the installed extensions and sends fresh data without reloading the page, so a draft survives. */
	async refresh(): Promise<void> {
		await this.loadInstalled();
		await this.sendInit();
	}

	private async loadInstalled(): Promise<void> {
		this.installed = await loadInstalledSection(this.context);
		// Icons are loaded from the extensions' own folders, so those must be allowed.
		const roots = [...this.staticRoots(), ...(this.installed.kind === 'ok' ? this.installed.resourceRoots : [])];
		const currentRoots = this.panel.webview.options.localResourceRoots ?? [];
		if (roots.map(String).join('\n') !== currentRoots.map(String).join('\n')) {
			this.panel.webview.options = { enableScripts: true, localResourceRoots: roots };
		}
	}

	private staticRoots(): vscode.Uri[] {
		return [
			vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
			vscode.Uri.joinPath(this.context.extensionUri, 'media'),
		];
	}

	private dispose(): void {
		current = undefined;
		clearTimeout(this.refreshTimer);
		clearTimeout(this.workspacesTimer);
		vscode.Disposable.from(...this.disposables).dispose();
	}

	private post(message: HostMessage): void {
		void this.panel.webview.postMessage(message);
	}

	private async onMessage(message: WebviewMessage): Promise<void> {
		try {
			switch (message.type) {
				case 'ready':
					return await this.sendInit();
				case 'create':
					return await this.createTemplate();
				case 'edit':
					return await this.editTemplate(message.templateId);
				case 'delete':
					return await this.deleteTemplate(message.templateId);
				case 'save':
					return await this.saveTemplate(message.templateId, message.name, message.extensions);
				case 'confirmDiscard':
					return await this.confirmDiscard();
				case 'applyToCurrent':
					return await this.applyToCurrent(message.templateId);
				case 'applyToPicked':
					return await this.applyToPicked(message.templateId);
				case 'pickTemplateFor':
					return await this.pickTemplateFor(message.storageId);
				case 'reapply':
					return await this.reapply(message.storageId);
				case 'removeApplication':
					return await this.removeApplication(message.storageId);
				case 'quitVsCode':
					return void vscode.commands.executeCommand('workbench.action.quit');
			}
		} catch (err) {
			console.error(`Extension Templates: "${message.type}" failed:`, err);
			vscode.window.showErrorMessage(errorMessage(err));
		}
	}

	private async listTemplates(): Promise<{ templates: ExtensionTemplate[]; storeError?: string }> {
		try {
			return { templates: await this.store.list() };
		} catch (err) {
			return { templates: [], storeError: errorMessage(err) };
		}
	}

	private async sendInit(): Promise<void> {
		const installed = this.installed ?? await loadInstalledSection(this.context);
		const webview = this.panel.webview;
		const extensions: ExtensionInfo[] = installed.kind === 'ok'
			? installed.extensions.map(ext => ({
				id: ext.id.toLowerCase(),
				uuid: ext.uuid,
				displayName: ext.displayName,
				iconUri: ext.icon ? webview.asWebviewUri(ext.icon).toString() : undefined,
				globallyEnabled: ext.enabled,
				manifestMissing: !!ext.manifestMissing,
			}))
			: [];
		this.post({
			type: 'init',
			profileName: installed.profileName ?? 'Default',
			extensions,
			...(await this.listTemplates()),
			...(await this.loadWorkspacesData()),
			loadError: installed.kind === 'error' ? installed.message : undefined,
		});
	}

	// -----------------------------------------------------------------------
	// Workspaces and applied templates
	// -----------------------------------------------------------------------

	/** Scans the workspaces and builds the "Applied Templates" rows for the ones that still exist. */
	private async loadWorkspacesData(): Promise<WorkspacesData> {
		const restartPending = changedThisSession.size;
		try {
			this.workspaces = await listWorkspacesFor(this.context);
			const byId = new Map(this.workspaces.map(w => [w.storageId, w]));
			const templates = new Map((await this.store.list().catch(() => [])).map(t => [t.id, t]));
			const applications: ApplicationInfo[] = [];
			for (const app of await this.applications.list()) {
				const workspace = byId.get(app.workspaceStorageId);
				if (!workspace) {
					continue; // its folder is gone; the record is kept but not shown
				}
				applications.push({
					storageId: app.workspaceStorageId,
					templateId: app.templateId,
					templateName: templates.get(app.templateId)?.name ?? app.templateName,
					appliedAt: app.appliedAt,
					profileName: app.profileName,
					statuses: applicationStatuses(app, templates.get(app.templateId), workspace.dbPath, changedThisSession.has(app.workspaceStorageId)),
				});
			}
			return {
				workspaces: this.workspaces.map(w => ({
					storageId: w.storageId, label: w.label, path: w.fsPath, kind: w.kind, lastUsed: w.lastUsed, isCurrent: w.isCurrent,
				})),
				applications,
				restartPending,
			};
		} catch (err) {
			return { workspaces: [], applications: [], restartPending, workspacesError: errorMessage(err) };
		}
	}

	private scheduleWorkspacesRefresh(): void {
		clearTimeout(this.workspacesTimer);
		this.workspacesTimer = setTimeout(() => void this.sendWorkspaces(), 50);
	}

	private async sendWorkspaces(): Promise<void> {
		this.post({ type: 'workspaces', ...(await this.loadWorkspacesData()) });
	}

	private findWorkspace(storageId: string): WorkspaceEntry | undefined {
		return this.workspaces.find(w => w.storageId === storageId);
	}

	private async applyToCurrent(templateId: string): Promise<void> {
		const workspace = this.workspaces.find(w => w.isCurrent);
		if (!workspace) {
			vscode.window.showWarningMessage('No folder or workspace is open in this window. Open one first, or use "Apply to…" to pick a workspace.');
			return;
		}
		await this.confirmAndApply(templateId, workspace);
	}

	private async applyToPicked(templateId: string): Promise<void> {
		const template = await this.store.get(templateId);
		if (!template) {
			vscode.window.showWarningMessage('This template no longer exists.');
			return;
		}
		const records = new Map((await this.applications.list()).map(a => [a.workspaceStorageId, a]));
		const templateNames = new Map((await this.store.list()).map(t => [t.id, t.name]));
		const picked = await vscode.window.showQuickPick(
			this.workspaces.map(w => {
				const record = records.get(w.storageId);
				return {
					label: `${w.isCurrent ? '$(window) ' : ''}${w.label}`,
					description: [
						w.isCurrent ? 'This window' : '',
						record ? `Managed: ${templateNames.get(record.templateId) ?? record.templateName}` : 'Unmanaged',
					].filter(Boolean).join(' · '),
					detail: w.fsPath,
					workspace: w,
				};
			}),
			{ title: `Apply "${template.name}" to…`, placeHolder: 'Choose a workspace', matchOnDescription: true, matchOnDetail: true },
		);
		if (picked) {
			await this.confirmAndApply(templateId, picked.workspace);
		}
	}

	private async pickTemplateFor(storageId: string): Promise<void> {
		const workspace = this.findWorkspace(storageId);
		if (!workspace) {
			vscode.window.showWarningMessage('This workspace no longer exists.');
			return;
		}
		const templates = await this.store.list();
		if (templates.length === 0) {
			vscode.window.showInformationMessage('Create a template first.');
			return;
		}
		const record = await this.applications.get(storageId);
		const picked = await vscode.window.showQuickPick(
			templates.map(t => {
				const enabled = t.extensions.filter(e => e.enabled).length;
				return {
					label: t.name,
					description: `${enabled} enabled · ${t.extensions.length - enabled} disabled`,
					detail: record?.templateId === t.id ? 'Currently applied' : undefined,
					template: t,
				};
			}),
			{ title: `Apply a template to "${workspace.label}"`, placeHolder: 'Choose a template' },
		);
		if (picked) {
			await this.confirmAndApply(picked.template.id, workspace);
		}
	}

	private async reapply(storageId: string): Promise<void> {
		const record = await this.applications.get(storageId);
		const workspace = this.findWorkspace(storageId);
		if (!record || !workspace) {
			this.scheduleWorkspacesRefresh();
			return;
		}
		await this.confirmAndApply(record.templateId, workspace);
	}

	private async confirmAndApply(templateId: string, workspace: WorkspaceEntry): Promise<void> {
		const template = await this.store.get(templateId);
		if (!template) {
			vscode.window.showWarningMessage('This template no longer exists. Pick another one.');
			this.scheduleWorkspacesRefresh();
			return;
		}
		// Fresh, so extensions installed since the page opened are included.
		const installed = await loadInstalledSection(this.context);
		if (installed.kind !== 'ok') {
			vscode.window.showErrorMessage(`Could not load installed extensions: ${installed.message}`);
			return;
		}
		const desired = computeDesiredStates(template, installed.extensions);
		const enabled = desired.filter(d => d.enabled).length;
		const previous = await this.applications.get(workspace.storageId);
		const replacing = previous && previous.templateId !== template.id
			? ` It replaces the template "${previous.templateName}" applied on ${new Date(previous.appliedAt).toLocaleString()}.`
			: '';
		const choice = await vscode.window.showInformationMessage(
			`Apply "${template.name}" to "${workspace.label}"?`,
			{
				modal: true,
				detail: `This sets the workspace's extensions: ${enabled} enabled, ${desired.length - enabled} disabled.${replacing}\n\n`
					+ `${RESTART_HINT} If you enable or disable extensions in that workspace before restarting, those changes win.`,
			},
			'Apply',
		);
		if (choice !== 'Apply') {
			return;
		}
		try {
			await applyTemplateToWorkspace({
				workspace, template, installed: installed.extensions, profileName: installed.profileName, applications: this.applications,
			});
		} catch (err) {
			vscode.window.showErrorMessage(`Could not apply "${template.name}" to "${workspace.label}": ${errorMessage(err)}`);
			return;
		} finally {
			this.scheduleWorkspacesRefresh();
		}
		// Marked before the (debounced) refresh scheduled in `finally` runs, so the row shows "restart needed".
		changedThisSession.add(workspace.storageId);
		const quit = 'Quit VS Code';
		vscode.window.showInformationMessage(
			`Template "${template.name}" applied to "${workspace.label}". Quit VS Code (all windows) and start it again for it to take effect.`,
			quit,
		).then(answer => {
			if (answer === quit) {
				void vscode.commands.executeCommand('workbench.action.quit');
			}
		});
	}

	private async removeApplication(storageId: string): Promise<void> {
		const record: TemplateApplication | undefined = await this.applications.get(storageId);
		if (!record) {
			this.scheduleWorkspacesRefresh();
			return;
		}
		const workspace = this.findWorkspace(storageId);
		const name = workspace?.label ?? record.workspaceUri;
		const keep = 'Stop Managing';
		const reset = 'Stop Managing and Reset';
		const choice = await vscode.window.showWarningMessage(
			`Stop managing "${name}"?`,
			{
				modal: true,
				detail: `"${keep}" forgets that "${record.templateName}" was applied; the workspace keeps its current extension settings.\n\n`
					+ `"${reset}" also removes the workspace's own enable/disable choices, so every extension follows its global state. ${RESTART_HINT}`,
			},
			keep,
			reset,
		);
		if (!choice) {
			return;
		}
		try {
			await removeApplication({ workspace, workspaceStorageId: storageId, reset: choice === reset, applications: this.applications });
		} catch (err) {
			vscode.window.showErrorMessage(`Could not stop managing "${name}": ${errorMessage(err)}`);
			return;
		} finally {
			this.scheduleWorkspacesRefresh();
		}
		if (choice === reset) {
			changedThisSession.add(storageId);
			const quit = 'Quit VS Code';
			vscode.window.showInformationMessage(
				`"${name}" now follows the global extension settings. Quit VS Code (all windows) and start it again for it to take effect.`,
				quit,
			).then(answer => {
				if (answer === quit) {
					void vscode.commands.executeCommand('workbench.action.quit');
				}
			});
		}
	}

	// Several file events can arrive for one save; send one refresh.
	private scheduleTemplatesRefresh(): void {
		clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(async () => {
			this.post({ type: 'templates', ...(await this.listTemplates()) });
		}, 50);
	}

	private async createTemplate(): Promise<void> {
		const name = await vscode.window.showInputBox({
			title: 'New Extension Template',
			prompt: 'Enter a name for the template',
			placeHolder: 'e.g. Web development',
			ignoreFocusOut: true,
			validateInput: async value => {
				try {
					return await this.store.validateName(value);
				} catch (err) {
					return errorMessage(err);
				}
			},
		});
		if (name === undefined) {
			return; // cancelled
		}
		// New templates start from each extension's current global state.
		const extensions: TemplateExtension[] = this.installed?.kind === 'ok'
			? this.installed.extensions.map(ext => ({
				id: ext.id.toLowerCase(),
				uuid: ext.uuid,
				displayName: ext.displayName,
				enabled: ext.enabled,
			}))
			: [];
		this.openEditor({ mode: 'create', name: name.trim(), extensions });
	}

	private async editTemplate(templateId: string): Promise<void> {
		const template = await this.store.get(templateId);
		if (!template) {
			vscode.window.showWarningMessage('This template no longer exists. It may have been deleted in another window.');
			this.scheduleTemplatesRefresh();
			return;
		}
		this.openEditor({ mode: 'edit', templateId: template.id, name: template.name, extensions: template.extensions });
	}

	private openEditor(request: EditorOpenRequest): void {
		this.post({ type: 'openEditor', request });
	}

	private async deleteTemplate(templateId: string): Promise<void> {
		const template = await this.store.get(templateId);
		if (!template) {
			this.scheduleTemplatesRefresh();
			return;
		}
		const choice = await vscode.window.showWarningMessage(
			`Delete the template "${template.name}"?`,
			{ modal: true, detail: 'This cannot be undone.' },
			'Delete',
		);
		if (choice === 'Delete') {
			await this.store.delete(templateId);
		}
	}

	private async saveTemplate(templateId: string | undefined, name: string, extensions: TemplateExtension[]): Promise<void> {
		try {
			const saved = templateId
				? await this.store.update(templateId, name, extensions)
				: await this.store.create(name, extensions);
			this.post({ type: 'saved' });
			vscode.window.showInformationMessage(`Template "${saved.name}" saved.`);
		} catch (err) {
			if (!(err instanceof TemplateStoreError)) {
				console.error('Extension Templates: save failed:', err);
			}
			this.post({ type: 'saveFailed', message: errorMessage(err) });
		}
	}

	private async confirmDiscard(): Promise<void> {
		const choice = await vscode.window.showWarningMessage(
			'Discard unsaved changes to this template?',
			{ modal: true },
			'Discard',
		);
		if (choice === 'Discard') {
			this.post({ type: 'discardConfirmed' });
		}
	}

	private renderHtml(): string {
		const webview = this.panel.webview;
		const nonce = crypto.randomBytes(16).toString('base64');
		const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'templates.js'));
		const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'templates.css'));
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Extension Templates</title>
<link rel="stylesheet" href="${escapeHtml(style.toString())}">
</head>
<body>
<div id="app"><p class="muted loading">Loading extensions…</p></div>
<script nonce="${nonce}" src="${escapeHtml(script.toString())}"></script>
</body>
</html>`;
	}
}
