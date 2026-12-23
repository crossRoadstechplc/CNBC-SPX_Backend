// Turns YouTube's caption files into text a person can read and edit. Nothing here talks to the network.

export interface CaptionTrack {
  id: string;
  snippet: {
    language: string;
    trackKind: string;
    status?: string;
    isDraft?: boolean;
    audioTrackType?: string;
  };
}

export const isAutomatic = (track: CaptionTrack) => track.snippet.trackKind.toLowerCase() === 'asr';
const baseLanguage = (track: CaptionTrack) => track.snippet.language.toLowerCase().split('-')[0]!;

/**
 * Made by a person before made by a machine, in the video's own language and otherwise in English. The machine's
 * track tells which language is spoken. A person's translation into any other language comes last: it is no transcript.
 */
export function pickTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  const usable = tracks.filter(({ snippet: s }) =>
    (s.status ?? 'serving') === 'serving' && !s.isDraft && s.trackKind.toLowerCase() !== 'forced');
  const automatic = usable.find(isAutomatic);
  const spoken = automatic && baseLanguage(automatic);
  const rank = (track: CaptionTrack) => {
    const language = baseLanguage(track);
    const aside = ['commentary', 'descriptive'].includes(track.snippet.audioTrackType ?? '') ? 0.5 : 0;
    if (isAutomatic(track)) return 2 + aside;
    return (language === spoken ? 0 : language === 'en' ? 1 : 3) + aside;
  };
  return usable.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '\u200e', rlm: '\u200f' };
const decode = (text: string) => text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (whole, decimal, hex, name) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? whole;
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
});

const TAGS = /<\/?(?:c|i|b|u|v|lang|ruby|rt|font)(?:[.\s][^>]*)?>|<\d[\d:.]*>/gi;
const cleanLine = (line: string) => decode(line.replace(TAGS, ''))
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b\ufeff]/g, ' ')
  .replace(/\[(?:music|applause|laughter)\]/gi, ' ')
  // "- Hello" is the other common way to mark a new speaker. "- 5" is a number.
  .replace(/^\s*-\s+(?=\p{L})/u, '>> ')
  .replace(/\s+/g, ' ')
  .trim();

function readCues(vtt: string): string[][] {
  const cues: string[][] = [];
  let cue: string[] | null = null;
  for (const line of vtt.split(/\r\n|\r|\n/)) {
    if (/^\s*(?:\d+:)?\d+:\d+[.,]\d+\s*-->/.test(line)) cues.push(cue = []);
    else if (line === '') cue = null;
    else if (cue) {
      const text = cleanLine(line);
      if (text) cue.push(text);
    }
  }
  return cues.filter((lines) => lines.length);
}

/** What `lines` adds when it starts by repeating the last lines of the cue before it, or null when it does not. */
function addedText(before: string[], lines: string[]): string | null {
  const text = lines.join(' ');
  for (let from = 0; from < before.length; from++) {
    const repeated = before.slice(from).join(' ');
    if (text === repeated) return '';
    if (text.startsWith(`${repeated} `)) return text.slice(repeated.length + 1);
  }
  return null;
}

/** Rolling captions show each line two or three times. Elsewhere a repeated line was really said twice, and stays. */
function joinCues(cues: string[][]): string {
  const added = cues.map((lines, i) => (i ? addedText(cues[i - 1]!, lines) : null));
  const rolling = added.filter(Boolean).length >= (cues.length - 1) / 4;
  return cues.map((lines, i) => (rolling ? added[i] : null) ?? lines.join(' ')).filter(Boolean).join(' ');
}

const PARAGRAPH = 450;
const LONGEST_PARAGRAPH = 900;
const SENTENCE_END = /[.!?…።፧፨؟۔।。！？]["'”’»)\]]*$/;
const TITLE = /^(?:Mr|Mrs|Ms|Dr|Prof|St|vs|No)\.$/;

function paragraphs(text: string): string[] {
  const done: string[] = [];
  let current = '';
  for (const word of text.split(' ')) {
    current += current ? ` ${word}` : word;
    const sentenceEnds = SENTENCE_END.test(word) && !TITLE.test(word);
    // Machine captions often have no full stops at all, so a very long paragraph ends between two words.
    if ((current.length >= PARAGRAPH && sentenceEnds) || current.length >= LONGEST_PARAGRAPH) {
      done.push(current);
      current = '';
    }
  }
  return current ? [...done, current] : done;
}

/** Only removes and joins; every word comes from the captions. */
export function captionsToText(vtt: string): string {
  return joinCues(readCues(vtt))
    .split(/\s*>{2,}\s*/)
    .filter(Boolean)
    .flatMap(paragraphs)
    .join('\n\n');
}
