// Runs inside the "Extension Templates" webview. Talks to src/templates/templatesPanel.ts
// through the messages in src/shared/protocol.ts. Builds DOM nodes directly (no innerHTML with
// data), so extension names and template names never need escaping.
import type { EditorOpenRequest, ExtensionInfo, ExtensionTemplate, HostMessage, TemplateExtension, WebviewMessage } from '../../shared/protocol';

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

	app.replaceChildren(...nodes([
		header,
		loadError && banner('error', `Could not load installed extensions: ${loadError}`),
		storeError && banner('error', storeError),
		body,
	]));
}

function renderTemplateCard(template: ExtensionTemplate, byId: Map<string, ExtensionInfo>): HTMLElement {
	const enabled = template.extensions.filter(e => e.enabled);
	const disabledCount = template.extensions.length - enabled.length;
	const preview = enabled.slice(0, 8);
	const more = enabled.length - preview.length;
	const updated = formatDate(template.updatedAt);

	return h('article', { className: 'template-card' },
		h('h2', { className: 'template-name', title: template.name }, template.name),
		h('p', { className: 'muted' }, `${enabled.length} enabled · ${disabledCount} disabled`),
		h('div', { className: 'icon-strip', 'aria-hidden': 'true' },
			...preview.map(e => {
				const info = byId.get(e.id);
				const icon = extensionIcon(info?.displayName ?? e.displayName, info?.iconUri, 'strip-icon');
				icon.title = info?.displayName ?? e.displayName;
				return icon;
			}),
			more > 0 && h('span', { className: 'strip-more' }, `+${more}`)),
		updated && h('p', { className: 'muted small' }, `Updated ${updated}`),
		// Phase 2 adds "Apply to workspace" to these actions.
		h('div', { className: 'card-actions' },
			h('button', { on: { click: () => send({ type: 'edit', templateId: template.id }) } }, 'Edit'),
			h('button', { className: 'danger', on: { click: () => send({ type: 'delete', templateId: template.id }) } }, 'Delete')));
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

send({ type: 'ready' });
