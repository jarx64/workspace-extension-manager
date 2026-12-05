// Runs inside the "Extension Templates" webview. Talks to src/templates/templatesPanel.ts
// through the messages in src/shared/protocol.ts. Builds DOM nodes directly (no innerHTML with
// data), so extension names and template names never need escaping.
import type {
	ApplicationInfo, ApplicationStatus, EditorOpenRequest, ExtensionInfo, ExtensionTemplate, HostMessage, TemplateExtension, WebviewMessage,
	WorkspaceInfo, WorkspacesData,
} from '../../shared/protocol';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();

function send(message: WebviewMessage): void {
	vscode.postMessage(message);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type Filter = 'all' | 'enabled' | 'disabled';

interface Draft {
	mode: 'create' | 'edit';
	templateId?: string;
	name: string;
	initialName: string;
	/** Installed extension id -> enabled in this template. */
	states: Map<string, boolean>;
	initialStates: Map<string, boolean>;
	/** Installed extensions the saved template doesn't mention yet (installed after it was saved). */
	newIds: Set<string>;
	/** Template entries for extensions not installed in this profile; saved back unchanged. */
	notInstalled: TemplateExtension[];
	search: string;
	filter: Filter;
	saving: boolean;
	error?: string;
}

let profileName = '';
let extensions: ExtensionInfo[] = [];
let templates: ExtensionTemplate[] = [];
let loadError: string | undefined;
let storeError: string | undefined;
let initialized = false;
let draft: Draft | undefined;
let workspaces: WorkspaceInfo[] = [];
let applications: ApplicationInfo[] = [];
let restartPending = 0;
let workspacesError: string | undefined;
let workspaceSearch = '';

const app = document.getElementById('app')!;

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

type Child = Node | string | false | null | undefined;
type Handlers = { [event: string]: (event: Event) => void };
/** Attributes (false/undefined are left out, true sets an empty attribute), plus event handlers in `on`. */
type Props = { on?: Handlers; [attribute: string]: string | boolean | undefined | Handlers };

/** Drops the false/null/undefined that conditional children produce. */
function nodes(children: Child[]): (Node | string)[] {
	return children.filter((child): child is Node | string => child !== false && child !== null && child !== undefined);
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (key === 'on' || value === undefined || value === false || typeof value === 'object') {
			continue;
		}
		if (key === 'className') {
			el.className = String(value);
		} else {
			el.setAttribute(key, value === true ? '' : String(value));
		}
	}
	for (const [event, handler] of Object.entries(props.on ?? {})) {
		el.addEventListener(event, handler);
	}
	el.append(...nodes(children));
	return el;
}

function extensionIcon(name: string, iconUri: string | undefined, className: string): HTMLElement {
	if (iconUri) {
		return h('img', { className, src: iconUri, alt: '' });
	}
	return h('span', { className: `${className} placeholder`, 'aria-hidden': 'true' }, (name.trim()[0] ?? '?').toUpperCase());
}

function banner(kind: 'error' | 'warning', text: string): HTMLElement {
	return h('div', { className: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function formatDate(iso: string): string {
	const date = new Date(iso);
	return isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function relativeDay(ms: number): string {
	const days = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / 86_400_000);
	if (days <= 0) {
		return 'today';
	}
	if (days === 1) {
		return 'yesterday';
	}
	if (days < 30) {
		return `${days} days ago`;
	}
	return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function startOfDay(ms: number): number {
	const date = new Date(ms);
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

function sameName(a: string, b: string): boolean {
	return a.trim().localeCompare(b.trim(), undefined, { sensitivity: 'accent' }) === 0;
}

// ---------------------------------------------------------------------------
// List view
// ---------------------------------------------------------------------------

function renderList(): void {
	const byId = new Map(extensions.map(e => [e.id, e]));
	const createButton = () => h('button', { className: 'primary', on: { click: () => send({ type: 'create' }) } }, 'Create New Template');

	const header = h('header', { className: 'page-header' },
		h('div', {},
			h('h1', {}, 'Extension Templates'),
			h('p', { className: 'muted' }, `Profile: ${profileName} · ${plural(extensions.length, 'installed extension')}`)),
		createButton());

	let body: HTMLElement;
	if (templates.length === 0) {
		body = h('div', { className: 'empty' },
			h('h2', {}, 'No templates yet'),
			h('p', { className: 'muted' }, 'A template is a named set of extensions to enable or disable, for example "Web development" or "Python only". Templates are shared by all your profiles.'),
			!storeError && createButton());
	} else {
		body = h('div', { className: 'template-grid' }, ...templates.map(t => renderTemplateCard(t, byId)));
	}

	// Re-rendering replaces the search box; put the cursor back if it was there.
	const searchHadFocus = document.activeElement?.id === 'workspace-search';

	app.replaceChildren(...nodes([
		header,
		restartPending > 0 && renderRestartBanner(),
		loadError && banner('error', `Could not load installed extensions: ${loadError}`),
		storeError && banner('error', storeError),
		body,
		renderAppliedSection(),
		renderWorkspacesSection(),
	]));

	if (searchHadFocus) {
		const search = document.querySelector<HTMLInputElement>('#workspace-search');
		search?.focus();
		search?.setSelectionRange(search.value.length, search.value.length);
	}
}

function renderRestartBanner(): HTMLElement {
	return h('div', { className: 'banner restart', role: 'status' },
		h('div', {},
			h('strong', {}, `${plural(restartPending, 'workspace')} changed. Restart needed.`),
			h('p', {}, 'VS Code reads workspace settings only when it starts. Quit VS Code (all windows) and start it again for the change to take effect.')),
		h('button', { className: 'primary', on: { click: () => send({ type: 'quitVsCode' }) } }, 'Quit VS Code'));
}

const STATUS_TEXT: Record<ApplicationStatus, { label: string; kind: string; tip: string }> = {
	restartPending: { label: 'Restart needed', kind: 'warning', tip: 'Applied in this session. Quit VS Code (all windows) and start it again for it to take effect.' },
	templateUpdated: { label: 'Template updated since', kind: 'info', tip: 'The template was edited after it was applied. Re-apply to use the latest version.' },
	templateDeleted: { label: 'Template deleted', kind: 'error', tip: 'The template no longer exists. The workspace keeps the settings that were applied.' },
	changedOutside: { label: 'Changed since applied', kind: 'warning', tip: 'Extensions were enabled or disabled for this workspace after the template was applied (for example in the Extensions view).' },
};

function pill(text: string, kind: string, title?: string): HTMLElement {
	return h('span', { className: `pill ${kind}`, title }, text);
}

function workspaceTitle(workspace: WorkspaceInfo): HTMLElement {
	return h('div', { className: 'ws-title' },
		h('div', { className: 'ws-name-row' },
			h('span', { className: 'ws-name', title: workspace.label }, workspace.label),
			workspace.isCurrent && h('span', { className: 'tag current-tag' }, 'This window'),
			workspace.kind === 'workspace' && h('span', { className: 'tag subtle' }, 'Workspace file')),
		// <bdi dir="ltr"> keeps the path's own order inside the right-to-left box that puts "…" at the start.
		h('div', { className: 'ws-path', title: workspace.path }, h('bdi', { dir: 'ltr' }, workspace.path)));
}

function renderAppliedSection(): HTMLElement {
	const byId = new Map(workspaces.map(w => [w.storageId, w]));
	const rows = applications
		.map(a => ({ application: a, workspace: byId.get(a.storageId) }))
		.filter((r): r is { application: ApplicationInfo; workspace: WorkspaceInfo } => !!r.workspace)
		.sort((a, b) => Number(b.workspace.isCurrent) - Number(a.workspace.isCurrent) || b.application.appliedAt.localeCompare(a.application.appliedAt));

	return h('section', { className: 'section' },
		h('div', { className: 'section-header' },
			h('h2', {}, 'Applied Templates', h('span', { className: 'count' }, ` (${rows.length})`)),
			h('p', { className: 'muted' }, 'Workspaces managed by this extension.')),
		rows.length === 0
			? h('p', { className: 'muted empty-row' }, 'No templates applied yet. Use "Apply to…" on a template, or "Apply template…" on a workspace below.')
			: h('div', { className: 'ws-list' }, ...rows.map(({ application, workspace }) => {
				const deleted = application.statuses.includes('templateDeleted');
				return h('div', { className: `ws-row${workspace.isCurrent ? ' current' : ''}` },
					workspaceTitle(workspace),
					h('div', { className: 'ws-template' },
						h('div', {}, h('span', { className: 'muted' }, 'Template: '), h('strong', {}, application.templateName)),
						h('div', { className: 'muted small' }, `Applied ${formatDate(application.appliedAt)}`)),
					h('div', { className: 'ws-status' },
						...(application.statuses.length
							? application.statuses.map(st => pill(STATUS_TEXT[st].label, STATUS_TEXT[st].kind, STATUS_TEXT[st].tip))
							: [pill('Up to date', 'ok', 'The workspace has the settings this template wrote.')])),
					h('div', { className: 'ws-actions' },
						h('button', {
							disabled: deleted, title: deleted ? 'The template no longer exists' : 'Write the template again',
							on: { click: () => send({ type: 'reapply', storageId: workspace.storageId }) },
						}, 'Re-apply'),
						h('button', { on: { click: () => send({ type: 'pickTemplateFor', storageId: workspace.storageId }) } }, 'Change template…'),
						h('button', { className: 'danger', on: { click: () => send({ type: 'removeApplication', storageId: workspace.storageId }) } }, 'Remove')));
			})));
}

function renderWorkspacesSection(): HTMLElement {
	const managed = new Map(applications.map(a => [a.storageId, a]));
	const list = h('div', { className: 'ws-list' });
	const count = h('span', { className: 'count' });

	const renderRows = () => {
		const query = workspaceSearch.trim().toLowerCase();
		const shown = workspaces.filter(w => !query || w.label.toLowerCase().includes(query) || w.path.toLowerCase().includes(query));
		count.textContent = ` (${query ? `${shown.length} of ` : ''}${workspaces.length})`;
		list.replaceChildren(...(shown.length ? shown.map(workspace => {
			const application = managed.get(workspace.storageId);
			return h('div', { className: `ws-row${workspace.isCurrent ? ' current' : ''}` },
				workspaceTitle(workspace),
				h('div', { className: 'ws-meta muted small' }, `Last used ${relativeDay(workspace.lastUsed)}`),
				h('div', { className: 'ws-status' },
					application
						? pill(`Managed: ${application.templateName}`, 'ok', `Template applied ${formatDate(application.appliedAt)}`)
						: pill('Unmanaged', 'muted', 'No template applied by this extension')),
				h('div', { className: 'ws-actions' },
					h('button', {
						className: workspace.isCurrent ? 'primary' : '',
						disabled: templates.length === 0, title: templates.length === 0 ? 'Create a template first' : undefined,
						on: { click: () => send({ type: 'pickTemplateFor', storageId: workspace.storageId }) },
					}, 'Apply template…')));
		}) : [h('p', { className: 'muted empty-row' }, workspaces.length ? 'No workspaces match.' : 'No workspaces found.')]));
	};
	renderRows();

	const search = h('input', {
		id: 'workspace-search', type: 'search', className: 'search', placeholder: 'Search workspaces by name or path',
		'aria-label': 'Search workspaces', value: workspaceSearch,
		on: {
			input: event => {
				workspaceSearch = (event.target as HTMLInputElement).value;
				renderRows();
			},
		},
	});

	return h('section', { className: 'section' },
		h('div', { className: 'section-header' },
			h('h2', {}, 'All Workspaces', count),
			h('p', { className: 'muted' }, 'Folders and workspace files VS Code has opened that still exist. The current window\'s workspace is first.')),
		workspacesError && banner('error', `Could not list workspaces: ${workspacesError}`),
		h('div', { className: 'toolbar' }, search),
		list);
}

function renderTemplateCard(template: ExtensionTemplate, byId: Map<string, ExtensionInfo>): HTMLElement {
	const enabled = template.extensions.filter(e => e.enabled);
	const disabledCount = template.extensions.length - enabled.length;
	const preview = enabled.slice(0, 8);
	const more = enabled.length - preview.length;
	const updated = formatDate(template.updatedAt);
	const appliedCount = applications.filter(a => a.templateId === template.id).length;
	const current = workspaces.find(w => w.isCurrent);

	return h('article', { className: 'template-card' },
		h('div', { className: 'template-card-header' },
			h('h2', { className: 'template-name', title: template.name }, template.name),
			h('div', { className: 'card-tools' },
				h('button', { className: 'link', on: { click: () => send({ type: 'edit', templateId: template.id }) } }, 'Edit'),
				h('button', { className: 'link danger', on: { click: () => send({ type: 'delete', templateId: template.id }) } }, 'Delete'))),
		h('p', { className: 'muted' }, `${enabled.length} enabled · ${disabledCount} disabled`),
		h('div', { className: 'icon-strip', 'aria-hidden': 'true' },
			...preview.map(e => {
				const info = byId.get(e.id);
				const icon = extensionIcon(info?.displayName ?? e.displayName, info?.iconUri, 'strip-icon');
				icon.title = info?.displayName ?? e.displayName;
				return icon;
			}),
			more > 0 && h('span', { className: 'strip-more' }, `+${more}`)),
		h('p', { className: 'muted small' }, nodes([
			updated && `Updated ${updated}`,
			updated && ' · ',
			appliedCount ? `Applied to ${plural(appliedCount, 'workspace')}` : 'Not applied yet',
		]).join('')),
		h('div', { className: 'card-apply' },
			h('button', {
				className: 'primary', disabled: !current,
				title: current ? `Apply to "${current.label}" (this window)` : 'No folder or workspace is open in this window',
				on: { click: () => send({ type: 'applyToCurrent', templateId: template.id }) },
			}, 'Apply to this workspace'),
			h('button', { title: 'Choose a workspace', on: { click: () => send({ type: 'applyToPicked', templateId: template.id }) } }, 'Apply to…')));
}

// ---------------------------------------------------------------------------
// Editor view
// ---------------------------------------------------------------------------

function openEditor(request: EditorOpenRequest): void {
	const byId = new Map(request.extensions.map(e => [e.id.toLowerCase(), e]));
	const byUuid = new Map(request.extensions.filter(e => e.uuid).map(e => [e.uuid, e]));
	const states = new Map<string, boolean>();
	const newIds = new Set<string>();
	const matched = new Set<TemplateExtension>();
	for (const ext of extensions) {
		const saved = byId.get(ext.id) ?? (ext.uuid ? byUuid.get(ext.uuid) : undefined);
		if (saved) {
			matched.add(saved);
			states.set(ext.id, saved.enabled);
		} else {
			// Not in the template yet: start from the current global state.
			states.set(ext.id, ext.globallyEnabled);
			newIds.add(ext.id);
		}
	}
	draft = {
		mode: request.mode,
		templateId: request.templateId,
		name: request.name,
		initialName: request.name,
		states,
		initialStates: new Map(states),
		newIds: request.mode === 'edit' ? newIds : new Set(),
		notInstalled: request.extensions.filter(e => !matched.has(e)),
		search: '',
		filter: 'all',
		saving: false,
	};
	renderEditor();
	window.scrollTo(0, 0);
	document.querySelector<HTMLInputElement>('#template-name')?.focus();
}

function isDirty(d: Draft): boolean {
	if (d.mode === 'create' || d.name.trim() !== d.initialName.trim()) {
		return true;
	}
	for (const [id, enabled] of d.states) {
		if (d.initialStates.get(id) !== enabled) {
			return true;
		}
	}
	return false;
}

function nameProblem(d: Draft): string | undefined {
	const name = d.name.trim();
	if (!name) {
		return 'Enter a name for the template.';
	}
	if (templates.some(t => t.id !== d.templateId && sameName(t.name, name))) {
		return `A template named "${name}" already exists.`;
	}
	return undefined;
}

function visibleExtensions(d: Draft): ExtensionInfo[] {
	const query = d.search.trim().toLowerCase();
	return extensions.filter(ext => {
		const enabled = d.states.get(ext.id) ?? false;
		if (d.filter === 'enabled' && !enabled) {
			return false;
		}
		if (d.filter === 'disabled' && enabled) {
			return false;
		}
		return !query || ext.displayName.toLowerCase().includes(query) || ext.id.includes(query);
	});
}

// The editor is rendered once; typing and toggling update only the parts that change,
// so the search box and name field keep focus.
const editorParts: {
	dirtyDot?: HTMLElement;
	nameError?: HTMLElement;
	saveButton?: HTMLButtonElement;
	saveError?: HTMLElement;
	deletedWarning?: HTMLElement;
	counts?: HTMLElement;
	grid?: HTMLElement;
	filterButtons?: Map<Filter, HTMLButtonElement>;
} = {};

function renderEditor(): void {
	const d = draft!;
	const nameInput = h('input', {
		id: 'template-name', type: 'text', className: 'name-input', value: d.name,
		'aria-label': 'Template name', maxlength: '100', spellcheck: 'false',
		on: {
			input: event => {
				d.name = (event.target as HTMLInputElement).value;
				updateEditorStatus();
			},
			keydown: event => {
				if ((event as KeyboardEvent).key === 'Enter') {
					save();
				}
			},
		},
	});
	editorParts.dirtyDot = h('span', { className: 'dirty-dot', title: 'Unsaved changes', 'aria-label': 'Unsaved changes' }, '●');
	editorParts.nameError = h('p', { className: 'field-error', role: 'alert' });
	editorParts.saveButton = h('button', { className: 'primary', on: { click: save } }, 'Save');
	editorParts.saveError = h('div');
	editorParts.deletedWarning = h('div');
	editorParts.counts = h('span', { className: 'muted counts', 'aria-live': 'polite' });
	editorParts.grid = h('div', { className: 'ext-grid' });

	const header = h('header', { className: 'editor-header' },
		h('button', { className: 'link back', on: { click: leaveEditor } }, '← Templates'),
		h('div', { className: 'name-row' },
			h('label', { className: 'muted small', for: 'template-name' }, d.mode === 'create' ? 'New template' : 'Edit template'),
			h('div', { className: 'name-field' }, nameInput, editorParts.dirtyDot),
			editorParts.nameError),
		h('div', { className: 'editor-actions' },
			editorParts.saveButton,
			h('button', { on: { click: leaveEditor } }, 'Cancel')));

	const search = h('input', {
		type: 'search', className: 'search', placeholder: 'Search extensions', 'aria-label': 'Search extensions', value: d.search,
		on: {
			input: event => {
				d.search = (event.target as HTMLInputElement).value;
				renderGrid();
			},
		},
	});

	editorParts.filterButtons = new Map();
	const filters = h('div', { className: 'segmented', role: 'group', 'aria-label': 'Show' },
		...(['all', 'enabled', 'disabled'] as Filter[]).map(filter => {
			const button = h('button', {
				on: {
					click: () => {
						d.filter = filter;
						renderGrid();
					},
				},
			}, filter[0].toUpperCase() + filter.slice(1));
			editorParts.filterButtons!.set(filter, button);
			return button;
		}));

	const toolbar = h('div', { className: 'toolbar' },
		search,
		filters,
		h('div', { className: 'bulk' },
			h('button', { title: 'Enable every extension shown below', on: { click: () => setVisible(true) } }, 'Enable all'),
			h('button', { title: 'Disable every extension shown below', on: { click: () => setVisible(false) } }, 'Disable all')),
		editorParts.counts);

	const notInstalled = d.notInstalled.length > 0 && h('details', { className: 'not-installed' },
		h('summary', {}, `Not installed in this profile (${d.notInstalled.length})`),
		h('p', { className: 'muted small' }, 'These are part of the template but not installed in this profile. They are kept as they are when you save.'),
		h('ul', {}, ...d.notInstalled.map(e => h('li', {},
			h('span', { className: `state-pill ${e.enabled ? 'on' : 'off'}` }, e.enabled ? 'Enabled' : 'Disabled'),
			' ', e.displayName, ' ', h('span', { className: 'mono muted small' }, e.id)))));

	app.replaceChildren(...nodes([
		header,
		editorParts.saveError,
		editorParts.deletedWarning,
		loadError && banner('error', `Could not load installed extensions: ${loadError}`),
		toolbar,
		notInstalled,
		extensions.length === 0 ? h('p', { className: 'muted' }, 'No installed extensions found.') : editorParts.grid,
	]));
	renderGrid();
	updateEditorStatus();
}

function renderGrid(): void {
	const d = draft!;
	for (const [filter, button] of editorParts.filterButtons ?? []) {
		button.classList.toggle('selected', d.filter === filter);
		button.setAttribute('aria-pressed', String(d.filter === filter));
	}
	const visible = visibleExtensions(d);
	editorParts.grid!.replaceChildren(...(visible.length
		? visible.map(renderExtensionCard)
		: [h('p', { className: 'muted no-results' }, 'No extensions match.')]));
	updateCounts();
}

function renderExtensionCard(ext: ExtensionInfo): HTMLElement {
	const d = draft!;
	const enabled = d.states.get(ext.id) ?? false;
	const toggle = h('button', {
		className: 'switch', role: 'switch', 'aria-checked': String(enabled),
		'aria-label': `${ext.displayName} enabled`, title: enabled ? 'Enabled: click to disable' : 'Disabled: click to enable',
	}, h('span', { className: 'knob' }));

	const card = h('div', { className: `ext-card${enabled ? '' : ' off'}`, 'data-id': ext.id },
		extensionIcon(ext.displayName, ext.iconUri, 'ext-icon'),
		h('div', { className: 'ext-text' },
			h('div', { className: 'ext-name', title: ext.displayName },
				h('span', { className: 'ext-name-text' }, ext.displayName),
				d.newIds.has(ext.id) && h('span', { className: 'tag', title: 'Installed after this template was saved' }, 'New')),
			h('div', { className: 'ext-id', title: ext.id }, ext.id),
			ext.manifestMissing && h('div', { className: 'ext-missing' }, 'Files missing on disk')),
		toggle);

	// The whole card is a click target; the switch is the keyboard target (Enter/Space click it).
	card.addEventListener('click', () => {
		const next = !(d.states.get(ext.id) ?? false);
		d.states.set(ext.id, next);
		card.classList.toggle('off', !next);
		toggle.setAttribute('aria-checked', String(next));
		toggle.title = next ? 'Enabled: click to disable' : 'Disabled: click to enable';
		if (d.filter !== 'all') {
			renderGrid(); // the card no longer matches the filter
		} else {
			updateCounts();
		}
		updateEditorStatus();
	});
	return card;
}

function setVisible(enabled: boolean): void {
	const d = draft!;
	for (const ext of visibleExtensions(d)) {
		d.states.set(ext.id, enabled);
	}
	renderGrid();
	updateEditorStatus();
}

function updateCounts(): void {
	const d = draft!;
	let enabled = 0;
	for (const value of d.states.values()) {
		enabled += value ? 1 : 0;
	}
	const shown = visibleExtensions(d).length;
	const total = d.states.size;
	editorParts.counts!.textContent = `${enabled} enabled · ${total - enabled} disabled${shown !== total ? ` · showing ${shown}` : ''}`;
}

function updateEditorStatus(): void {
	const d = draft!;
	const problem = nameProblem(d);
	editorParts.nameError!.textContent = problem && d.name !== d.initialName ? problem : '';
	editorParts.dirtyDot!.hidden = !isDirty(d);
	editorParts.saveButton!.disabled = d.saving || !!problem;
	editorParts.saveButton!.textContent = d.saving ? 'Saving…' : 'Save';
	editorParts.saveError!.replaceChildren(...(d.error ? [banner('error', d.error)] : []));
	const deleted = d.mode === 'edit' && !templates.some(t => t.id === d.templateId);
	editorParts.deletedWarning!.replaceChildren(...(deleted
		? [banner('warning', 'This template was deleted in another window. Saving will fail; go back to the list to create it again.')]
		: []));
}

function save(): void {
	const d = draft!;
	if (d.saving || nameProblem(d)) {
		updateEditorStatus();
		return;
	}
	d.saving = true;
	d.error = undefined;
	updateEditorStatus();
	const byId = new Map(extensions.map(e => [e.id, e]));
	const payload: TemplateExtension[] = [...d.states].map(([id, enabled]) => {
		const ext = byId.get(id)!;
		return { id, uuid: ext.uuid, displayName: ext.displayName, enabled };
	});
	send({ type: 'save', templateId: d.templateId, name: d.name.trim(), extensions: [...payload, ...d.notInstalled] });
}

function leaveEditor(): void {
	if (draft && isDirty(draft)) {
		send({ type: 'confirmDiscard' }); // the host asks; webviews cannot show confirm()
		return;
	}
	closeEditor();
}

function closeEditor(): void {
	draft = undefined;
	renderList();
	window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Messages from the extension host
// ---------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
	const message = event.data;
	switch (message.type) {
		case 'init':
			setWorkspacesData(message);
			profileName = message.profileName;
			extensions = message.extensions;
			templates = message.templates;
			loadError = message.loadError;
			storeError = message.storeError;
			// Re-running the command while editing refreshes the data but keeps the draft.
			if (!draft || !initialized) {
				renderList();
			}
			initialized = true;
			break;
		case 'templates':
			templates = message.templates;
			storeError = message.storeError;
			if (draft) {
				updateEditorStatus();
			} else {
				renderList();
			}
			break;
		case 'workspaces':
			setWorkspacesData(message);
			if (!draft) {
				renderList();
			}
			break;
		case 'openEditor':
			openEditor(message.request);
			break;
		case 'saved':
			closeEditor();
			break;
		case 'saveFailed':
			if (draft) {
				draft.saving = false;
				draft.error = message.message;
				updateEditorStatus();
			}
			break;
		case 'discardConfirmed':
			closeEditor();
			break;
	}
});

function setWorkspacesData(data: WorkspacesData): void {
	workspaces = data.workspaces;
	applications = data.applications;
	restartPending = data.restartPending;
	workspacesError = data.workspacesError;
}

send({ type: 'ready' });
