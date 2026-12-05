import * as vscode from 'vscode';
import { parseVersionedList, SharedJsonFile } from '../sharedJsonFile';

const FILE_NAME = 'applied-templates.json';
const FORMAT_VERSION = 1;

/** Which template was applied to a workspace, and exactly what was written. */
export interface TemplateApplication {
	/** The workspace's folder name under workspaceStorage. */
	workspaceStorageId: string;
	workspaceUri: string;
	templateId: string;
	/** Name at the time it was applied, shown if the template is later deleted. */
	templateName: string;
	/** The template's updatedAt when applied; a newer one means the template changed since. */
	templateUpdatedAt: string;
	appliedAt: string;
	/** Profile whose installed extensions filled in the ones the template doesn't list. */
	profileName: string;
	/** Extension IDs (lower case) written to the workspace's enabled and disabled lists. */
	written: { enabled: string[]; disabled: string[] };
}

interface ApplicationsFile {
	applications: TemplateApplication[];
	unrecognized: unknown[];
}

/**
 * Records of applied templates in <dir>/applied-templates.json, next to templates.json and shared by
 * every window and profile. One record per workspace; applying again replaces it.
 */
export class ApplicationStore implements vscode.Disposable {
	private readonly file: SharedJsonFile<ApplicationsFile>;
	readonly onDidChange: vscode.Event<void>;

	constructor(dir: vscode.Uri) {
		this.file = new SharedJsonFile<ApplicationsFile>(dir, FILE_NAME, {
			empty: () => ({ applications: [], unrecognized: [] }),
			parse: (data, invalid) => {
				const { entries, unrecognized } = parseVersionedList(data, 'applications', FORMAT_VERSION, parseApplication, invalid);
				return { applications: entries, unrecognized };
			},
			serialize: value => ({ version: FORMAT_VERSION, applications: [...value.applications, ...value.unrecognized] }),
		});
		this.onDidChange = this.file.onDidChange;
	}

	async list(): Promise<TemplateApplication[]> {
		return (await this.file.read()).applications;
	}

	async get(workspaceStorageId: string): Promise<TemplateApplication | undefined> {
		return (await this.file.read()).applications.find(a => a.workspaceStorageId === workspaceStorageId);
	}

	/** Adds the record, replacing any earlier one for the same workspace. */
	record(application: TemplateApplication): Promise<void> {
		return this.file.modify(file => {
			file.applications = file.applications.filter(a => a.workspaceStorageId !== application.workspaceStorageId);
			file.applications.push(application);
		});
	}

	/** Returns false if there was no record. */
	remove(workspaceStorageId: string): Promise<boolean> {
		return this.file.modify(file => {
			const before = file.applications.length;
			file.applications = file.applications.filter(a => a.workspaceStorageId !== workspaceStorageId);
			return file.applications.length !== before;
		});
	}

	dispose(): void {
		this.file.dispose();
	}
}

function parseApplication(value: unknown): TemplateApplication | undefined {
	const a = (value ?? {}) as Partial<Record<keyof TemplateApplication, unknown>>;
	const str = (v: unknown) => (typeof v === 'string' ? v : '');
	if (!str(a.workspaceStorageId) || !str(a.templateId)) {
		return undefined;
	}
	const written = (a.written ?? {}) as { enabled?: unknown; disabled?: unknown };
	const ids = (v: unknown) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
	return {
		workspaceStorageId: str(a.workspaceStorageId),
		workspaceUri: str(a.workspaceUri),
		templateId: str(a.templateId),
		templateName: str(a.templateName),
		templateUpdatedAt: str(a.templateUpdatedAt),
		appliedAt: str(a.appliedAt),
		profileName: str(a.profileName),
		written: { enabled: ids(written.enabled), disabled: ids(written.disabled) },
	};
}
