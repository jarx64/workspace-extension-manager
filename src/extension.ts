import * as vscode from 'vscode';
import { showStatePanel } from './statePanel';
import { TemplateStore } from './templates/templateStore';
import { showTemplatesPanel } from './templates/templatesPanel';
import { getUserDataDir } from './installedExtensions';
import { ApplicationStore } from './workspaces/applicationStore';

export function activate(context: vscode.ExtensionContext) {
	// Templates are shared by all profiles, so they live in the Default profile's global storage
	// folder for this extension: <User>/globalStorage/<extension id>/templates.json.
	const templatesDir = vscode.Uri.joinPath(getUserDataDir(context), 'globalStorage', context.extension.id.toLowerCase());
	const store = new TemplateStore(templatesDir);
	// Which template was applied to which workspace (applied-templates.json, same folder).
	const applications = new ApplicationStore(templatesDir);
	context.subscriptions.push(store, applications);

	context.subscriptions.push(
		vscode.commands.registerCommand('workspace-extension-manager.manageTemplates', () => showTemplatesPanel(context, store, applications)),
		vscode.commands.registerCommand('workspace-extension-manager.showWorkspaceState', () => showStatePanel(context)),
	);
}

export function deactivate() {}
