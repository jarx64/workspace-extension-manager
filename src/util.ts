import * as vscode from 'vscode';

export async function exists(uri: vscode.Uri): Promise<boolean> {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

export async function readJson(uri: vscode.Uri): Promise<unknown> {
	const bytes = await vscode.workspace.fs.readFile(uri);
	// Some extensions ship package.json / package.nls.json with a byte order mark.
	return JSON.parse(new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, ''));
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}
