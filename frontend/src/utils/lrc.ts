export interface LrcLine {
  id: string;
  text: string;
  timestampMs: number | null;
}

const LRC_TAG_REGEX = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_META_LINE_REGEX = /^\[(ar|ti|al|au|by|length|offset|re|ve):.*\]$/i;

/** Parse [mm:ss.xx] or [mm:ss.xxx] tag match into milliseconds */
function parseTagToMs(minStr: string, secStr: string, fracStr?: string): number {
  const mins = Number.parseInt(minStr, 10) || 0;
  const secs = Number.parseInt(secStr, 10) || 0;
  let ms = 0;
  if (fracStr) {
    if (fracStr.length === 1) {
      ms = Number.parseInt(fracStr, 10) * 100;
    } else if (fracStr.length === 2) {
      ms = Number.parseInt(fracStr, 10) * 10;
    } else {
      ms = Number.parseInt(fracStr.slice(0, 3), 10);
    }
  }
  return Math.max(0, (mins * 60 + secs) * 1000 + ms);
}

/** Parse plain or LRC lyrics text into editable timeline lines */
export function parseLyricsToLines(rawText: string): LrcLine[] {
  if (!rawText) return [];
  const rawLines = rawText.replace(/\r\n/g, '\n').split('\n');
  const parsed: LrcLine[] = [];
  let seq = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (LRC_META_LINE_REGEX.test(trimmed)) {
      continue;
    }

    LRC_TAG_REGEX.lastIndex = 0;
    const matches = Array.from(rawLine.matchAll(LRC_TAG_REGEX));
    if (matches.length === 0) {
      parsed.push({
        id: `lrc-${seq++}`,
        text: rawLine.trimEnd(),
        timestampMs: null,
      });
      continue;
    }

    const cleanText = rawLine.replace(LRC_TAG_REGEX, '').trim();
    for (const m of matches) {
      parsed.push({
        id: `lrc-${seq++}`,
        text: cleanText,
        timestampMs: parseTagToMs(m[1], m[2], m[3]),
      });
    }
  }

  return parsed;
}

/** Format milliseconds into standard LRC timestamp [mm:ss.cc] */
export function formatTimestampLrc(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const totalCentis = Math.floor(clamped / 10);
  const centis = totalCentis % 100;
  const totalSecs = Math.floor(totalCentis / 100);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60);
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}]`;
}

/** Format milliseconds for player clock display (mm:ss or mm:ss.cc) */
export function formatPlaybackClock(ms: number, withCentiseconds = false): string {
  const clamped = Math.max(0, Math.floor(ms));
  const totalSecs = Math.floor(clamped / 1000);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60);
  const base = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  if (!withCentiseconds) return base;
  const centis = Math.floor((clamped % 1000) / 10);
  return `${base}.${String(centis).padStart(2, '0')}`;
}

/** Serialize lines back to LRC text */
export function serializeLinesToLrc(lines: LrcLine[], includeUntimedEmpty = false): string {
  const output: string[] = [];
  for (const line of lines) {
    const cleanText = line.text.trim();
    if (line.timestampMs !== null) {
      output.push(`${formatTimestampLrc(line.timestampMs)}${cleanText ? ` ${cleanText}` : ''}`);
    } else if (cleanText.length > 0 || includeUntimedEmpty) {
      output.push(cleanText);
    }
  }
  return output.join('\n');
}

/** Shift all timed lines by deltaMs (clamped to >= 0) */
export function shiftAllTimestamps(lines: LrcLine[], deltaMs: number): LrcLine[] {
  return lines.map((line) =>
    line.timestampMs === null
      ? line
      : { ...line, timestampMs: Math.max(0, line.timestampMs + deltaMs) }
  );
}

/** Find index of the active line at currentMs for karaoke preview */
export function findActiveLineIndex(lines: LrcLine[], currentMs: number): number {
  let activeIdx = -1;
  let bestTime = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].timestampMs;
    if (t !== null && t <= currentMs && t >= bestTime) {
      bestTime = t;
      activeIdx = i;
    }
  }
  return activeIdx;
}
