import * as vscode from 'vscode';
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { errorMessage } from './util';

// ---------------------------------------------------------------------------
// Workspace storage location
// ---------------------------------------------------------------------------

export function getWorkspaceStorageDir(context: vscode.ExtensionContext): vscode.Uri | undefined {
	if (!context.storageUri) {
		return undefined;
	}
	return vscode.Uri.joinPath(context.storageUri, '..');
}

// ---------------------------------------------------------------------------
// Reading data
// ---------------------------------------------------------------------------

// Per-workspace extension enablement, as stored by VS Code.
export const ENABLED_KEY = 'extensionsIdentifiers/enabled';
export const DISABLED_KEY = 'extensionsIdentifiers/disabled';
export const EXTENSION_STATE_KEYS = [DISABLED_KEY, ENABLED_KEY];

export interface StateRow {
	key: string;
	value: string;
}

export interface ExtensionEntry {
	id: string;
	uuid: string;
}

// Reads rows of a state.vscdb (table ItemTable: key TEXT, value BLOB).
export function readStateDb(dbPath: string, keys: string[]): StateRow[] {
	// Read-only, so we never lock or modify the file VS Code is using.
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const placeholders = keys.map(() => '?').join(', ');
		const rows = db
			.prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders}) ORDER BY key`)
			.all(...keys);
		return rows.map(row => ({
			key: String(row.key),
			value: row.value instanceof Uint8Array
				? Buffer.from(row.value).toString('utf8')
				: String(row.value),
		}));
	} finally {
		db.close();
	}
}

// A value is a JSON array of { id, uuid }; anything else is shown as-is in a single row.
export function parseEntries(value: string): ExtensionEntry[] {
	let entries: unknown;
	try {
		entries = JSON.parse(value);
	} catch {
		entries = undefined;
	}
	if (!Array.isArray(entries)) {
		return [{ id: value, uuid: '' }];
	}
	return entries.map(entry => {
		const e = (entry ?? {}) as { id?: unknown; uuid?: unknown };
		return { id: String(e.id ?? ''), uuid: String(e.uuid ?? '') };
	});
}

export type WorkspaceSection =
	| { kind: 'noWorkspace' }
	| { kind: 'error'; dbPath: string; message: string }
	| { kind: 'rows'; dbPath: string; rows: StateRow[] };

export function loadWorkspaceSection(context: vscode.ExtensionContext): WorkspaceSection {
	const workspaceStorageDir = getWorkspaceStorageDir(context);
	if (!workspaceStorageDir) {
		console.log('Workspace storage directory: none (no folder or workspace is open)');
		return { kind: 'noWorkspace' };
	}
	console.log(`Workspace storage directory: ${workspaceStorageDir.fsPath}`);
	const dbPath = vscode.Uri.joinPath(workspaceStorageDir, 'state.vscdb').fsPath;
	try {
		const rows = readStateDb(dbPath, EXTENSION_STATE_KEYS);
		console.log(`state.vscdb: ${dbPath} (${rows.length} rows)`);
		for (const row of rows) {
			console.log(`${row.key} = ${row.value}`);
		}
		return { kind: 'rows', dbPath, rows };
	} catch (err) {
		console.error(`Failed to read ${dbPath}:`, err);
		return { kind: 'error', dbPath, message: errorMessage(err) };
	}
}

// ---------------------------------------------------------------------------
// Writing data
// ---------------------------------------------------------------------------

// The state Sync writes for one installed extension.
export interface DesiredState {
	id: string;
	uuid: string;
	enabled: boolean;
}

// Same rule as VS Code's areSameExtensions(): equal UUIDs, or IDs equal ignoring case.
export function isSameExtension(entry: unknown, ext: { id: string; uuid: string }): boolean {
	const e = (entry ?? {}) as { id?: unknown; uuid?: unknown };
	if (ext.uuid && typeof e.uuid === 'string' && e.uuid === ext.uuid) {
		return true;
	}
	return typeof e.id === 'string' && e.id.toLowerCase() === ext.id.toLowerCase();
}

// Parses a stored identifier list strictly. Entries are kept as the raw objects so the
// ones we don't touch are written back exactly as they were.
export function parseIdentifierList(key: string, value: string | undefined): unknown[] {
	if (value === undefined) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error(`${key} is not valid JSON; refusing to overwrite it`);
	}
	if (!Array.isArray(parsed)) {
		throw new Error(`${key} is not a JSON array; refusing to overwrite it`);
	}
	return parsed;
}

// Writes a list the way VS Code's extension enablement StorageManager does:
// compact JSON text of [{ id, uuid }], and the key is removed when the list is empty.
export function writeIdentifierList(db: DatabaseSync, key: string, list: unknown[]): void {
	if (list.length === 0) {
		db.prepare('DELETE FROM ItemTable WHERE key = ?').run(key);
	} else {
		db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(key, JSON.stringify(list));
	}
}

// Writes the full state to this workspace's state.vscdb: every installed extension goes into
// extensionsIdentifiers/enabled or extensionsIdentifiers/disabled (never both), in table order.
// Entries for extensions that are not installed are kept in whichever list they were in.
export function writeWorkspaceEnablement(dbPath: string, extensions: DesiredState[]): void {
	if (!fs.existsSync(dbPath)) {
		throw new Error(`${dbPath} does not exist`);
	}
	const db = new DatabaseSync(dbPath);
	try {
		// VS Code has this file open too; wait for its write lock instead of failing at once.
		db.exec('PRAGMA busy_timeout = 5000');
		db.exec('BEGIN IMMEDIATE');
		try {
			const read = (key: string) => {
				const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
				if (!row) {
					return undefined;
				}
				return row.value instanceof Uint8Array ? Buffer.from(row.value).toString('utf8') : String(row.value);
			};
			// Parsed even though they are rebuilt, so a malformed value aborts instead of being lost.
			const oldEnabled = parseIdentifierList(ENABLED_KEY, read(ENABLED_KEY));
			const oldDisabled = parseIdentifierList(DISABLED_KEY, read(DISABLED_KEY));
			const notInstalled = (entry: unknown) => !extensions.some(ext => isSameExtension(entry, ext));

			const enabled: unknown[] = [];
			const disabled: unknown[] = [];
			for (const ext of extensions) {
				// VS Code stores lower-case IDs; a missing UUID is left out, as JSON.stringify does there.
				const entry = ext.uuid ? { id: ext.id.toLowerCase(), uuid: ext.uuid } : { id: ext.id.toLowerCase() };
				(ext.enabled ? enabled : disabled).push(entry);
			}
			enabled.push(...oldEnabled.filter(notInstalled));
			disabled.push(...oldDisabled.filter(notInstalled));

			writeIdentifierList(db, ENABLED_KEY, enabled);
			writeIdentifierList(db, DISABLED_KEY, disabled);
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	} finally {
		db.close();
	}
}
