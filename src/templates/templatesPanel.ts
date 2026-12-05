import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { InstalledSection, loadInstalledSection } from '../installedExtensions';
import { EditorOpenRequest, ExtensionInfo, ExtensionTemplate, HostMessage, TemplateExtension, WebviewMessage } from '../shared/protocol';
import { errorMessage, escapeHtml } from '../util';
import { TemplateStore, TemplateStoreError } from './templateStore';

// The "Manage Extension Templates" page; one panel, revealed again if the command runs twice.
let current: TemplatesPanel | undefined;

export async function showTemplatesPanel(context: vscode.ExtensionContext, store: TemplateStore): Promise<void> {
	if (current) {
		current.reveal();
		await current.refresh();
		return;
	}
	current = new TemplatesPanel(context, store);
	await current.load();
}

class TemplatesPanel {
	private readonly panel: vscode.WebviewPanel;
	private readonly disposables: vscode.Disposable[] = [];
	private installed: InstalledSection | undefined;
	private refreshTimer: NodeJS.Timeout | undefined;

	constructor(private readonly context: vscode.ExtensionContext, private readonly store: TemplateStore) {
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
			this.store.onDidChange(() => this.scheduleTemplatesRefresh()),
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
			loadError: installed.kind === 'error' ? installed.message : undefined,
		});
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
