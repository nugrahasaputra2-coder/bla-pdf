// Password protection (doc.protect / doc.removeProtection).
//
// The session itself is never encrypted. `doc.security` (core/docmodel.js) says how the document is written when
// it is saved; core/docs.js hands it to the exporter. A file opened with a password keeps that password by
// default. This module owns the dialogs and the padlock indicators (tab + status bar).
// Passwords stay in memory: they are never written to settings, logs, toasts or the DOM outside the inputs.

const PERMISSION_ROWS = [
  { key: 'printing', label: 'Printing' },
  { key: 'copying', label: 'Copying text and images' },
  { key: 'modifying', label: 'Changing the document' },
  { key: 'annotating', label: 'Filling forms and adding comments' },
];

const STRENGTH = ['Very weak', 'Weak', 'Fair', 'Strong', 'Very strong'];

/** 0…4 */
export function passwordStrength(password) {
  const p = String(password || '');
  if (!p) return 0;
  let classes = 0;
  if (/[a-z]/.test(p)) classes += 1;
  if (/[A-Z]/.test(p)) classes += 1;
  if (/\d/.test(p)) classes += 1;
  if (/[^A-Za-z0-9]/.test(p)) classes += 1;
  const unique = new Set(p).size;
  let score = 0;
  if (p.length >= 6) score += 1;
  if (p.length >= 10) score += 1;
  if (p.length >= 14) score += 1;
  if (classes >= 2) score += 1;
  if (classes >= 3 && p.length >= 8) score += 1;
  if (unique <= 3 || /^(.)\1+$/.test(p) || /^(?:0123456789|1234567890|123456(?:78)?9?|password|qwerty|rahasia|admin)$/i.test(p)) score = Math.min(score, 1);
  return Math.max(0, Math.min(4, score));
}

export function createProtect(ctx, common) {
  const { util } = ctx;
  const { el } = util;

  const isProtected = (doc) => !!(doc && doc.security && doc.security.mode === 'password');

  /** Human summary of what a protected document allows: [{ label, allowed }] */
  function permissionSummary(doc) {
    const p = (doc.security && doc.security.permissions) || {};
    return [
      { label: 'Printing', allowed: p.printing !== false, note: p.printing === 'lowResolution' ? 'low resolution' : '' },
      { label: 'Copying text and images', allowed: p.copying !== false },
      { label: 'Changing the document', allowed: p.modifying !== false },
      { label: 'Filling forms and adding comments', allowed: p.annotating !== false || p.fillingForms !== false },
      { label: 'Assembling pages', allowed: p.documentAssembly !== false },
    ];
  }

  // ------------------------------------------------------------------ password field
  function passwordField(label, { autofocus = false, name } = {}) {
    const input = el('input.input', { type: 'password', autocomplete: 'new-password', spellcheck: false, attrs: { autofocus, 'data-field': name } });
    const eye = el('button.btn.btn-icon.btn-sm.tl-eye', { type: 'button', 'aria-label': 'Show password', tabIndex: -1 }, ctx.ui.icon('eye'));
    ctx.ui.setTip(eye, 'Show / hide');
    eye.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.replaceChildren(ctx.ui.icon(show ? 'eye-off' : 'eye'));
      eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus();
    });
    const error = el('div.field-error', { hidden: true, role: 'alert' });
    const node = el('div.field', el('label.field-label', { text: label }), el('div.tl-password', input, eye), error);
    return {
      node,
      input,
      setError(message) {
        error.hidden = !message;
        error.textContent = message || '';
        input.classList.toggle('is-invalid', !!message);
      },
    };
  }

  // ------------------------------------------------------------------ dialogs
  async function open(doc = common.activeDoc()) {
    if (!doc) return false;
    const already = isProtected(doc);
    const current = already ? doc.security.permissions : {};
    const pw1 = passwordField('Password to open the document', { autofocus: true, name: 'password' });
    const pw2 = passwordField('Confirm password', { name: 'confirm' });
    const meter = el('div.tl-strength', { dataset: { score: '0' } }, el('div.tl-strength-bar', el('i'), el('i'), el('i'), el('i')), el('span.tl-strength-label', { text: 'Not set' }));
    const restrict = el('input', { type: 'checkbox', attrs: { 'data-field': 'restrict' } });
    restrict.checked = already && !!doc.security.restricted;
    const owner = passwordField('Permissions password (to change these restrictions)', { name: 'owner' });
    const ownerHint = el('div.field-hint', { text: 'May be left empty: the restrictions then cannot be lifted by anyone.' });
    owner.node.append(ownerHint);
    const checks = PERMISSION_ROWS.map((row) => {
      const input = el('input', { type: 'checkbox', attrs: { 'data-perm': row.key } });
      input.checked = row.key === 'annotating' ? current.annotating !== false || current.fillingForms !== false : current[row.key] !== false;
      return { ...row, input, node: el('label.checkbox', input, el('span', { text: row.label })) };
    });
    const permBox = el('div.tl-perms', el('div.field-label', { text: 'What readers may do' }), checks.map((c) => c.node), owner.node);
    const sync = () => {
      permBox.hidden = !restrict.checked;
    };
    restrict.addEventListener('change', sync);
    sync();
    pw1.input.addEventListener('input', () => {
      const score = passwordStrength(pw1.input.value);
      meter.dataset.score = pw1.input.value ? String(score) : '0';
      meter.classList.toggle('is-empty', !pw1.input.value);
      meter.querySelector('.tl-strength-label').textContent = pw1.input.value ? STRENGTH[score] : 'Not set';
      pw1.setError('');
    });
    pw2.input.addEventListener('input', () => pw2.setError(''));
    owner.input.addEventListener('input', () => owner.setError(''));
    meter.classList.add('is-empty');

    const body = el(
      'div.tl-protect',
      already ? el('div.form-info', ctx.ui.icon('info'), el('span', { text: 'This document is already password protected. Fill in this form to replace it.' })) : null,
      pw1.node,
      meter,
      pw2.node,
      el('label.checkbox.tl-restrict', restrict, el('span', { text: 'Also restrict what readers can do' })),
      permBox
    );

    let chosen = null;
    const result = await ctx.ui.dialog({
      title: 'Protect with Password',
      width: 460,
      className: 'tl-dlg-protect',
      body,
      footerNote: 'Takes effect when the document is saved.',
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        {
          id: 'ok',
          label: 'Apply',
          primary: true,
          onClick: () => {
            const password = pw1.input.value;
            let bad = null;
            pw1.setError('');
            pw2.setError('');
            owner.setError('');
            if (!password) {
              pw1.setError('Enter a password.');
              bad = bad || pw1.input;
            } else if (password.length < 4) {
              pw1.setError('Use at least 4 characters.');
              bad = bad || pw1.input;
            }
            if (password && pw2.input.value !== password) {
              pw2.setError('The passwords do not match.');
              bad = bad || pw2.input;
            }
            if (restrict.checked && owner.input.value && owner.input.value === password) {
              owner.setError('The permissions password must differ from the open password.');
              bad = bad || owner.input;
            }
            if (bad) {
              bad.focus();
              return false;
            }
            const permissions = {};
            if (restrict.checked) {
              for (const c of checks) permissions[c.key] = c.input.checked;
              permissions.printing = permissions.printing ? 'highResolution' : false;
              permissions.fillingForms = permissions.annotating;
              permissions.documentAssembly = permissions.modifying;
              permissions.contentAccessibility = true; // screen readers always keep access
            }
            chosen = { mode: 'password', userPassword: password, ownerPassword: restrict.checked ? owner.input.value : '', permissions };
            return true;
          },
        },
      ],
    });
    // never leave typed passwords in detached inputs
    for (const f of [pw1, pw2, owner]) f.input.value = '';
    if (result !== 'ok' || !chosen) return false;
    doc.setSecurity(chosen);
    chosen = null;
    ctx.commands.refresh();
    ctx.ui.toast('The password will be applied when the document is saved.', {
      type: 'success',
      timeout: 7000,
      action: { label: 'Save Now', run: () => ctx.commands.run('file.save').catch(() => {}) },
    });
    return true;
  }

  async function removeProtection(doc = common.activeDoc()) {
    if (!doc || !isProtected(doc)) return false;
    const ok = await ctx.ui.confirm(`Remove the password from “${doc.name}”?`, {
      title: 'Remove Password',
      detail: 'Once saved, anyone can open this document without a password.',
      okLabel: 'Remove Password',
      danger: true,
    });
    if (!ok) return false;
    doc.setSecurity({ mode: 'none' });
    ctx.commands.refresh();
    ctx.ui.toast('Password removed. Save the document to apply it.', {
      type: 'success',
      timeout: 7000,
      action: { label: 'Save Now', run: () => ctx.commands.run('file.save').catch(() => {}) },
    });
    return true;
  }

  // ------------------------------------------------------------------ padlock indicators
  const statusItem = el('button.tl-status-lock', { type: 'button', hidden: true }, ctx.ui.icon('lock'), el('span', { text: 'Protected' }));
  ctx.ui.setTip(statusItem, 'This document is saved with a password. Click to change it.');
  statusItem.addEventListener('click', () => ctx.commands.run('doc.protect').catch(() => {}));

  function paint() {
    const active = common.activeDoc();
    statusItem.hidden = !isProtected(active);
    for (const doc of ctx.docs.list) {
      const tab = ctx.ui.elements.tabstrip.querySelector(`.doc-tab[data-doc-id="${doc.id}"]`);
      if (!tab) continue;
      const locked = isProtected(doc);
      let badge = tab.querySelector('.tl-tab-lock');
      if (locked && !badge) {
        badge = el('span.tl-tab-lock', { role: 'img', 'aria-label': 'Password protected' }, ctx.ui.icon('lock'));
        const title = tab.querySelector('.doc-tab-title');
        if (title) title.after(badge);
      } else if (!locked && badge) {
        badge.remove();
      }
      tab.classList.toggle('is-protected', locked);
    }
  }
  // The tab strip renders in a microtask after these events; paint after it.
  const paintSoon = () => setTimeout(paint, 0);

  function register() {
    const { commands } = ctx;
    commands.register({
      id: 'doc.protect',
      title: 'Protect with Password',
      icon: 'protect',
      menu: { path: 'Tools', order: 540, label: '&Protect with Password…', separatorBefore: true },
      enabled: common.hasDoc,
      checked: () => isProtected(common.activeDoc()),
      run: () => open(),
    });
    commands.register({
      id: 'doc.removeProtection',
      title: 'Remove Password',
      icon: 'unlock',
      menu: { path: 'Tools', order: 542, label: 'Remove Pass&word…' },
      enabled: () => isProtected(common.activeDoc()),
      run: () => removeProtection(),
    });
    ctx.ui.toolsPanel.add({ command: 'doc.protect', category: 'Protect', description: 'Require a password to open the document', order: 10, keywords: 'encrypt password lock secure enkripsi kunci aman rahasia' });
    ctx.ui.toolsPanel.add({ command: 'doc.removeProtection', category: 'Protect', description: 'Save the document without a password', order: 20, keywords: 'unlock decrypt password buka kunci dekripsi', home: false });
    ctx.ui.statusbar.add({ id: 'tools.lock', section: 'left', order: 5, element: statusItem });
    for (const evt of ['doc:opened', 'doc:closed', 'doc:activated', 'doc:security', 'doc:saved', 'ui:view']) ctx.bus.on(evt, paintSoon);
    ctx.bus.on('doc:security', () => ctx.commands.refresh());
    paintSoon();
  }

  return { register, open, removeProtection, isProtected, permissionSummary, passwordStrength };
}
