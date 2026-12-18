export const UPDATE_RELOADED_STORAGE_KEY = 'catalyst-update-completed-toast';

/** Consume the one-shot completion toast flag after an update reload. */
export function consumePostUpdateReloadToast(): boolean {
  try {
    if (localStorage.getItem(UPDATE_RELOADED_STORAGE_KEY) !== '1') return false;
    localStorage.removeItem(UPDATE_RELOADED_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
