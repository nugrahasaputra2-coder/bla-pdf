// ctx.pdfjs — pdf.js loader (ARCHITECTURE.md §8 "F2").
//
//   pdfjs.lib / pdfjs.version / pdfjs.documentOptions()
//   pdfjs.open(bytes, opts)  → pdf.js loading task (low level; caller handles passwords and errors)
//   pdfjs.load(bytes, { name, password?, interactive? }) → Promise<{ pdf, task, password }>
//        opens a document, asking for the password in a dialog when needed (repeats while it is wrong);
//        rejects with an Error carrying a stable `code`:
//          'EPDF_CANCELLED' (user dismissed the password dialog) · 'EPDF_PASSWORD' (non-interactive and locked)
//          'EPDF_INVALID' (damaged / not a PDF) · 'EPDF_EMPTY' · 'EPDF_UNKNOWN'
//   pdfjs.isCancelled(err) → true for 'EPDF_CANCELLED'
//
// pdf.js 6 notes: a document is released through its loading task (`task.destroy()`), `data` is transferred to
// the worker (so a copy is handed over), and `isEvalSupported` no longer exists.

import * as pdfjsLib from '../../../vendor/pdfjs/build/pdf.min.mjs';
import { PDFJS_BASE, PDFJS_WORKER_SRC, pdfjsDocumentOptions } from './pdfjs-env.js';

function pdfError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

export function createPdfjs(ctx) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

  function open(bytes, opts = {}) {
    return pdfjsLib.getDocument({ data: bytes.slice(), ...pdfjsDocumentOptions(), ...opts });
  }

  /** Asks for the document password. Resolves to the typed string, or null when the user gives up. */
  async function askPassword(name, wrong) {
    const values = await ctx.ui.form({
      title: 'Locked Document',
      description: `“${name}” is password protected.`,
      width: 420,
      submitLabel: 'Open',
      fields: [
        ...(wrong ? [{ type: 'info', tone: 'warning', text: 'Incorrect password. Check upper/lower case and try again.' }] : []),
        { name: 'password', label: 'Enter password', type: 'password', required: true, requiredMessage: 'Password is required.', autofocus: true },
      ],
    });
    return values ? values.password : null;
  }

  function describe(err, name) {
    if (err && err.code && String(err.code).startsWith('EPDF_')) return err;
    const kind = err && err.name;
    const label = name ? `“${name}”` : 'This file';
    if (kind === 'PasswordException') {
      return pdfError('EPDF_PASSWORD', `${label} is password protected and the password given does not match.`, err);
    }
    if (kind === 'InvalidPDFException' || kind === 'FormatError' || kind === 'XRefParseException') {
      return pdfError('EPDF_INVALID', `${label} is corrupt or not a valid PDF file.`, err);
    }
    if (kind === 'ResponseException' || kind === 'AbortException') {
      return pdfError('EPDF_UNKNOWN', `${label} could not be read.`, err);
    }
    const detail = err && err.message ? ` (${err.message})` : '';
    return pdfError('EPDF_UNKNOWN', `${label} could not be opened${detail}.`, err);
  }

  async function load(bytes, { name = 'Document', password, interactive = true } = {}) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('pdfjs.load: bytes harus Uint8Array');
    if (!bytes.length) throw pdfError('EPDF_EMPTY', `“${name}” is empty (0 bytes) and cannot be opened.`);

    const task = open(bytes, password ? { password } : {});
    let usedPassword = password || null;
    let cancelled = false;
    task.onPassword = (update, reason) => {
      if (!interactive) {
        update(pdfError('EPDF_PASSWORD', `“${name}” is password protected.`));
        return;
      }
      const wrong = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
      askPassword(name, wrong).then(
        (typed) => {
          if (typed === null) {
            cancelled = true;
            update(pdfError('EPDF_CANCELLED', 'Opening the document was cancelled.'));
          } else {
            usedPassword = typed;
            update(typed);
          }
        },
        (err) => update(err instanceof Error ? err : new Error(String(err)))
      );
    };

    try {
      const pdf = await task.promise;
      return { pdf, task, password: usedPassword };
    } catch (err) {
      await task.destroy().catch(() => {});
      if (cancelled) throw pdfError('EPDF_CANCELLED', 'Opening the document was cancelled.');
      throw describe(err, name);
    }
  }

  return {
    lib: pdfjsLib,
    version: pdfjsLib.version,
    base: PDFJS_BASE,
    documentOptions: pdfjsDocumentOptions,
    open,
    load,
    describeError: describe,
    isCancelled: (err) => !!err && err.code === 'EPDF_CANCELLED',
  };
}
