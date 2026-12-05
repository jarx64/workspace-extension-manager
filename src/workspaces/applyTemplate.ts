import { InstalledExtension } from '../installedExtensions';
import { ApplicationStatus, ExtensionTemplate } from '../shared/protocol';
import { clearWorkspaceEnablement, DesiredState, isSameExtension, readWorkspaceLists, writeWorkspaceEnablement } from '../stateDb';
import { ApplicationStore, TemplateApplication } from './applicationStore';
import { WorkspaceEntry } from './workspaceScanner';

/**
 * What applying `template` writes:
 * - every extension the template lists gets the template's state, including ones not installed in
 *   this profile (workspace storage is shared by all profiles);
 * - extensions installed in this profile that the template doesn't list keep their global state.
 */
export function computeDesiredStates(template: ExtensionTemplate, installed: InstalledExtension[]): DesiredState[] {
	const desired: DesiredState[] = template.extensions.map(e => ({ id: e.id.toLowerCase(), uuid: e.uuid, enabled: e.enabled }));
	for (const ext of installed) {
		if (!desired.some(d => isSameExtension(d, ext))) {
			desired.push({ id: ext.id.toLowerCase(), uuid: ext.uuid, enabled: ext.enabled });
		}
	}
	return desired;
}

/**
 * Writes the template into the workspace's state.vscdb (see writeWorkspaceEnablement) and records it.
 * VS Code only reads the change after it fully quits and starts again.
 */
export async function applyTemplateToWorkspace(options: {
	workspace: WorkspaceEntry;
	template: ExtensionTemplate;
	installed: InstalledExtension[];
	profileName: string;
	applications: ApplicationStore;
}): Promise<TemplateApplication> {
	const { workspace, template } = options;
	const desired = computeDesiredStates(template, options.installed);
	writeWorkspaceEnablement(workspace.dbPath, desired);
	const application: TemplateApplication = {
		workspaceStorageId: workspace.storageId,
		workspaceUri: workspace.uri,
		templateId: template.id,
		templateName: template.name,
		templateUpdatedAt: template.updatedAt,
		appliedAt: new Date().toISOString(),
		profileName: options.profileName,
		written: {
			enabled: desired.filter(d => d.enabled).map(d => d.id),
			disabled: desired.filter(d => !d.enabled).map(d => d.id),
		},
	};
	try {
		await options.applications.record(application);
	} catch (err) {
		throw new Error(`The template was applied, but it could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
	}
	return application;
}

/** Stops managing a workspace; with `reset`, also removes its lists so every extension follows its global state. */
export async function removeApplication(options: {
	workspace?: WorkspaceEntry;
	workspaceStorageId: string;
	reset: boolean;
	applications: ApplicationStore;
}): Promise<void> {
	if (options.reset) {
		if (!options.workspace) {
			throw new Error('The workspace no longer exists, so its extension settings cannot be reset.');
		}
		clearWorkspaceEnablement(options.workspace.dbPath);
	}
	await options.applications.remove(options.workspaceStorageId);
}

/** Problems worth showing for a managed workspace; empty means it is up to date. */
export function applicationStatuses(
	application: TemplateApplication,
	template: ExtensionTemplate | undefined,
	dbPath: string | undefined,
	restartPending: boolean,
): ApplicationStatus[] {
	const statuses: ApplicationStatus[] = [];
	if (restartPending) {
		statuses.push('restartPending');
	}
	if (!template) {
		statuses.push('templateDeleted');
	} else if (template.updatedAt && application.templateUpdatedAt && template.updatedAt > application.templateUpdatedAt) {
		statuses.push('templateUpdated');
	}
	if (dbPath && changedSinceApplied(application, dbPath)) {
		statuses.push('changedOutside');
	}
	return statuses;
}

// True if an extension we wrote is no longer in the list we put it in (e.g. toggled in VS Code since).
function changedSinceApplied(application: TemplateApplication, dbPath: string): boolean {
	let lists: { enabled: Set<string>; disabled: Set<string> };
	try {
		lists = readWorkspaceLists(dbPath);
	} catch {
		return false; // unreadable right now; don't guess
	}
	return application.written.enabled.some(id => !lists.enabled.has(id))
		|| application.written.disabled.some(id => !lists.disabled.has(id));
}
