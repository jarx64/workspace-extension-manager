import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { ExtensionTemplate, TemplateExtension } from '../shared/protocol';
import { parseVersionedList, SharedJsonFile, StoreError } from '../sharedJsonFile';

const FILE_NAME = 'templates.json';
const FORMAT_VERSION = 1;

interface TemplatesFile {
	templates: ExtensionTemplate[];
	/** Entries that are not valid templates (e.g. broken by a hand edit); written back unchanged. */
	unrecognized: unknown[];
}

/** A problem the user can fix (bad name, missing template, unreadable file); shown as-is. */
export { StoreError as TemplateStoreError };

/** Extension templates in <dir>/templates.json, shared by every window and profile (see SharedJsonFile). */
export class TemplateStore implements vscode.Disposable {
	private readonly file: SharedJsonFile<TemplatesFile>;

	/** Fires after any change to templates.json, including ones made by other windows. */
	readonly onDidChange: vscode.Event<void>;

	constructor(dir: vscode.Uri) {
		this.file = new SharedJsonFile<TemplatesFile>(dir, FILE_NAME, {
			empty: () => ({ templates: [], unrecognized: [] }),
			parse: (data, invalid) => {
				const { entries, unrecognized } = parseVersionedList(data, 'templates', FORMAT_VERSION, parseTemplate, invalid);
				return { templates: entries, unrecognized };
			},
			serialize: value => ({ version: FORMAT_VERSION, templates: [...value.templates, ...value.unrecognized] }),
		});
		this.onDidChange = this.file.onDidChange;
	}

	get filePath(): string {
		return this.file.uri.fsPath;
	}

	/** All templates, sorted by name. Throws TemplateStoreError if the file cannot be read. */
	async list(): Promise<ExtensionTemplate[]> {
		const { templates } = await this.file.read();
		return [...templates].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	}

	async get(id: string): Promise<ExtensionTemplate | undefined> {
		return (await this.file.read()).templates.find(t => t.id === id);
	}

	/** The reason a name can't be used, or undefined if it can. */
	async validateName(name: string, exceptId?: string): Promise<string | undefined> {
		const trimmed = name.trim();
		if (!trimmed) {
			return 'Enter a name for the template.';
		}
		const { templates } = await this.file.read();
		if (templates.some(t => t.id !== exceptId && sameName(t.name, trimmed))) {
			return `A template named "${trimmed}" already exists.`;
		}
		return undefined;
	}

	create(name: string, extensions: TemplateExtension[]): Promise<ExtensionTemplate> {
		return this.file.modify(file => {
			const trimmed = checkName(file, name);
			const now = new Date().toISOString();
			const template: ExtensionTemplate = {
				id: crypto.randomUUID(),
				name: trimmed,
				createdAt: now,
				updatedAt: now,
				extensions: normalizeExtensions(extensions),
			};
			file.templates.push(template);
			return template;
		});
	}

	update(id: string, name: string, extensions: TemplateExtension[]): Promise<ExtensionTemplate> {
		return this.file.modify(file => {
			const template = file.templates.find(t => t.id === id);
			if (!template) {
				throw new StoreError('This template no longer exists. It may have been deleted in another window.');
			}
			template.name = checkName(file, name, id);
			template.extensions = normalizeExtensions(extensions);
			template.updatedAt = new Date().toISOString();
			return template;
		});
	}

	/** Returns false if the template was already gone. */
	delete(id: string): Promise<boolean> {
		return this.file.modify(file => {
			const index = file.templates.findIndex(t => t.id === id);
			if (index === -1) {
				return false;
			}
			file.templates.splice(index, 1);
			return true;
		});
	}

	dispose(): void {
		this.file.dispose();
	}
}

function checkName(file: TemplatesFile, name: string, exceptId?: string): string {
	const trimmed = name.trim();
	if (!trimmed) {
		throw new StoreError('Enter a name for the template.');
	}
	if (file.templates.some(t => t.id !== exceptId && sameName(t.name, trimmed))) {
		throw new StoreError(`A template named "${trimmed}" already exists.`);
	}
	return trimmed;
}

function sameName(a: string, b: string): boolean {
	return a.trim().localeCompare(b.trim(), undefined, { sensitivity: 'accent' }) === 0;
}

/** One entry per extension (IDs compared ignoring case), with IDs stored in lower case like VS Code does. */
function normalizeExtensions(extensions: TemplateExtension[]): TemplateExtension[] {
	const byId = new Map<string, TemplateExtension>();
	for (const ext of extensions) {
		const parsed = parseExtension(ext);
		if (parsed) {
			byId.set(parsed.id, parsed);
		}
	}
	return [...byId.values()];
}

function parseExtension(value: unknown): TemplateExtension | undefined {
	const e = (value ?? {}) as Partial<Record<keyof TemplateExtension, unknown>>;
	if (typeof e.id !== 'string' || !e.id.trim() || typeof e.enabled !== 'boolean') {
		return undefined;
	}
	const id = e.id.trim().toLowerCase();
	return {
		id,
		uuid: typeof e.uuid === 'string' ? e.uuid : '',
		displayName: typeof e.displayName === 'string' && e.displayName ? e.displayName : id,
		enabled: e.enabled,
	};
}

// Tolerant of hand edits: an entry missing required fields is not a template (kept aside, see TemplatesFile).
function parseTemplate(value: unknown): ExtensionTemplate | undefined {
	const t = (value ?? {}) as Partial<Record<keyof ExtensionTemplate, unknown>>;
	if (typeof t.id !== 'string' || !t.id || typeof t.name !== 'string' || !t.name.trim()) {
		return undefined;
	}
	return {
		id: t.id,
		name: t.name.trim(),
		createdAt: typeof t.createdAt === 'string' ? t.createdAt : '',
		updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : '',
		extensions: Array.isArray(t.extensions) ? normalizeExtensions(t.extensions as TemplateExtension[]) : [],
	};
}
