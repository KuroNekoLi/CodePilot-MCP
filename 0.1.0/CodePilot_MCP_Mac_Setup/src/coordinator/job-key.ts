/** YouTube IDs are case-sensitive; a raw 11-character ID may itself start with bbc-. */
export function bbcVideoId(key:string):string|undefined {
  if (/^[A-Za-z0-9_-]{11}$/.test(key)) return key;
  return /^bbc-([A-Za-z0-9_-]{11})$/.exec(key)?.[1];
}

export const JOB_KEY_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,159}|[-_][A-Za-z0-9_-]{10})$/;
