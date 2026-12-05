// Types shared by the extension host (src/templates) and the templates webview (src/webview).
// Types only: this file must not import 'vscode' or Node modules.

/** One extension's state in a template, as stored in templates.json. */
export interface TemplateExtension {
	/** Extension ID as VS Code stores it (lower case), e.g. "dbaeumer.vscode-eslint". */
	id: string;
	/** Marketplace UUID; empty for extensions installed from a VSIX without one. */
	uuid: string;
	/** Kept so the template can name extensions that are not installed in the current profile. */
	displayName: string;
	enabled: boolean;
}

export interface ExtensionTemplate {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
	extensions: TemplateExtension[];
}

/** An installed extension of the current profile, as sent to the webview. */
export interface ExtensionInfo {
	id: string;
	uuid: string;
	displayName: string;
	/** Webview URI of the icon, if the extension has one. */
	iconUri?: string;
	globallyEnabled: boolean;
	manifestMissing: boolean;
}

export interface EditorOpenRequest {
	mode: 'create' | 'edit';
	/** Set when editing. */
	templateId?: string;
	name: string;
	/** Saved states (edit) or the starting states (create). */
	extensions: TemplateExtension[];
}

/** Messages from the extension host to the webview. */
export type HostMessage =
	| { type: 'init'; profileName: string; extensions: ExtensionInfo[]; templates: ExtensionTemplate[]; loadError?: string; storeError?: string }
	| { type: 'templates'; templates: ExtensionTemplate[]; storeError?: string }
	| { type: 'openEditor'; request: EditorOpenRequest }
	| { type: 'saved' }
	| { type: 'saveFailed'; message: string }
	| { type: 'discardConfirmed' };

/** Messages from the webview to the extension host. */
export type WebviewMessage =
	| { type: 'ready' }
	| { type: 'create' }
	| { type: 'edit'; templateId: string }
	| { type: 'delete'; templateId: string }
	| { type: 'save'; templateId?: string; name: string; extensions: TemplateExtension[] }
	| { type: 'confirmDiscard' };
