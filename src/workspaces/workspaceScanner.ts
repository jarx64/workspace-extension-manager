import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getUserDataDir } from '../installedExtensions';
import { getWorkspaceStorageDir } from '../stateDb';

/** A folder or .code-workspace that VS Code has storage for, and that still exists. */
export interface WorkspaceEntry {
	/** Name of its folder under workspaceStorage, e.g. "5e868b4fef50e2edb7af6e1da7b2806f". */
	storageId: string;
	kind: 'folder' | 'workspace';
	/** The folder or .code-workspace file, as VS Code stores it in workspace.json. */
	uri: string;
	fsPath: string;
	/** Its state.vscdb, where per-workspace extension enablement lives. */
	dbPath: string;
	/** Folder name, or file name without ".code-workspace" plus " (Workspace)". */
	label: string;
	/** When VS Code last wrote its state.vscdb (ms since epoch). */
	lastUsed: number;
	/** Open in this window. */
	isCurrent: boolean;
}

/** <User>/workspaceStorage: one folder per workspace, shared by all profiles. */
export function getWorkspaceStorageHome(context: vscode.ExtensionContext): vscode.Uri {
	return vscode.Uri.joinPath(getUserDataDir(context), 'workspaceStorage');
}

/** The storage ID of the workspace open in this window, if any. */
export function getCurrentStorageId(context: vscode.ExtensionContext): string | undefined {
	const dir = getWorkspaceStorageDir(context);
	return dir ? path.posix.basename(dir.path) : undefined;
}

export function listWorkspacesFor(context: vscode.ExtensionContext): Promise<WorkspaceEntry[]> {
	return listWorkspaces(getWorkspaceStorageHome(context).fsPath, getCurrentStorageId(context));
}

/**
 * The workspaces in `storageHome` whose folder or .code-workspace file still exists. VS Code never
 * deletes storage of folder/workspace windows, so entries for deleted folders are skipped, and when a
 * path has several storage folders (it was deleted and recreated) only the live one is kept.
 * The current workspace comes first, then the most recently used.
 */
export async function listWorkspaces(storageHome: string, currentStorageId?: string): Promise<WorkspaceEntry[]> {
	let names: string[];
	try {
		names = await fs.readdir(storageHome);
	} catch {
		return [];
	}
	const candidates = (await Promise.all(names.map(name => readEntry(storageHome, name, currentStorageId))))
		.filter((c): c is Candidate => !!c);

	// One entry per path: the storage folder VS Code would use now, else the most recently used one.
	const byPath = new Map<string, Candidate[]>();
	for (const candidate of candidates) {
		const key = `${candidate.kind}:${process.platform === 'linux' ? candidate.fsPath : candidate.fsPath.toLowerCase()}`;
		byPath.set(key, [...(byPath.get(key) ?? []), candidate]);
	}
	const entries: WorkspaceEntry[] = [];
	for (const group of byPath.values()) {
		const live = group.find(c => c.storageId === c.expectedId)
			?? [...group].sort((a, b) => b.lastUsed - a.lastUsed)[0];
		const { expectedId: _expectedId, ...entry } = live;
		entries.push(entry);
	}
	return entries.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || b.lastUsed - a.lastUsed);
}

interface Candidate extends WorkspaceEntry {
	/** The storage ID VS Code computes for this path today (see storageIdFor). */
	expectedId: string;
}

async function readEntry(storageHome: string, storageId: string, currentStorageId: string | undefined): Promise<Candidate | undefined> {
	const dir = path.join(storageHome, storageId);
	const dbPath = path.join(dir, 'state.vscdb');
	try {
		const meta = JSON.parse(await fs.readFile(path.join(dir, 'workspace.json'), 'utf8')) as { folder?: unknown; workspace?: unknown };
		const kind = typeof meta.folder === 'string' ? 'folder' : typeof meta.workspace === 'string' ? 'workspace' : undefined;
		const uri = kind === 'folder' ? meta.folder as string : meta.workspace as string;
		if (!kind) {
			return undefined;
		}
		const parsed = vscode.Uri.parse(uri, true);
		if (parsed.scheme !== 'file') {
			return undefined; // remote workspaces can't be checked from here
		}
		const fsPath = parsed.fsPath;
		const [target, db] = await Promise.all([fs.stat(fsPath), fs.stat(dbPath)]);
		if (kind === 'folder' ? !target.isDirectory() : !target.isFile()) {
			return undefined;
		}
		const base = path.basename(fsPath) || fsPath;
		return {
			storageId,
			kind,
			uri,
			fsPath,
			dbPath,
			label: kind === 'folder' ? base : `${base.replace(/\.code-workspace$/i, '')} (Workspace)`,
			lastUsed: db.mtimeMs,
			isCurrent: storageId === currentStorageId,
			expectedId: storageIdFor(kind, fsPath, target),
		};
	} catch {
		return undefined; // no workspace.json / state.vscdb, unreadable, or the path is gone
	}
}

/**
 * The storage folder name VS Code uses for a local folder or .code-workspace file
 * (src/vs/platform/workspaces/node/workspaces.ts in the VS Code repo):
 *   folder:     md5(fsPath + salt), salt = inode (Linux), birthtime (macOS), floor(birthtimeMs) (Windows)
 *   workspace:  md5(fsPath), lower-cased except on Linux
 */
export function storageIdFor(kind: 'folder' | 'workspace', fsPath: string, stat: { ino: number; birthtime: Date; birthtimeMs: number }): string {
	const md5 = (text: string) => crypto.createHash('md5').update(text).digest('hex');
	if (kind === 'workspace') {
		return md5(process.platform === 'linux' ? fsPath : fsPath.toLowerCase());
	}
	const salt = process.platform === 'linux' ? stat.ino
		: process.platform === 'darwin' ? stat.birthtime.getTime()
			: Math.floor(stat.birthtimeMs);
	return md5(fsPath + (salt ? String(salt) : ''));
}
