import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { ExtensionTemplate, TemplateExtension } from '../shared/protocol';
import { errorMessage } from '../util';

const FILE_NAME = 'templates.json';
const FORMAT_VERSION = 1;

interface TemplatesFile {
	version: number;
	templates: ExtensionTemplate[];
	/** Entries that are not valid templates (e.g. broken by a hand edit); written back unchanged. */
	unrecognized: unknown[];
}

/** A problem the user can fix (bad name, missing template, unreadable file); shown as-is. */
export class TemplateStoreError extends Error { }

/**
 * Extension templates in <dir>/templates.json, shared by every window and profile.
 *
 * Every change re-reads the file and modifies only the affected template, so changes made
 * meanwhile in another window are kept. Writes go to a temporary file that is then renamed over
 * templates.json, so a crash never leaves a half-written file. A file that cannot be parsed is
 * never overwritten.
 */
export class TemplateStore implements vscode.Disposable {
	private readonly file: vscode.Uri;
	private readonly changeEmitter = new vscode.EventEmitter<void>();
	private readonly disposables: vscode.Disposable[] = [this.changeEmitter];
	/** Serializes this window's writes. */
	private queue: Promise<unknown> = Promise.resolve();

	/** Fires after any change to templates.json, including ones made by other windows. */
	readonly onDidChange = this.changeEmitter.event;

	constructor(private readonly dir: vscode.Uri) {
		this.file = vscode.Uri.joinPath(dir, FILE_NAME);
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, FILE_NAME));
		this.disposables.push(
			watcher,
			watcher.onDidCreate(() => this.changeEmitter.fire()),
			watcher.onDidChange(() => this.changeEmitter.fire()),
			watcher.onDidDelete(() => this.changeEmitter.fire()),
		);
	}

	get filePath(): string {
		return this.file.fsPath;
	}

	/** All templates, sorted by name. Throws TemplateStoreError if the file cannot be read. */
	async list(): Promise<ExtensionTemplate[]> {
		const { templates } = await this.read();
		return [...templates].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	}

	async get(id: string): Promise<ExtensionTemplate | undefined> {
		return (await this.read()).templates.find(t => t.id === id);
	}

	/** The reason a name can't be used, or undefined if it can. */
	async validateName(name: string, exceptId?: string): Promise<string | undefined> {
		const trimmed = name.trim();
		if (!trimmed) {
			return 'Enter a name for the template.';
		}
		const { templates } = await this.read();
		if (templates.some(t => t.id !== exceptId && sameName(t.name, trimmed))) {
			return `A template named "${trimmed}" already exists.`;
		}
		return undefined;
	}

	create(name: string, extensions: TemplateExtension[]): Promise<ExtensionTemplate> {
		return this.modify(file => {
			const trimmed = this.checkName(file, name);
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
		return this.modify(file => {
			const template = file.templates.find(t => t.id === id);
			if (!template) {
				throw new TemplateStoreError('This template no longer exists. It may have been deleted in another window.');
			}
			template.name = this.checkName(file, name, id);
			template.extensions = normalizeExtensions(extensions);
			template.updatedAt = new Date().toISOString();
			return template;
		});
	}

	/** Returns false if the template was already gone. */
	delete(id: string): Promise<boolean> {
		return this.modify(file => {
			const index = file.templates.findIndex(t => t.id === id);
			if (index === -1) {
				return false;
			}
			file.templates.splice(index, 1);
			return true;
		});
	}

	dispose(): void {
		vscode.Disposable.from(...this.disposables).dispose();
	}

	private checkName(file: TemplatesFile, name: string, exceptId?: string): string {
		const trimmed = name.trim();
		if (!trimmed) {
			throw new TemplateStoreError('Enter a name for the template.');
		}
		if (file.templates.some(t => t.id !== exceptId && sameName(t.name, trimmed))) {
			throw new TemplateStoreError(`A template named "${trimmed}" already exists.`);
		}
		return trimmed;
	}

	private modify<T>(change: (file: TemplatesFile) => T): Promise<T> {
		const run = async () => {
			const file = await this.read();
			const result = change(file);
			await this.write(file);
			this.changeEmitter.fire();
			return result;
		};
		const result = this.queue.then(run, run);
		this.queue = result.catch(() => undefined);
		return result;
	}

	private async read(): Promise<TemplatesFile> {
		let bytes: Uint8Array;
		try {
			bytes = await vscode.workspace.fs.readFile(this.file);
		} catch (err) {
			if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
				return { version: FORMAT_VERSION, templates: [], unrecognized: [] };
			}
			throw new TemplateStoreError(`Could not read ${this.file.fsPath}: ${errorMessage(err)}`);
		}
		let data: unknown;
		try {
			data = JSON.parse(new TextDecoder('utf-8').decode(bytes));
		} catch (err) {
			throw new TemplateStoreError(`${this.file.fsPath} is not valid JSON (${errorMessage(err)}). Fix or remove the file; it will not be overwritten.`);
		}
		const file = data as Partial<TemplatesFile> | null;
		if (!file || typeof file !== 'object' || !Array.isArray(file.templates)) {
			throw new TemplateStoreError(`${this.file.fsPath} is not a templates file. Fix or remove the file; it will not be overwritten.`);
		}
		if (typeof file.version === 'number' && file.version > FORMAT_VERSION) {
			throw new TemplateStoreError(`${this.file.fsPath} was written by a newer version of this extension (format ${file.version}). Update the extension to use it.`);
		}
		const templates: ExtensionTemplate[] = [];
		const unrecognized: unknown[] = [];
		for (const entry of file.templates) {
			const template = parseTemplate(entry);
			if (template) {
				templates.push(template);
			} else {
				unrecognized.push(entry);
			}
		}
		return { version: FORMAT_VERSION, templates, unrecognized };
	}

	private async write(file: TemplatesFile): Promise<void> {
		await vscode.workspace.fs.createDirectory(this.dir);
		const temp = vscode.Uri.joinPath(this.dir, `${FILE_NAME}.${crypto.randomBytes(6).toString('hex')}.tmp`);
		const text = JSON.stringify({ version: FORMAT_VERSION, templates: [...file.templates, ...file.unrecognized] }, undefined, '\t') + '\n';
		await vscode.workspace.fs.writeFile(temp, new TextEncoder().encode(text));
		try {
			await vscode.workspace.fs.rename(temp, this.file, { overwrite: true });
		} catch (err) {
			await vscode.workspace.fs.delete(temp).then(undefined, () => undefined);
			throw new TemplateStoreError(`Could not save ${this.file.fsPath}: ${errorMessage(err)}`);
		}
	}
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
