/**
 * A port's name in a few letters, for the Tracks header: the first letter of each word, numbers
 * kept ("Moog Minitaur" MM, "Virtual Bus 3" VB3, "iConnectMIDI4+ DIN 2" iD2). With only one word
 * its first three letters ("Digitakt" Dig, "Digitakt 2" Dig2), as one letter says too little.
 * Names of up to four characters stay as they are.
 */
export function shortPort(name: string): string {
  const full = name.trim();
  if (full.length <= 4) return full;
  // a word starts with a letter and may hold digits; a number stands on its own
  const parts = full.match(/\p{L}[\p{L}\p{N}]*|\p{N}+/gu);
  if (!parts) return full.slice(0, 4);
  const isWord = (p: string) => /^\p{L}/u.test(p);
  const letters = parts.filter(isWord).length === 1 ? 3 : 1;
  return parts.map((p) => (isWord(p) ? Array.from(p).slice(0, letters).join('') : p)).join('');
}
