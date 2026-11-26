// Modal dialogs built on <dialog> (native focus trap + top layer).
//
//   ui.dialog({ title, body, buttons, width?, onOpen?, closable?, className?, footerNote? }) → Promise<buttonId|null>
//   ui.form({ title, description?, fields, submitLabel?, cancelLabel?, width?, validate?, onChange? }) → Promise<values|null>
//   ui.confirm(message, { title?, detail?, okLabel?, cancelLabel?, danger? }) → Promise<boolean>
//   ui.alert(message, { title?, detail?, type? }) → Promise<void>
//   ui.prompt(message, { title?, value?, placeholder?, okLabel?, password?, validate? }) → Promise<string|null>
//   ui.progress(title, { cancellable? }) → { update(fraction|null, text?), close(), cancelled, onCancel(fn) }
//
// Keys: Esc closes (result null), Enter triggers the primary button (except inside a textarea / on another button).
// Field reference for ui.form: see ARCHITECTURE.md §8.

import { el, uid, formatBytes } from '../core/util.js';
import { icon } from './icons.js';

const FOCUSABLE = 'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function createDialogs(ctx) {
  let openCount = 0;

  /**
   * @param {{title?: string, body?: Node|string, buttons?: Array, width?: number, onOpen?: Function,
   *          closable?: boolean, className?: string, footerNote?: string}} opts
   * buttons: [{ id, label, primary?, danger?, disabled?, onClick?(api) → return false to keep the dialog open }]
   */
  function dialog(opts = {}) {
    const closable = opts.closable !== false;
    const dlg = el('dialog.dlg', { class: opts.className || '' });
    if (opts.width) dlg.style.setProperty('--dlg-width', `${opts.width}px`);
    const titleId = uid('dlg-title');
    dlg.setAttribute('aria-labelledby', titleId);

    const header = el('div.dlg-header', el('h2.dlg-title', { id: titleId, text: opts.title || '' }));
    if (closable) {
      header.append(
        el('button.btn.btn-icon.btn-sm.dlg-close', { type: 'button', 'aria-label': 'Close', onclick: () => close(null) }, icon('x'))
      );
    }
    const body = el('div.dlg-body');
    if (opts.body instanceof Node) body.append(opts.body);
    else if (typeof opts.body === 'string') body.innerHTML = opts.body;

    const buttons = Array.isArray(opts.buttons) ? opts.buttons : [{ id: 'ok', label: 'OK', primary: true }];
    const footer = el('div.dlg-footer');
    if (opts.footerNote) footer.append(el('span.dlg-footer-note', { text: opts.footerNote }));
    const buttonNodes = new Map();
    for (const b of buttons) {
      const node = el('button.btn', {
        type: 'button',
        text: b.label || b.id,
        class: b.primary ? (b.danger ? 'btn-danger' : 'btn-primary') : b.danger ? 'btn-danger' : '',
        dataset: { id: b.id, primary: b.primary ? '1' : undefined },
        disabled: !!b.disabled,
      });
      node.addEventListener('click', async () => {
        if (typeof b.onClick === 'function') {
          let keepOpen = false;
          try {
            keepOpen = (await b.onClick(api)) === false;
          } catch (err) {
            console.error('[dialog] onClick failed:', err);
            keepOpen = true;
          }
          if (keepOpen) return;
        }
        close(b.id);
      });
      buttonNodes.set(b.id, node);
      footer.append(node);
    }
    dlg.append(header, body);
    if (buttons.length) dlg.append(footer);

    const previousFocus = document.activeElement;
    let resolvePromise;
    let closed = false;
    const promise = new Promise((r) => (resolvePromise = r));

    function close(result = null) {
      if (closed) return;
      closed = true;
      openCount -= 1;
      try {
        dlg.close();
      } catch {
        /* already closed */
      }
      dlg.remove();
      if (ctx.ui && ctx.ui.toast && ctx.ui.toast.remount) ctx.ui.toast.remount();
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
      if (typeof opts.onClose === 'function') {
        try {
          opts.onClose(result);
        } catch (err) {
          console.error('[dialog] onClose failed:', err);
        }
      }
      resolvePromise(result);
    }

    const api = {
      el: dlg,
      body,
      footer,
      close,
      button: (id) => buttonNodes.get(id) || null,
      setButtonEnabled(id, enabled) {
        const node = buttonNodes.get(id);
        if (node) node.disabled = !enabled;
      },
      setTitle(text) {
        header.querySelector('.dlg-title').textContent = text;
      },
      get closed() {
        return closed;
      },
    };

    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      if (closable) close(null);
    });
    dlg.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.isComposing || e.defaultPrevented) return;
      const target = e.target;
      const tag = target.tagName;
      if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || target.isContentEditable) return;
      if (target.closest('.menu')) return;
      const primary = [...buttonNodes.values()].find((n) => n.dataset.primary === '1');
      if (primary && !primary.disabled) {
        e.preventDefault();
        primary.click();
      }
    });
    // Keep keyboard events inside the dialog away from global shortcuts.
    dlg.addEventListener('keydown', (e) => e.stopPropagation());

    document.body.append(dlg);
    openCount += 1;
    dlg.showModal();

    if (typeof opts.onOpen === 'function') {
      try {
        opts.onOpen(api);
      } catch (err) {
        console.error('[dialog] onOpen failed:', err);
      }
    }
    // Initial focus: [autofocus] → first field in the body → primary button.
    const initial =
      body.querySelector('[autofocus]') ||
      body.querySelector('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)') ||
      [...buttonNodes.values()].find((n) => n.dataset.primary === '1' && !n.disabled) ||
      dlg.querySelector(FOCUSABLE);
    if (initial) {
      initial.focus({ preventScroll: true });
      if (initial.select && /^(text|number|password|search)$/.test(initial.type || '')) initial.select();
    }

    promise.api = api;
    promise.close = close;
    return promise;
  }

  // ------------------------------------------------------------------ message dialogs
  function messageBody(message, detail, iconName, danger) {
    return el(
      'div.dlg-message',
      el('div.dlg-message-icon', { class: danger ? 'is-danger' : '' }, icon(iconName)),
      el('div.dlg-message-text', el('div', { text: message }), detail ? el('div.dlg-message-detail', { text: detail }) : null)
    );
  }

  async function confirm(message, opts = {}) {
    const result = await dialog({
      title: opts.title || 'Confirm',
      width: opts.width || 420,
      body: messageBody(message, opts.detail, opts.danger ? 'triangle-alert' : 'circle-help', opts.danger),
      buttons: [
        { id: 'cancel', label: opts.cancelLabel || 'Cancel' },
        { id: 'ok', label: opts.okLabel || 'OK', primary: true, danger: !!opts.danger },
      ],
    });
    return result === 'ok';
  }

  async function alert(message, opts = {}) {
    const isError = opts.type === 'error';
    await dialog({
      title: opts.title || (isError ? 'Something Went Wrong' : 'Information'),
      width: opts.width || 420,
      body: messageBody(message, opts.detail, isError ? 'circle-alert' : 'info', isError),
      buttons: [{ id: 'ok', label: opts.okLabel || 'OK', primary: true }],
    });
  }

  async function prompt(message, opts = {}) {
    const values = await form({
      title: opts.title || 'Enter Value',
      width: opts.width || 400,
      submitLabel: opts.okLabel || 'OK',
      fields: [
        {
          name: 'value',
          label: message,
          type: opts.password ? 'password' : 'text',
          value: opts.value ?? '',
          placeholder: opts.placeholder,
          required: opts.required !== false,
          validate: opts.validate ? (v) => opts.validate(v) : undefined,
          hint: opts.hint,
          autofocus: true,
        },
      ],
    });
    return values ? values.value : null;
  }

  // ------------------------------------------------------------------ progress
  function progress(title, opts = {}) {
    const bar = el('div.progress.is-indeterminate', el('i'));
    const text = el('div.muted', { style: { marginTop: '10px', minHeight: '1.45em' }, text: opts.text || 'Please wait…' });
    const cancelFns = [];
    let cancelled = false;
    let closed = false;
    let handle = null;

    const buttons = opts.cancellable
      ? [
          {
            id: 'cancel',
            label: 'Cancel',
            onClick: (api) => {
              cancelled = true;
              api.setButtonEnabled('cancel', false);
              text.textContent = 'Cancelling…';
              for (const fn of cancelFns) {
                try {
                  fn();
                } catch (err) {
                  console.error('[progress] onCancel failed:', err);
                }
              }
              return false;
            },
          },
        ]
      : [];

    // Fast operations never flash a dialog: it only appears after a short delay.
    const timer = setTimeout(() => {
      if (closed) return;
      handle = dialog({ title, width: 400, closable: false, body: el('div', bar, text), buttons });
    }, opts.delay ?? 180);

    return {
      update(fraction, message) {
        if (typeof fraction === 'number' && Number.isFinite(fraction)) {
          bar.classList.remove('is-indeterminate');
          bar.style.setProperty('--progress', `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`);
        } else if (fraction === null) {
          bar.classList.add('is-indeterminate');
        }
        if (message !== undefined && !cancelled) text.textContent = message;
      },
      close() {
        closed = true;
        clearTimeout(timer);
        if (handle) handle.close(null);
      },
      onCancel(fn) {
        cancelFns.push(fn);
      },
      get cancelled() {
        return cancelled;
      },
    };
  }

  // ------------------------------------------------------------------ form
  function normalizeOptions(options) {
    return (options || []).map((o) => (o !== null && typeof o === 'object' ? { value: o.value, label: o.label ?? String(o.value), icon: o.icon, hint: o.hint } : { value: o, label: String(o) }));
  }

  function buildField(field, state) {
    const id = uid('fld');
    const type = field.type || 'text';
    let control;
    let input = null;
    let getValue;
    let setValue;
    const changed = () => state.onFieldChange(field.name);

    if (type === 'heading') {
      return { node: el('div.form-heading', { text: field.label || '' }), field, static: true };
    }
    if (type === 'info') {
      return {
        node: el('div.form-info', { class: field.tone === 'warning' ? 'is-warning' : '' }, icon(field.tone === 'warning' ? 'triangle-alert' : 'info'), el('span', { text: field.text || field.label || '' })),
        field,
        static: true,
      };
    }

    if (type === 'text' || type === 'password' || type === 'number') {
      input = el('input.input', {
        id,
        type,
        placeholder: field.placeholder || '',
        autocomplete: 'off',
        spellcheck: false,
        attrs: { min: field.min, max: field.max, step: field.step, maxlength: field.maxLength, autofocus: field.autofocus },
      });
      input.addEventListener('input', changed);
      control = field.unit ? el('div.input-affix.has-unit', input, el('span.affix', { text: field.unit })) : input;
      if (type === 'number') {
        getValue = () => (input.value.trim() === '' ? null : Number(input.value));
        setValue = (v) => (input.value = v === null || v === undefined ? '' : String(v));
      } else {
        getValue = () => input.value;
        setValue = (v) => (input.value = v ?? '');
      }
    } else if (type === 'textarea') {
      input = el('textarea.textarea', { id, placeholder: field.placeholder || '', rows: field.rows || 3, spellcheck: false, attrs: { autofocus: field.autofocus } });
      input.addEventListener('input', changed);
      control = input;
      getValue = () => input.value;
      setValue = (v) => (input.value = v ?? '');
    } else if (type === 'select') {
      const options = normalizeOptions(field.options);
      input = el('select.select', { id }, options.map((o, i) => el('option', { value: String(i), text: o.label })));
      input.addEventListener('change', changed);
      control = input;
      getValue = () => (options[Number(input.value)] ? options[Number(input.value)].value : null);
      setValue = (v) => {
        const idx = options.findIndex((o) => o.value === v);
        input.value = String(idx >= 0 ? idx : 0);
      };
    } else if (type === 'checkbox') {
      input = el('input', { id, type: 'checkbox' });
      input.addEventListener('change', changed);
      control = el('label.checkbox', input, el('span', { text: field.checkboxLabel || field.label || '' }));
      getValue = () => input.checked;
      setValue = (v) => (input.checked = !!v);
    } else if (type === 'color') {
      input = el('input.color-input', { id, type: 'color' });
      const hex = el('input.input', { type: 'text', maxLength: 7, spellcheck: false, style: { width: '92px' }, 'aria-label': 'Color code' });
      input.addEventListener('input', () => {
        hex.value = input.value.toUpperCase();
        changed();
      });
      hex.addEventListener('input', () => {
        if (/^#[0-9a-f]{6}$/i.test(hex.value)) {
          input.value = hex.value.toLowerCase();
          changed();
        }
      });
      hex.addEventListener('blur', () => (hex.value = input.value.toUpperCase()));
      const row = el('div.color-row', input, hex);
      for (const sw of field.swatches || []) {
        row.append(
          el('button.swatch', {
            type: 'button',
            style: { '--swatch': sw },
            'aria-label': `Color ${sw}`,
            onclick: () => {
              setValue(sw);
              changed();
            },
          })
        );
      }
      control = row;
      getValue = () => input.value.toLowerCase();
      setValue = (v) => {
        input.value = /^#[0-9a-f]{6}$/i.test(v || '') ? v.toLowerCase() : '#000000';
        hex.value = input.value.toUpperCase();
      };
    } else if (type === 'range') {
      const min = field.min ?? 0;
      const max = field.max ?? 100;
      input = el('input.range', { id, type: 'range', attrs: { min, max, step: field.step ?? 1 } });
      const valueLabel = el('span.range-value');
      const paint = () => {
        const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
        input.style.setProperty('--range-fill', `${pct}%`);
        const shown = typeof field.format === 'function' ? field.format(Number(input.value)) : `${input.value}${field.unit ? (field.unit === '%' || field.unit === '°' ? '' : ' ') + field.unit : ''}`;
        valueLabel.textContent = shown;
      };
      input.addEventListener('input', () => {
        paint();
        changed();
      });
      control = el('div.range-row', input, valueLabel);
      getValue = () => Number(input.value);
      setValue = (v) => {
        input.value = String(v ?? min);
        paint();
      };
    } else if (type === 'radio') {
      const options = normalizeOptions(field.options);
      const group = el('div.radio-group', { role: 'radiogroup', class: field.inline ? 'inline' : '' });
      const radios = options.map((o, i) => {
        const r = el('input', { type: 'radio', name: id, value: String(i), id: i === 0 ? id : undefined });
        r.addEventListener('change', changed);
        group.append(el('label.radio', r, el('span', { text: o.label })));
        return r;
      });
      input = radios[0] || null;
      control = group;
      getValue = () => {
        const idx = radios.findIndex((r) => r.checked);
        return idx >= 0 ? options[idx].value : null;
      };
      setValue = (v) => radios.forEach((r, i) => (r.checked = options[i].value === v));
    } else if (type === 'segmented') {
      const options = normalizeOptions(field.options);
      let current = null;
      const group = el('div.segmented', { role: 'radiogroup', class: field.block === false ? '' : 'block' });
      const btns = options.map((o) => {
        const b = el('button', { type: 'button', role: 'radio', 'aria-checked': 'false' }, o.icon ? icon(o.icon) : null, el('span', { text: o.label }));
        b.addEventListener('click', () => {
          setValue(o.value);
          changed();
        });
        group.append(b);
        return b;
      });
      group.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const idx = options.findIndex((o) => o.value === current);
        const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length;
        setValue(options[next].value);
        btns[next].focus();
        changed();
        e.preventDefault();
      });
      input = btns[0] || null;
      control = group;
      getValue = () => current;
      setValue = (v) => {
        current = options.some((o) => o.value === v) ? v : options.length ? options[0].value : null;
        btns.forEach((b, i) => {
          const on = options[i].value === current;
          b.setAttribute('aria-checked', String(on));
          b.tabIndex = on ? 0 : -1;
        });
      };
    } else if (type === 'file') {
      let current = field.multi ? [] : null;
      const nameBox = el('div.file-name.truncate');
      const paint = () => {
        const list = field.multi ? current : current ? [current] : [];
        nameBox.classList.toggle('has-file', list.length > 0);
        if (!list.length) nameBox.textContent = field.placeholder || 'No file chosen';
        else if (list.length === 1) nameBox.textContent = `${list[0].name}${list[0].size ? ` (${formatBytes(list[0].size)})` : ''}`;
        else nameBox.textContent = `${list.length} files chosen`;
        nameBox.dataset.tip = list.map((f) => f.path).join('\n') || '';
      };
      input = el('button.btn', { type: 'button', id, text: field.buttonLabel || 'Choose File…' });
      input.addEventListener('click', async () => {
        try {
          const picked = await ctx.bla.dialog.openFiles({ title: field.dialogTitle || field.label, filters: field.filters, multi: !!field.multi });
          if (!picked.length) return;
          current = field.multi ? picked : picked[0];
          paint();
          changed();
        } catch (err) {
          ctx.ui.toast(ctx.util.errorMessage(err), { type: 'error' });
        }
      });
      control = el('div.file-field', nameBox, input);
      getValue = () => current;
      setValue = (v) => {
        current = field.multi ? (Array.isArray(v) ? v : []) : v || null;
        paint();
      };
    } else {
      throw new Error(`ui.form: unknown field type "${type}" (${field.name})`);
    }

    const error = el('div.field-error', { hidden: true, role: 'alert' });
    const node = el('div.field', { class: field.half ? 'half' : '', dataset: { name: field.name } });
    if (type === 'checkbox') {
      node.append(control);
    } else {
      const label = el('label.field-label', { for: id, text: field.label || '' });
      if (field.required) label.append(el('span.req', { text: '*', 'aria-hidden': 'true' }));
      if (field.label) node.append(label);
      node.append(control);
    }
    if (field.hint) node.append(el('div.field-hint', { text: field.hint }));
    node.append(error);

    return { node, field, input, getValue, setValue, error };
  }

  /**
   * fields: [{ name, label, type, value, … }] — see ARCHITECTURE.md §8 for every option.
   * Resolves with { [name]: value } or null when cancelled.
   */
  function form(opts = {}) {
    const fields = (opts.fields || []).filter(Boolean);
    const state = { onFieldChange: () => {} };
    const built = fields.map((f) => buildField(f, state));
    const inputs = built.filter((b) => !b.static);
    const grid = el('div.form-grid', built.map((b) => b.node));
    const formError = el('div.field-error', { hidden: true, role: 'alert', style: { marginTop: '12px' } });
    const body = el('div', opts.description ? el('p.form-description', { text: opts.description }) : null, grid, formError);

    const values = () => {
      const out = {};
      for (const b of inputs) out[b.field.name] = b.getValue();
      return out;
    };
    const byName = (name) => inputs.find((b) => b.field.name === name);

    function applyConditions() {
      const v = values();
      for (const b of built) {
        const f = b.field;
        let visible = true;
        if (typeof f.visibleIf === 'function') visible = !!f.visibleIf(v);
        else if (f.visibleIf && typeof f.visibleIf === 'object') {
          visible = Object.entries(f.visibleIf).every(([k, expected]) => (Array.isArray(expected) ? expected.includes(v[k]) : v[k] === expected));
        }
        b.node.hidden = !visible;
        b.visible = visible;
        if (!b.static && typeof f.enabledIf === 'function') {
          const enabled = !!f.enabledIf(v);
          for (const n of b.node.querySelectorAll('input, select, textarea, button')) n.disabled = !enabled;
          b.disabled = !enabled;
        }
      }
    }

    function setError(b, message) {
      b.error.hidden = !message;
      b.error.textContent = message || '';
      const target = b.node.querySelector('.input, .textarea, .select');
      if (target) target.classList.toggle('is-invalid', !!message);
    }

    function validateField(b, v) {
      const f = b.field;
      if (!b.visible || b.disabled) return null;
      const value = v[f.name];
      const empty = value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length) || (typeof value === 'string' && !value.trim());
      if (f.required && (empty || (f.type === 'checkbox' && value !== true))) {
        return f.requiredMessage || (f.type === 'file' ? 'Choose a file first.' : 'Required.');
      }
      if (f.type === 'number' && !empty) {
        if (!Number.isFinite(value)) return 'Enter a valid number.';
        if (f.min !== undefined && value < f.min) return `Minimum value is ${f.min}.`;
        if (f.max !== undefined && value > f.max) return `Maximum value is ${f.max}.`;
        if (f.integer && !Number.isInteger(value)) return 'Enter a whole number.';
      }
      if (typeof f.validate === 'function') {
        const msg = f.validate(value, v);
        if (typeof msg === 'string' && msg) return msg;
      }
      return null;
    }

    /** Returns true when everything is valid; otherwise shows messages and focuses the first invalid field. */
    function validateAll() {
      const v = values();
      let firstInvalid = null;
      for (const b of inputs) {
        const msg = validateField(b, v);
        setError(b, msg);
        if (msg && !firstInvalid) firstInvalid = b;
      }
      let formMessage = null;
      if (!firstInvalid && typeof opts.validate === 'function') {
        const res = opts.validate(v);
        if (typeof res === 'string' && res) formMessage = res;
        else if (res && typeof res === 'object') {
          for (const [name, msg] of Object.entries(res)) {
            const b = byName(name);
            if (b && msg) {
              setError(b, msg);
              if (!firstInvalid) firstInvalid = b;
            }
          }
        }
      }
      formError.hidden = !formMessage;
      formError.textContent = formMessage || '';
      if (firstInvalid && firstInvalid.input && typeof firstInvalid.input.focus === 'function') firstInvalid.input.focus();
      return !firstInvalid && !formMessage;
    }

    const formApi = {
      values,
      setValue(name, value) {
        const b = byName(name);
        if (b) {
          b.setValue(value);
          applyConditions();
        }
      },
      setError(name, message) {
        const b = byName(name);
        if (b) setError(b, message);
      },
      field: (name) => (byName(name) ? byName(name).node : null),
    };

    state.onFieldChange = (name) => {
      const b = byName(name);
      if (b && !b.error.hidden) setError(b, null);
      formError.hidden = true;
      applyConditions();
      if (typeof opts.onChange === 'function') {
        try {
          opts.onChange(values(), formApi, name);
        } catch (err) {
          console.error('[form] onChange failed:', err);
        }
      }
    };

    for (const b of inputs) {
      const initial = opts.values && Object.prototype.hasOwnProperty.call(opts.values, b.field.name) ? opts.values[b.field.name] : b.field.value;
      const fallback = b.field.type === 'checkbox' ? false : b.field.type === 'color' ? '#000000' : b.field.type === 'range' ? b.field.min ?? 0 : b.field.type === 'file' ? null : b.field.type === 'number' ? null : undefined;
      b.setValue(initial === undefined ? fallback : initial);
    }
    applyConditions();

    const promise = dialog({
      title: opts.title || '',
      width: opts.width || 460,
      className: 'dlg-form',
      body,
      footerNote: opts.footerNote,
      buttons: [
        { id: 'cancel', label: opts.cancelLabel || 'Cancel' },
        { id: 'submit', label: opts.submitLabel || 'OK', primary: true, danger: !!opts.danger, onClick: () => validateAll() },
      ],
      onOpen: (api) => {
        formApi.dialog = api;
        if (typeof opts.onOpen === 'function') opts.onOpen(formApi);
      },
    });
    const result = promise.then((id) => (id === 'submit' ? values() : null));
    result.api = formApi;
    result.close = promise.close;
    return result;
  }

  return {
    dialog,
    form,
    confirm,
    alert,
    prompt,
    progress,
    get openCount() {
      return openCount;
    },
  };
}
