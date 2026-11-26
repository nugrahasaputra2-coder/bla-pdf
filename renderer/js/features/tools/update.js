// Pembaruan (app.checkUpdate). Reads the shared update folder through bla.update (app/main/ipc/update.js).
//   settings: update.folder ('' = find the Installer folder in Google Drive automatically, see app/main/ipc/update.js) · update.auto (default true)
// Automatic check: 10 s after start, then every 6 hours. A newer version shows a persistent toast with "Perbarui".

const FIRST_CHECK_MS = 10_000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;

export function createUpdate(ctx) {
  const { ui, settings, util, bla } = ctx;
  let toastHandle = null;
  let notified = '';
  let busy = false;

  async function check() {
    try {
      await settings.flush(); // the main process reads update.folder from the stored settings
      return await bla.update.check();
    } catch (err) {
      return { status: 'error', message: util.errorMessage(err) };
    }
  }

  async function autoCheck() {
    if (settings.get('update.auto', true) === false || busy) return;
    const res = await check();
    if (res.status !== 'available' || res.version === notified) return;
    notified = res.version;
    if (toastHandle) toastHandle.close();
    toastHandle = ui.toast(`BLA PDF version ${res.version} is available (you have ${res.current}).`, {
      type: 'info',
      timeout: 0,
      action: { label: res.canInstall ? 'Update' : 'View', run: () => showResult(res) },
    });
  }

  /** Copies + verifies the installer, then restarts into it. */
  async function install(res) {
    if (busy) return false;
    busy = true;
    const progress = ui.progress('Updating BLA PDF', { text: `Fetching the version ${res.version} installer from the update folder…`, delay: 0 });
    let ok = false;
    try {
      await bla.update.install();
      ok = true;
    } catch (err) {
      progress.close();
      await ui.alert('The update could not be prepared.', { title: 'Update', detail: util.errorMessage(err), type: 'error' });
      return false;
    } finally {
      if (ok) progress.close();
      busy = false;
    }
    if (toastHandle) toastHandle.close();
    const go = await ui.confirm(`BLA PDF will close, install version ${res.version}, then reopen.`, {
      title: 'Install Update',
      detail: 'Save your work first. You will be asked about unsaved documents before the app closes. Windows may ask for administrator permission.',
      okLabel: 'Close & Update',
    });
    if (!go) return false;
    try {
      await bla.update.restart();
      return true;
    } catch (err) {
      ui.toast(util.errorMessage(err), { type: 'error' });
      return false;
    }
  }

  async function openFolder() {
    try {
      await bla.update.openFolder();
    } catch (err) {
      ui.toast(util.errorMessage(err), { type: 'error' });
    }
  }

  async function showResult(res) {
    if (res.status === 'available') {
      const detail = [res.date ? `Released: ${res.date}` : '', res.notes || '', res.canInstall ? '' : res.blocker || ''].filter(Boolean).join('\n\n');
      if (!res.canInstall) {
        const open = await ui.confirm(`Version ${res.version} is available (you have ${res.current}).`, { title: 'Update Available', detail, okLabel: 'Open Folder', cancelLabel: 'Close' });
        if (open) await openFolder();
        return res;
      }
      const go = await ui.confirm(`Version ${res.version} is available (you have ${res.current}).`, { title: 'Update Available', detail, okLabel: 'Update Now', cancelLabel: 'Later' });
      if (go) await install(res);
      return res;
    }
    if (res.status === 'current') {
      await ui.alert(`BLA PDF is up to date (${res.current}).`, { title: 'Check for Updates' });
    } else if (res.status === 'nofolder') {
      await ui.alert('The update folder was not found.', {
        title: 'Check for Updates',
        detail: 'Make sure Google Drive for desktop is running and signed in with the office account, so the folder My Drive\\02. LIBRARY\\1. SOFTWARE\\BLA\\BLA PDF\\Installer is visible in File Explorer. Or set its location in Preferences → Updates.',
      });
    } else {
      await ui.alert('Could not check for updates.', { title: 'Check for Updates', detail: res.message || '', type: 'error' });
    }
    return res;
  }

  async function manualCheck() {
    const progress = ui.progress('Check for Updates', { text: 'Reading the update folder…' });
    const res = await check();
    progress.close();
    return showResult(res);
  }

  function register() {
    ctx.commands.register({
      id: 'app.checkUpdate',
      title: 'Check for Updates…',
      icon: 'refresh-cw',
      menu: { path: 'Help', order: 850, separatorBefore: true },
      run: () => manualCheck(),
    });
    ctx.bus.once('app:ready', () => {
      setTimeout(autoCheck, FIRST_CHECK_MS);
      setInterval(autoCheck, INTERVAL_MS);
    });
  }

  return { register, check, autoCheck, manualCheck, install, showResult };
}
