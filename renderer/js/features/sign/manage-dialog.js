// "Manage Signatures" — gallery of the saved signatures, initials and stamps: use, rename, delete (with
// confirmation), set as default, create new ones.
//
//   openManageDialog(ctx, library, { canUse, create(kind) }) → Promise<{ use: item } | null>

import { el } from '../../core/util.js';
import { KINDS, KIND_LABEL, KIND_ICON, MAX_ITEMS } from './library.js';
import { LEGAL_NOTE } from './create-dialog.js';

const SECTION_TITLE = { signature: 'Signatures', initials: 'Initials', stamp: 'Stamps' };
const ADD_LABEL = { signature: 'Create Signature', initials: 'Create Initials', stamp: 'Add Stamp' };
const EMPTY_TEXT = {
  signature: 'No saved signatures yet.',
  initials: 'No saved initials yet.',
  stamp: 'No saved stamps yet. Upload your company stamp image.',
};

export function openManageDialog(ctx, library, opts = {}) {
  const { ui, util } = ctx;
  const body = el('div.sign-manage');
  let api = null;
  let outcome = null;

  function card(item) {
    const thumb = el('div.sign-card-thumb', el('img', { src: library.url(item), alt: '', draggable: false }));
    const name = el('div.sign-card-name.truncate', { text: item.name });
    const meta = el('div.sign-card-meta', item.isDefault ? el('span.badge.badge-accent', { text: 'Default' }) : null, el('span.subtle', { text: util.formatRelativeTime(item.createdAt) }));

    const starBtn = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: 'default' }, class: item.isDefault ? 'is-active' : '', 'aria-pressed': String(item.isDefault) }, ui.icon('star'));
    ui.setTip(starBtn, item.isDefault ? 'This is the default for its type' : 'Set as default');
    starBtn.addEventListener('click', () => library.setDefault(item.id));

    const renameBtn = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: 'rename' } }, ui.icon('pencil'));
    ui.setTip(renameBtn, 'Rename');
    renameBtn.addEventListener('click', async () => {
      const value = await ui.prompt('Name', { title: 'Rename', value: item.name, okLabel: 'Save', validate: (v) => (String(v).trim().length > 60 ? 'Names can be up to 60 characters.' : null) });
      if (value !== null) await library.rename(item.id, value);
    });

    const deleteBtn = el('button.btn.btn-icon.btn-sm', { type: 'button', dataset: { action: 'delete' } }, ui.icon('trash-2'));
    ui.setTip(deleteBtn, 'Remove from library');
    deleteBtn.addEventListener('click', async () => {
      const ok = await ui.confirm(`Remove “${item.name}” from the library?`, {
        title: `Delete ${KIND_LABEL[item.kind]}`,
        detail: 'Copies already placed in documents are not removed. This cannot be undone.',
        okLabel: 'Delete',
        danger: true,
      });
      if (ok) await library.remove(item.id);
    });

    const actions = el('div.sign-card-actions', starBtn, renameBtn, deleteBtn);
    if (opts.canUse) {
      const useBtn = el('button.btn.btn-sm.btn-primary.sign-card-use', { type: 'button', dataset: { action: 'use' }, text: 'Use' });
      ui.setTip(useBtn, 'Place in the open document');
      useBtn.addEventListener('click', () => {
        outcome = { use: item };
        api.close('use');
      });
      actions.prepend(el('span.grow'));
      actions.prepend(useBtn);
    }
    return el('div.sign-card', { dataset: { id: item.id, kind: item.kind } }, thumb, el('div.sign-card-info', name, meta), actions);
  }

  function render() {
    body.replaceChildren();
    const full = library.size >= MAX_ITEMS;
    for (const kind of KINDS) {
      const items = library.list(kind);
      const addBtn = el('button.btn.btn-sm.sign-manage-add', { type: 'button', dataset: { kind }, disabled: full }, ui.icon('plus'), el('span', { text: ADD_LABEL[kind] }));
      if (full) ui.setTip(addBtn, `Library full (${MAX_ITEMS} items). Delete unused ones.`);
      addBtn.addEventListener('click', async () => {
        if (typeof opts.create === 'function') await opts.create(kind);
      });
      const head = el('div.sign-manage-head', ui.icon(KIND_ICON[kind]), el('h3', { text: SECTION_TITLE[kind] }), el('span.badge', { text: String(items.length) }), el('span.grow'), addBtn);
      const grid = items.length ? el('div.sign-grid', items.map(card)) : el('div.sign-manage-empty', { text: EMPTY_TEXT[kind] });
      body.append(el('section.sign-manage-section', { dataset: { kind } }, head, grid));
    }
    if (library.repaired) {
      body.append(el('div.form-info.is-warning', ui.icon('triangle-alert'), el('span', { text: `${library.repaired} damaged library item(s) skipped while loading.` })));
    }
    body.append(el('div.form-info.sign-legal', ui.icon('info'), el('span', { text: LEGAL_NOTE })));
  }

  const off = ctx.bus.on('sign:library', render);
  const promise = ui.dialog({
    title: 'Manage Signatures',
    width: 760,
    className: 'dlg-sign-manage',
    body,
    buttons: [{ id: 'close', label: 'Close', primary: true }],
    footerNote: 'Stored on this computer only.',
    onOpen(dialogApi) {
      api = dialogApi;
      render();
      library.ready.then(render);
    },
    onClose: () => off(),
  });
  return promise.then(() => outcome);
}
