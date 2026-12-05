import * as vscode from 'vscode';
import { showStatePanel } from './statePanel';
import { TemplateStore } from './templates/templateStore';
import { showTemplatesPanel } from './templates/templatesPanel';
import { getUserDataDir } from './installedExtensions';

export function activate(context: vscode.ExtensionContext) {
	// Templates are shared by all profiles, so they live in the Default profile's global storage
	// folder for this extension: <User>/globalStorage/<extension id>/templates.json.
	const templatesDir = vscode.Uri.joinPath(getUserDataDir(context), 'globalStorage', context.extension.id.toLowerCase());
	const store = new TemplateStore(templatesDir);
	context.subscriptions.push(store);

	context.subscriptions.push(
		vscode.commands.registerCommand('workspace-extension-manager.manageTemplates', () => showTemplatesPanel(context, store)),
		vscode.commands.registerCommand('workspace-extension-manager.showWorkspaceState', () => showStatePanel(context)),
	);
}

export function deactivate() {}
