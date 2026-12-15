import { notifySuccess } from '../../../utils/notify';

/**
 * Password alphabet for the generator. Excludes `l`, `I`, `O`, `0`, `1` — an
 * admin reads this value out loud or pastes it into a chat, and those glyphs
 * are the ones that get mistyped.
 */
export const PASSWORD_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#%^*-_=+';

/** Cryptographically random password of `length` characters. */
export function generatePassword(length = 16): string {
  const values = new Uint32Array(length);
  crypto.getRandomValues(values);
  return Array.from(
    values,
    (value) => PASSWORD_ALPHABET[value % PASSWORD_ALPHABET.length],
  ).join('');
}

/** Copy `value` to the clipboard and toast the outcome. */
export async function copyToClipboard(
  value: string,
  successMessage: string,
  report: (error: unknown) => void,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    notifySuccess(successMessage);
  } catch (error: unknown) {
    report(error);
  }
}

/**
 * One grid template shared by the column header and every row so columns line
 * up. Extra columns appear only when the deck itself has enough width.
 *   narrow : identity · actions
 *   wide   : identity · role · status · actions
 */
export const GRID =
 'grid grid-cols-1 items-center gap-x-3 gap-y-1.5 ' +
 '@md:grid-cols-[minmax(0,1fr)_auto] ' +
 '@4xl:grid-cols-[minmax(0,1fr)_8rem_7rem_9rem]';


