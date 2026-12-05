import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { errorMessage } from './util';

/** A problem the user can fix (bad input, missing item, unreadable file); its message is shown as-is. */
export class StoreError extends Error { }

/** How a SharedJsonFile's content is read and written. */
export interface JsonFileFormat<T> {
	/** The content when the file does not exist yet. */
	empty(): T;
	/** Turns parsed JSON into T. Throw StoreError (see `invalid`) if it is not this kind of file. */
	parse(data: unknown, invalid: (problem: string) => StoreError): T;
	/** What to write; it is stored as pretty-printed JSON. */
	serialize(value: T): unknown;
}

/**
 * A JSON file shared by every VS Code window and profile.
 *
 * - Every change re-reads the file and applies the change to that fresh content, so changes made
 *   meanwhile by another window are kept. Changes from this window run one at a time.
 * - Writes go to a temporary file that is renamed over the real one, so a crash never leaves a
 *   half-written file.
 * - A file that cannot be parsed is reported and never overwritten.
 * - onDidChange fires after this window's changes and, through a file watcher, other windows' ones.
 */
export class SharedJsonFile<T> implements vscode.Disposable {
	readonly uri: vscode.Uri;
	private readonly changeEmitter = new vscode.EventEmitter<void>();
	private readonly disposables: vscode.Disposable[] = [this.changeEmitter];
	private queue: Promise<unknown> = Promise.resolve();

	readonly onDidChange = this.changeEmitter.event;

	constructor(private readonly dir: vscode.Uri, private readonly fileName: string, private readonly format: JsonFileFormat<T>) {
		this.uri = vscode.Uri.joinPath(dir, fileName);
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, fileName));
		this.disposables.push(
			watcher,
			watcher.onDidCreate(() => this.changeEmitter.fire()),
			watcher.onDidChange(() => this.changeEmitter.fire()),
			watcher.onDidDelete(() => this.changeEmitter.fire()),
		);
	}

	async read(): Promise<T> {
		let bytes: Uint8Array;
		try {
			bytes = await vscode.workspace.fs.readFile(this.uri);
		} catch (err) {
			if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
				return this.format.empty();
			}
			throw new StoreError(`Could not read ${this.uri.fsPath}: ${errorMessage(err)}`);
		}
		let data: unknown;
		try {
			data = JSON.parse(new TextDecoder('utf-8').decode(bytes));
		} catch (err) {
			throw new StoreError(`${this.uri.fsPath} is not valid JSON (${errorMessage(err)}). Fix or remove the file; it will not be overwritten.`);
		}
		return this.format.parse(data, problem => new StoreError(`${this.uri.fsPath} ${problem}`));
	}

	/** Re-reads the file, applies `change` and writes the result. Resolves with what `change` returned. */
	modify<R>(change: (value: T) => R): Promise<R> {
		const run = async () => {
			const value = await this.read();
			const result = change(value);
			await this.write(value);
			this.changeEmitter.fire();
			return result;
		};
		const result = this.queue.then(run, run);
		this.queue = result.catch(() => undefined);
		return result;
	}

	dispose(): void {
		vscode.Disposable.from(...this.disposables).dispose();
	}

	private async write(value: T): Promise<void> {
		await vscode.workspace.fs.createDirectory(this.dir);
		const temp = vscode.Uri.joinPath(this.dir, `${this.fileName}.${crypto.randomBytes(6).toString('hex')}.tmp`);
		const text = JSON.stringify(this.format.serialize(value), undefined, '\t') + '\n';
		await vscode.workspace.fs.writeFile(temp, new TextEncoder().encode(text));
		try {
			await vscode.workspace.fs.rename(temp, this.uri, { overwrite: true });
		} catch (err) {
			await vscode.workspace.fs.delete(temp).then(undefined, () => undefined);
			throw new StoreError(`Could not save ${this.uri.fsPath}: ${errorMessage(err)}`);
		}
	}
}

/**
 * Splits a versioned file's array into entries `parseEntry` accepts and the rest, which are kept
 * aside and written back unchanged (e.g. an entry broken by a hand edit).
 */
export function parseVersionedList<E>(
	data: unknown,
	key: string,
	version: number,
	parseEntry: (value: unknown) => E | undefined,
	invalid: (problem: string) => StoreError,
): { entries: E[]; unrecognized: unknown[] } {
	const file = data as Record<string, unknown> | null;
	if (!file || typeof file !== 'object' || !Array.isArray(file[key])) {
		throw invalid(`is not in the expected format (no "${key}" list). Fix or remove the file; it will not be overwritten.`);
	}
	if (typeof file.version === 'number' && file.version > version) {
		throw invalid(`was written by a newer version of this extension (format ${file.version}). Update the extension to use it.`);
	}
	const entries: E[] = [];
	const unrecognized: unknown[] = [];
	for (const value of file[key] as unknown[]) {
		const entry = parseEntry(value);
		if (entry) {
			entries.push(entry);
		} else {
			unrecognized.push(value);
		}
	}
	return { entries, unrecognized };
}
