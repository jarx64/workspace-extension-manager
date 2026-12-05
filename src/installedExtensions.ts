import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DISABLED_KEY, parseEntries, readStateDb } from './stateDb';
import { errorMessage, exists, readJson } from './util';

// ---------------------------------------------------------------------------
// Locations (all derived from VS Code, so they work on Linux, macOS and Windows,
// and for Insiders, VSCodium, --user-data-dir and --extensions-dir)
// ---------------------------------------------------------------------------

// context.globalStorageUri = .../User/globalStorage/<publisher>.<extension-name>
//   Linux:   ~/.config/Code/User/globalStorage
//   macOS:   ~/Library/Application Support/Code/User/globalStorage
//   Windows: %APPDATA%\Code\User\globalStorage
export function getGlobalStateDbPath(context: vscode.ExtensionContext): string {
	return vscode.Uri.joinPath(context.globalStorageUri, '..', 'state.vscdb').fsPath;
}

// There is no API for the extensions folder, so use the folder that installed
// (non-built-in) extensions are loaded from. Falls back to <home>/<dataFolderName>/extensions,
// e.g. ~/.vscode/extensions, ~/.vscode-insiders/extensions, ~/.vscode-oss/extensions.
export async function findExtensionsDir(context: vscode.ExtensionContext): Promise<vscode.Uri> {
	const counts = new Map<string, { uri: vscode.Uri; count: number }>();
	for (const ext of vscode.extensions.all) {
		// Skip built-ins and this extension (under F5 it is loaded from the project folder).
		if (ext.packageJSON?.isBuiltin || ext.id === context.extension.id || ext.extensionUri.scheme !== 'file') {
			continue;
		}
		const parent = vscode.Uri.joinPath(ext.extensionUri, '..');
		const entry = counts.get(parent.toString()) ?? { uri: parent, count: 0 };
		entry.count++;
		counts.set(parent.toString(), entry);
	}
	const candidates = [...counts.values()].sort((a, b) => b.count - a.count).map(c => c.uri);
	for (const dir of candidates) {
		if (await exists(vscode.Uri.joinPath(dir, 'extensions.json'))) {
			return dir;
		}
	}
	return vscode.Uri.file(path.join(os.homedir(), await getDataFolderName(), 'extensions'));
}

// product.json's dataFolderName: ".vscode" for VS Code, ".vscode-insiders", ".vscode-oss" for VSCodium, ...
export async function getDataFolderName(): Promise<string> {
	try {
		const product = await readJson(vscode.Uri.file(path.join(vscode.env.appRoot, 'product.json')));
		const name = (product as { dataFolderName?: unknown })?.dataFolderName;
		if (typeof name === 'string' && name) {
			return name;
		}
	} catch {
		// fall through to the default
	}
	return '.vscode';
}

// ---------------------------------------------------------------------------
// Installed extensions
// ---------------------------------------------------------------------------

export interface InstalledExtension {
	id: string;
	uuid: string;
	displayName: string;
	icon?: vscode.Uri;
	// Listed in extensions.json but its folder / package.json is gone (VS Code shows such entries as invalid).
	manifestMissing?: boolean;
	version: string;
	enabled: boolean;
}

export type InstalledSection =
	| { kind: 'error'; profileName?: string; extensionsJsonPath?: string; globalDbPath?: string; message: string }
	| { kind: 'ok'; profileName: string; extensionsJsonPath: string; globalDbPath: string; extensions: InstalledExtension[]; resourceRoots: vscode.Uri[] };

// The folder an extensions.json entry is installed in: relativeLocation is relative to the
// extensions folder; location is a serialized URI ({ scheme, path, ... }).
export function extensionFolder(entry: { relativeLocation?: unknown; location?: unknown }, extensionsDir: vscode.Uri): vscode.Uri | undefined {
	if (typeof entry.relativeLocation === 'string' && entry.relativeLocation) {
		return vscode.Uri.joinPath(extensionsDir, entry.relativeLocation);
	}
	const location = entry.location as { scheme?: unknown; path?: unknown } | string | undefined;
	if (typeof location === 'string') {
		try {
			return vscode.Uri.parse(location, true);
		} catch {
			return undefined;
		}
	}
	if (location && typeof location.path === 'string') {
		return vscode.Uri.from({ scheme: typeof location.scheme === 'string' ? location.scheme : 'file', path: location.path });
	}
	return undefined;
}

export interface ManifestInfo {
	displayName: string;
	icon?: vscode.Uri;
}

// displayName and icon from the extension's own package.json. A displayName like "%extension.title%"
// is a placeholder resolved from package.nls.<language>.json, falling back to package.nls.json.
export async function readManifestInfo(folder: vscode.Uri): Promise<ManifestInfo | undefined> {
	let manifest: { displayName?: unknown; name?: unknown; icon?: unknown };
	try {
		manifest = ((await readJson(vscode.Uri.joinPath(folder, 'package.json'))) ?? {}) as typeof manifest;
	} catch {
		return undefined;
	}
	let displayName = typeof manifest.displayName === 'string' ? manifest.displayName.trim() : '';
	const placeholder = /^%(.+)%$/.exec(displayName);
	if (placeholder) {
		displayName = (await readNlsString(folder, placeholder[1])) ?? '';
	}
	if (!displayName && typeof manifest.name === 'string') {
		displayName = manifest.name;
	}
	const icon = typeof manifest.icon === 'string' && manifest.icon ? vscode.Uri.joinPath(folder, manifest.icon) : undefined;
	return { displayName, icon: icon && (await exists(icon)) ? icon : undefined };
}

export async function readNlsString(folder: vscode.Uri, key: string): Promise<string | undefined> {
	const language = vscode.env.language.toLowerCase();
	const files = language && language !== 'en' ? [`package.nls.${language}.json`, 'package.nls.json'] : ['package.nls.json'];
	for (const file of files) {
		try {
			const value = ((await readJson(vscode.Uri.joinPath(folder, file))) as Record<string, unknown> | undefined)?.[key];
			// Either "text" or { "message": "text", "comment": [...] }.
			if (typeof value === 'string') {
				return value;
			}
			const message = (value as { message?: unknown } | undefined)?.message;
			if (typeof message === 'string') {
				return message;
			}
		} catch {
			// missing or unreadable file: try the next one
		}
	}
	return undefined;
}

// context.globalStorageUri = <profileHome>/globalStorage/<extension>, where <profileHome> is
//   <User>                  for the Default profile (or a profile sharing its UI state), or
//   <User>/profiles/<id>    for any other profile.
export function getProfileLocation(context: vscode.ExtensionContext): { profileHome: vscode.Uri; profileId?: string } {
	const profileHome = vscode.Uri.joinPath(context.globalStorageUri, '..', '..');
	const profilesHome = vscode.Uri.joinPath(profileHome, '..');
	return path.posix.basename(profilesHome.path) === 'profiles'
		? { profileHome, profileId: path.posix.basename(profileHome.path) }
		: { profileHome };
}

// The <User> folder shared by all profiles, e.g. ~/.config/Code/User.
export function getUserDataDir(context: vscode.ExtensionContext): vscode.Uri {
	const { profileHome, profileId } = getProfileLocation(context);
	return profileId ? vscode.Uri.joinPath(profileHome, '..', '..') : profileHome;
}

export interface ProfileExtensions {
	profileName: string;
	extensionsJson: vscode.Uri;
	isDefaultList: boolean;
}

// The extensions.json of the profile this window uses. There is no API for the current
// profile, so it is derived from context.globalStorageUri (= <profile>/globalStorage/<extension>):
//   Default profile:       <User>/globalStorage/...         -> <extensionsDir>/extensions.json
//   Other profile <id>:    <User>/profiles/<id>/globalStorage/... -> <User>/profiles/<id>/extensions.json,
//                          unless the profile uses the Default profile's extensions.
// The profile list (names, "use Default" flags) is the userDataProfiles key of
// <User>/globalStorage/storage.json.
// Limitation: a profile that shares the Default profile's UI state also shares its globalStorageUri,
// so it cannot be told apart from Default and gets the Default profile's list.
export async function resolveProfileExtensions(context: vscode.ExtensionContext, extensionsDir: vscode.Uri): Promise<ProfileExtensions> {
	const defaultList: ProfileExtensions = {
		profileName: 'Default',
		extensionsJson: vscode.Uri.joinPath(extensionsDir, 'extensions.json'),
		isDefaultList: true,
	};
	const { profileHome, profileId } = getProfileLocation(context);
	if (!profileId) {
		return defaultList;
	}
	const profilesHome = vscode.Uri.joinPath(profileHome, '..');
	let stored: { name?: unknown; useDefaultFlags?: { extensions?: unknown } } | undefined;
	try {
		const state = (await readJson(vscode.Uri.joinPath(profilesHome, '..', 'globalStorage', 'storage.json'))) as { userDataProfiles?: unknown };
		const profiles = Array.isArray(state?.userDataProfiles) ? state.userDataProfiles : [];
		stored = profiles.find(p => {
			// location is stored relative to <User>/profiles (normally just the id), or as a URI.
			const location = (p ?? {}).location;
			const locationPath = typeof location === 'string' ? location : typeof location?.path === 'string' ? location.path : '';
			return path.posix.basename(locationPath) === profileId;
		});
	} catch (err) {
		console.error('Failed to read the profile list from storage.json:', err);
	}
	const name = typeof stored?.name === 'string' ? stored.name : profileId;

	if (stored?.useDefaultFlags?.extensions === true) {
		return { ...defaultList, profileName: `${name} (uses the Default profile's extensions)` };
	}
	return { profileName: name, extensionsJson: vscode.Uri.joinPath(profileHome, 'extensions.json'), isDefaultList: false };
}

// All extensions installed in the current profile (its extensions.json), marked enabled/disabled
// by the profile's global (all workspaces) disabled list in <profile>/globalStorage/state.vscdb.
export async function loadInstalledSection(context: vscode.ExtensionContext): Promise<InstalledSection> {
	let profileName: string | undefined;
	let extensionsJsonPath: string | undefined;
	let globalDbPath: string | undefined;
	try {
		const extensionsDir = await findExtensionsDir(context);
		const profile = await resolveProfileExtensions(context, extensionsDir);
		profileName = profile.profileName;
		extensionsJsonPath = profile.extensionsJson.fsPath;
		globalDbPath = getGlobalStateDbPath(context);
		console.log(`Profile: ${profileName}`);
		console.log(`Extensions manifest: ${extensionsJsonPath}`);
		console.log(`Global state DB: ${globalDbPath}`);

		// A profile that has never had an extension installed has no extensions.json yet.
		const manifest = !profile.isDefaultList && !(await exists(profile.extensionsJson))
			? []
			: await readJson(profile.extensionsJson);
		if (!Array.isArray(manifest)) {
			throw new Error('extensions.json is not a JSON array');
		}

		// Folders listed in .obsolete were uninstalled or replaced and are waiting to be deleted.
		let obsolete: Record<string, unknown> = {};
		const obsoleteUri = vscode.Uri.joinPath(extensionsDir, '.obsolete');
		if (await exists(obsoleteUri)) {
			obsolete = ((await readJson(obsoleteUri)) ?? {}) as Record<string, unknown>;
		}

		// A new profile may not have its state.vscdb yet, which means nothing is disabled.
		const disabledRow = fs.existsSync(globalDbPath) ? readStateDb(globalDbPath, [DISABLED_KEY])[0] : undefined;
		const disabled = disabledRow ? parseEntries(disabledRow.value) : [];
		const disabledIds = new Set(disabled.map(e => e.id.toLowerCase()));
		const disabledUuids = new Set(disabled.map(e => e.uuid).filter(Boolean));

		const byId = new Map<string, InstalledExtension>();
		const folders = new Map<string, vscode.Uri>();
		for (const item of manifest) {
			const entry = (item ?? {}) as {
				identifier?: { id?: unknown; uuid?: unknown };
				version?: unknown;
				relativeLocation?: unknown;
				location?: unknown;
			};
			const id = typeof entry.identifier?.id === 'string' ? entry.identifier.id : '';
			if (!id || (typeof entry.relativeLocation === 'string' && obsolete[entry.relativeLocation])) {
				continue;
			}
			const uuid = typeof entry.identifier?.uuid === 'string' ? entry.identifier.uuid : '';
			const isDisabled = disabledIds.has(id.toLowerCase()) || (uuid !== '' && disabledUuids.has(uuid));
			byId.set(id.toLowerCase(), { id, uuid, displayName: id, version: String(entry.version ?? ''), enabled: !isDisabled });
			const folder = extensionFolder(entry, extensionsDir);
			if (folder) {
				folders.set(id.toLowerCase(), folder);
			} else {
				folders.delete(id.toLowerCase());
			}
		}

		// Name and icon from each extension's package.json, read in parallel.
		await Promise.all([...byId].map(async ([key, ext]) => {
			const folder = folders.get(key);
			const info = folder ? await readManifestInfo(folder) : undefined;
			if (info) {
				ext.displayName = info.displayName || ext.id;
				ext.icon = info.icon;
			} else {
				ext.manifestMissing = true;
			}
		}));
		// The webview may only load icons from these folders.
		const resourceRoots = [...byId].filter(([, ext]) => ext.icon).map(([key]) => folders.get(key)!);

		const extensions = [...byId.values()].sort((a, b) =>
			a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
		console.log(`Installed extensions: ${extensions.length} (${extensions.filter(e => !e.enabled).length} disabled globally)`);
		return { kind: 'ok', profileName, extensionsJsonPath, globalDbPath, extensions, resourceRoots };
	} catch (err) {
		console.error('Failed to load installed extensions:', err);
		return { kind: 'error', profileName, extensionsJsonPath, globalDbPath, message: errorMessage(err) };
	}
}
