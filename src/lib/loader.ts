import {
  api,
  errorText,
  onAlignProgress,
  onSeparateDone,
  onTranscribeProgress,
  onSeparateError,
  onSeparateProgress,
  onVideoProgress,
  type HeardLine,
  type Lyrics,
  type SeparateProgress,
  type SongInfo,
  type SongMeta,
  type Video,
  type WordTime,
  type BackingStyle,
  ENERGY_STEP,
  onBackingProgress,
} from "./api";
import {
  alternatives,
  chooseVariants,
  estimateLyricOffset,
  linesFromPlain,
  retime,
  spokenForm,
  variantCount,
  WORD_MIN,
  withHums,
} from "./align";
import { libraryEntry, saveToLibrary, withFixes, type LyricIssue, type LyricsPick, type SongParts } from "./library";
import {
  dropEchoes,
  dropRushed,
  mergeLyrics,
  type MergedLine,
  type MergeReport,
} from "./lyricsMerge";
import { parseLrc, type Line } from "./lrc";
import { mod12, SCALE_MAJOR, SCALE_MINOR } from "./music";
import { DEFAULT_PARAMS } from "./presets";
import { leadParts, lineSingers, normalizeParts, savedSegments, suggestHarmony, toParts, type HarmonySuggestion, type Singer } from "./parts";
import { rankOriginals, type Ranked } from "./sources";
import { resetPitchTrail, useStore, type SongState } from "./store";

let loadToken = 0;
const isCurrent = (token: number) => token === loadToken;

const st = () => useStore.getState();

/** Seconds of separated audio to have ready before singing can start. */
const HEAD_START = 30;

function applySongKey(info: SongInfo) {
  const song = st().song;
  if (!info.key || (song && !song.keyAuto)) return;
  st().setParams({
    tune_key: mod12(info.key.tonic + Math.round(info.semitones)),
    tune_scale: info.key.minor ? SCALE_MINOR : SCALE_MAJOR,
  });
}

async function settle<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/**
 * How much audio must be separated before playback can start without ever
 * catching up with the separator. On fast machines that is the fixed head
 * start; on slow ones (separating slower than real time) it grows so the
 * rest of the song finishes before the singer gets there.
 */
export function startThreshold(p: SeparateProgress, duration: number): number {
  const speed = Math.max(p.speed, 0.05);
  const needed =
    speed >= 1.2 ? HEAD_START : duration * (1 - speed / 1.2) + HEAD_START;
  return Math.min(duration, needed);
}

let alignedFor = 0;

/** Bump when the alignment pipeline changes so cached results are redone. */
export const ALIGN_VERSION = 14;

/**
 * Once the separated vocal and the lyrics are both in: use this
 * recording's singer-fitted lyrics if they were prepared before, otherwise
 * shift the whole file onto the recording (instant). Fitting the lyrics to
 * the singer is heavy, so it only runs when asked (`startLyrics`).
 */
async function autoAlign(token: number) {
  const song = st().song;
  const ly = song?.lyrics;
  if (
    !isCurrent(token) ||
    alignedFor === token ||
    !song?.info ||
    song.info.separating ||
    song.info.vocalRemoved
  )
    return;
  // Reopened while its fit still runs (queued, so no events yet): say so.
  if (song.sourceId && preparing.has(song.sourceId) && !stopped.has(song.sourceId) && !song.aligning)
    st().patchSong({ aligning: { stage: "queue", fraction: 0 } });
  if (!ly || ly.status === "loading" || ly.instrumental || !song.sourceId)
    return;
  alignedFor = token;
  const cached = libraryEntry(song.meta.id)?.aligned;
  if (
    cached &&
    cached.sourceId === song.sourceId &&
    cached.v === ALIGN_VERSION
  ) {
    st().patchSong({
      lyrics: {
        ...ly,
        status: "ready",
        lines: withFixes(song.meta.id, cached.lines),
      },
      userOffset: 0,
    });
    return;
  }
  if (ly.lines) await shiftWhole(token, ly.lines);
}

/** Whether a song's lyrics have been fitted to its current recording. */
export function lyricsFitted(songId: string): boolean {
  const e = libraryEntry(songId);
  return (
    !!e?.sourceId &&
    e.aligned?.sourceId === e.sourceId &&
    e.aligned.v === ALIGN_VERSION
  );
}

/**
 * Lyrics fetched for a song before its library entry exists (the entry is
 * created once the recording is chosen and separating), so they still
 * reach the entry and the first fit uses them.
 */
const fetchedLyrics = new Map<string, Lyrics>();
const pickedLyrics = new Map<string, LyricsPick>();

const lyricsQueries = new Map<string, { title: string; artist: string }>();

/** Remember the title and artist the user searched lyrics under. */
export function rememberLyricsSearch(songId: string, title: string, artist: string) {
  const q = { title: title.trim(), artist: artist.trim() };
  lyricsQueries.set(songId, q);
  saveToLibrary(songId, { lyricsQuery: q });
  // The corrected name is the song's name from now on: stage, home, exports.
  if (!q.title) return;
  const song = st().song;
  const named = song?.meta.id === songId ? song.meta : st().history.find((h) => h.id === songId);
  if (!named) return;
  const meta = withName(named, q);
  if (song?.meta.id === songId) st().patchSong({ meta });
  st().renameHistory(songId, meta.title, meta.artist);
}

// Songs renamed before the name was shown everywhere: their home cards too.
for (const h of st().history) {
  const q = libraryEntry(h.id)?.lyricsQuery;
  if (q?.title && (q.title !== h.title || (q.artist && q.artist !== h.artist) || h.artist.trim().toLowerCase() === q.title.trim().toLowerCase())) {
    const m = withName(h, q);
    st().renameHistory(h.id, m.title, m.artist);
  }
}

/** `meta` under the name the user gave the song (its corrected title, and artist when given). */
function withName(meta: SongMeta, q: { title: string; artist: string } | null | undefined): SongMeta {
  if (!q?.title) return meta;
  // An "artist" guessed from the video title that is really the song's name is no artist.
  const kept = meta.artist.trim().toLowerCase() === q.title.trim().toLowerCase() ? "" : meta.artist;
  return { ...meta, title: q.title, artist: q.artist || kept };
}

/** The title and artist to search lyrics under: the user's last search, else the song's. */
export function lyricsSearch(songId: string): { title: string; artist: string } | null {
  const e = libraryEntry(songId);
  const pick = e?.lyricsPick ?? pickedLyrics.get(songId);
  return e?.lyricsQuery ?? lyricsQueries.get(songId) ?? (pick ? { title: pick.title, artist: pick.artist } : null);
}

/** The lyrics the user chose for a song, if they chose any. */
export function lyricsPick(songId: string): LyricsPick | null {
  return libraryEntry(songId)?.lyricsPick ?? pickedLyrics.get(songId) ?? null;
}

/** Recordings whose progress a listener already follows. */
const watching = new Set<string>();
/** Recordings to fit again once their stopped run has ended. */
const restartWanted = new Set<string>();

/** Recordings the user stopped, so their pipeline ends quietly. */
const stopped = new Set<string>();

/**
 * Fit a song's lyrics to its singer: queued behind songs started earlier,
 * and carried on even if the song is closed. The open song shows progress
 * and gets the lyrics when they are ready.
 */
/** How to fit: the aligner alone (fast, the default), or Whisper hearing the whole song first. */
export type FitMode = "fast" | "whisper";

export function startLyrics(songId: string, mode: FitMode = "fast") {
  const entry = libraryEntry(songId);
  const sourceId = entry?.sourceId;
  if (!sourceId) return;
  const isOpen = st().song?.sourceId === sourceId;
  const running = preparing.get(sourceId);
  // A fast fit is running and Whisper was asked for: joining it would hand
  // back the fast result, so run Whisper once it ends (about a minute).
  const upgrade = running && mode === "whisper" && preparingMode.get(sourceId) === "fast";
  if (running && (stopped.has(sourceId) || upgrade)) {
    // Stopped, but its current step hasn't ended yet (Whisper notices
    // between chunks), or the wrong kind of fit: start again once it has.
    restartWanted.add(sourceId);
    if (isOpen) st().patchSong({ aligning: { stage: "queue", fraction: 0 } });
    // After every callback on the old run (its listener's clean-up too).
    void running.finally(() =>
      setTimeout(() => {
        if (restartWanted.delete(sourceId)) startLyrics(songId, mode);
      }),
    );
    return;
  }
  if (!running) {
    stopped.delete(sourceId);
    const l = entry.lyrics ?? fetchedLyrics.get(songId) ?? null;
    const published = l?.synced
      ? parseLrc(l.synced)
      : l?.plain
        ? linesFromPlain(l.plain)
        : null;
    prepareLyrics(songId, sourceId, published, mode);
  }
  // Until this recording's turn comes the backend sends nothing: "queue".
  if (isOpen) st().patchSong({ aligning: { stage: "queue", fraction: 0 } });
  // Already followed (a second click, or the song reopened): the earlier
  // listener still updates whichever song is open.
  if (watching.has(sourceId)) return;
  watching.add(sourceId);
  const name =
    st().history.find((m) => m.id === songId)?.title ??
    (isOpen ? st().song?.meta.title : undefined) ??
    "bài hát";
  const open = () => {
    const s = st().song;
    return s?.sourceId === sourceId ? s : null;
  };
  const show =
    (stage: "listen" | "time") => (source: string, fraction: number) => {
      if (source === sourceId && open() && !stopped.has(sourceId))
        st().patchSong({ aligning: { stage, fraction } });
    };
  const unlisten = [
    onTranscribeProgress(show("listen")),
    onAlignProgress(show("time")),
  ];
  void preparing
    .get(sourceId)!
    .then(({ lines: timed, error, warning }) => {
      const s = open();
      if (warning) st().toast(`${name}: ${warning}`, "error");
      if (timed && s) {
        // The new times are absolute, so an earlier nudge no longer applies.
        st().patchSong({
          aligning: null,
          lyrics: {
            ...s.lyrics,
            status: "ready",
            lines: withFixes(songId, timed),
          },
          userOffset: 0,
        });
        st().toast("Lời đã khớp theo giọng ca sĩ, từng chữ.", "success");
      } else if (timed) {
        st().toast(`Đã khớp xong lời "${name}".`, "success");
      } else {
        if (s && !restartWanted.has(sourceId)) st().patchSong({ aligning: null });
        if (error && error !== "cancelled")
          st().toast(`Không khớp được lời "${name}": ${error}`, "error");
      }
    })
    .finally(() => {
      watching.delete(sourceId);
      for (const u of unlisten) void u.then((f) => f());
    });
}

/** Stop fitting a song's lyrics (queued or running), so other songs go first. */
export function stopLyrics(songId: string) {
  const sourceId = libraryEntry(songId)?.sourceId;
  if (!sourceId) return;
  stopped.add(sourceId);
  restartWanted.delete(sourceId);
  void api.cancelLyrics(sourceId);
  if (st().song?.sourceId === sourceId) st().patchSong({ aligning: null });
}

const hasLetters = (t: string) => /\p{L}/u.test(t);
const lineWords = (t: string) =>
  t.toLowerCase().normalize("NFC").match(/[\p{L}\p{N}']+/gu) ?? [];

/** The open song's lyrics as text, a line each, corrections applied (stand-in hums left out). */
export function lyricsText(): string {
  const ly = st().song?.lyrics;
  if (!ly) return "";
  if (ly.lines)
    return ly.lines
      .map((l) => l.words.map((w) => w.text).join(" "))
      .filter(hasLetters)
      .join("\n");
  return ly.plain ?? "";
}

/** Share of words two lines have in common, in order (0–1). */
function lineLikeness(a: string, b: string): number {
  const [x, y] = [lineWords(a), lineWords(b)];
  if (!x.length || !y.length) return 0;
  let prev = new Array(y.length + 1).fill(0);
  for (const w of x) {
    const cur = [0];
    for (let j = 1; j <= y.length; j++)
      cur[j] = w === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  return (2 * prev[y.length]) / (x.length + y.length);
}

const lrcTime = (t: number) => {
  const m = Math.floor(t / 60);
  return `${String(m).padStart(2, "0")}:${(t - m * 60).toFixed(2).padStart(5, "0")}`;
};

/**
 * Lyrics the user edited or wrote. Lines kept from the current lyrics keep
 * their time, and new ones get one between their neighbours, so the result
 * is LRC and still guides the aligner; without any timed line, plain text.
 */
export function editedLyrics(text: string): Lyrics {
  const typed = text
    .split(/\r?\n/)
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(hasLetters);
  const old = (st().song?.lyrics.lines ?? []).filter(
    (l) => hasLetters(l.text) && l.start > 0,
  );
  // Each typed line to the next current line it resembles, in order.
  let at = 0;
  const times: (number | null)[] = typed.map((t) => {
    for (let i = at; i < Math.min(old.length, at + 6); i++)
      if (lineLikeness(t, old[i].words.map((w) => w.text).join(" ")) >= 0.6) {
        at = i + 1;
        return old[i].start;
      }
    return null;
  });
  const known = times.flatMap((t, i) => (t === null ? [] : [i]));
  if (!typed.length || !known.length)
    return { synced: null, plain: typed.join("\n") || null, instrumental: false };
  // New lines: evenly between the timed lines around them (3 s apart at the ends).
  const filled = times.map((t, i) => {
    if (t !== null) return t;
    const a = [...known].reverse().find((k) => k < i);
    const b = known.find((k) => k > i);
    if (a === undefined) return times[b!]! - 3 * (b! - i);
    if (b === undefined) return times[a]! + 3 * (i - a);
    return times[a]! + ((times[b]! - times[a]!) * (i - a)) / (b - a);
  });
  for (let i = 1; i < filled.length; i++)
    filled[i] = Math.max(filled[i], filled[i - 1] + 0.05);
  const lrc = typed.map((t, i) => `[${lrcTime(Math.max(0, filled[i]))}] ${t}`);
  return { synced: lrc.join("\n"), plain: null, instrumental: false };
}

/** Fit the open song again to its lyrics as corrected (word fixes and deleted lines folded in). */
export function refitWithFixes(): boolean {
  const song = st().song;
  if (!song) return false;
  const q = lyricsSearch(song.meta.id);
  return replaceLyrics(
    editedLyrics(lyricsText()),
    { label: "lời bạn đã sửa", title: q?.title ?? song.meta.title, artist: q?.artist ?? song.meta.artist },
    true,
  );
}

/** Whether the open song has word fixes or deleted lines not yet fitted again. */
export function hasFixes(): boolean {
  const id = st().song?.meta.id;
  return !!id && Object.keys(libraryEntry(id)?.fixes ?? {}).length > 0;
}

/** Whether the open song's lyrics are being fitted right now (they can't be swapped then). */
export function lyricsBusy(): boolean {
  const id = st().song?.sourceId;
  return !!id && preparing.has(id) && !stopped.has(id);
}

/**
 * Use lyrics the user picked or pasted for the open song: forget the old
 * fit, place them on the recording, and fit them to the singer again.
 */
export function replaceLyrics(
  l: Lyrics,
  pick: LyricsPick,
  /** The lyrics already include the user's word fixes: drop them. */
  clearFixes = false,
): boolean {
  const song = st().song;
  if (!song) return false;
  if (lyricsBusy()) {
    st().toast(
      "Đang khớp lời theo lời cũ. Bấm dừng khớp lời rồi chọn lại.",
      "error",
    );
    return false;
  }
  const id = song.meta.id;
  fetchedLyrics.set(id, l);
  pickedLyrics.set(id, pick);
  // Before the recording is chosen there is no entry yet: `buildFrom`
  // stores both when it creates it.
  saveToLibrary(id, {
    lyrics: l,
    lyricsPick: pick,
    aligned: undefined,
    ...(clearFixes ? { fixes: {} } : {}),
  });
  const lines = l.synced ? withFixes(id, parseLrc(l.synced)) : null;
  st().patchSong({
    lyrics: {
      status: lines?.length || l.plain || l.instrumental ? "ready" : "missing",
      lines: lines?.length ? lines : null,
      plain: l.plain,
      instrumental: l.instrumental,
    },
    userOffset: 0,
  });
  alignedFor = 0;
  void autoAlign(loadToken);
  const info = song.info;
  if (song.sourceId && info && !info.separating && !info.vocalRemoved && !l.instrumental)
    startLyrics(id);
  st().toast(`Đã lưu lời: ${pick.label}`, "success");
  return true;
}

/** A finished fit: the timed lines, or why there are none, and anything to warn about. */
interface Prepared {
  lines: Line[] | null;
  error: string | null;
  warning: string | null;
}

/** Lyrics being prepared, per recording: one pipeline each, however often the song is opened. */
const preparing = new Map<string, Promise<Prepared>>();
/** The kind of fit each of `preparing` is. */
const preparingMode = new Map<string, FitMode>();

/**
 * Listen to the singer, merge with the published lyrics, time every word,
 * and keep the result in the library. It runs to the end even if the song
 * is closed (the backend takes recordings one at a time, in order), so the
 * lyrics are ready next time; it ends between steps once stopped.
 */
// Exported for the pipeline bench (src-tauri/examples/align_server.rs).
export function prepareLyrics(
  songId: string,
  sourceId: string,
  published: Line[] | null,
  mode: FitMode = "fast",
): Promise<Prepared> {
  let job = preparing.get(sourceId);
  if (!job) {
    const halt = () => {
      if (stopped.has(sourceId)) throw "cancelled";
    };
    job = (async (): Promise<Prepared> => {
      const warnings: string[] = [];
      try {
        // Whisper hears the singer and merges what it heard with the lyrics.
        const hear = async () => {
          const { heard: raw, error } = await listen(sourceId, published);
          halt();
          if (error)
            warnings.push(
              published?.length
                ? `AI không nghe được giọng ca sĩ (${error}), nên chỉ canh theo lời có sẵn.`
                : `AI không nghe được giọng ca sĩ: ${error}`,
            );
          const heard = dropEchoes(dropRushed(raw ?? []));
          const report: MergeReport = { agreement: 1, replaced: false };
          const lines = heard.length ? mergeLyrics(published, heard, report) : published;
          if (published?.length && heard.length && report.agreement < 0.35) {
            const pct = Math.round(report.agreement * 100);
            warnings.push(
              report.replaced
                ? `lời tìm được có vẻ là bài khác (AI chỉ nghe thấy ${pct}% số dòng), nên dùng lời AI nghe ra. Chọn lại lời đúng ở tab Bài hát → Lời bài hát.`
                : `lời có vẻ không khớp bản thu này (AI chỉ nghe thấy ${pct}% số dòng). Kiểm tra lại ở tab Bài hát → Lời bài hát.`,
            );
          }
          return { lines, error };
        };
        // With published lyrics the words are known: only their timing is
        // needed, which the aligner (MMS) finds on its own, far lighter than
        // having Whisper hear the whole song. Whisper is for songs without
        // lyrics, and for lyrics the vocal doesn't fit.
        // Whisper only when asked for (or when there are no lyrics to time:
        // then hearing the singer is the only way to get any).
        const listened = mode === "whisper" || !published?.length;
        let { lines, error: heardError } = listened
          ? await hear()
          : { lines: published, error: null as string | null };
        if (!lines?.length)
          return { lines: null, error: heardError ?? "không có lời để canh", warning: null };
        let fit = newFit();
        let words = await timeWords(sourceId, lines, fit);
        halt();
        let issues = words ? findIssues(lines, words, fit) : [];
        // Whisper's version against the published lyrics timed alone (as the
        // fast fit does: a second, the aligner's model has already run). Keep
        // Whisper's only if it isn't worse: misheard, it fills the lyrics with
        // invented lines ("kamo lê nàt tu") that pass every other check.
        if (listened && published?.length && lines !== published) {
          const fastFit = newFit();
          const fastWords = await timeWords(sourceId, published, fastFit);
          halt();
          const fastIssues = fastWords ? findIssues(published, fastWords, fastFit) : [];
          // A line both fits put at the same time, unflagged in the
          // published one (in step with the LRC there), is confirmed.
          if (fastWords)
            issues = issues.filter(
              (it) =>
                !fastWords.some(
                  (l) =>
                    l.text === it.text &&
                    Math.abs(l.start - it.start) <= CONFIRM_GAP &&
                    !fastIssues.some((f) => f.text === l.text && Math.abs(f.start - l.start) < 0.01),
                ),
            );
          if (
            fastWords &&
            (!words ||
              issues.length > fastIssues.length + WORSE_ISSUES ||
              fit.heardShare < fastFit.heardShare - WORSE_SHARE)
          ) {
            warnings.push(
              words
                ? "Whisper nghe ra lời kém hơn lời có sẵn, nên đã canh theo lời có sẵn (như “Khớp nhanh”)."
                : "Whisper nghe ra lời không khớp đủ để canh, nên đã canh theo lời có sẵn (như “Khớp nhanh”).",
            );
            lines = published;
            words = fastWords;
            fit = fastFit;
            issues = fastIssues;
          }
        }
        // Lines that keep step with their neighbours' offset to the LRC were
        // found, whatever their score: sung English scores lower than
        // Vietnamese (one song: every line +42.6 s ± 0.3, median -2.8).
        const kept = inStep(fit.lrcDiffs).filter(Boolean).length;
        if (!listened && fit.score < MISFIT_SCORE && kept < fit.lrcDiffs.length * IN_STEP_SHARE)
          warnings.push(
            "lời có vẻ không khớp giọng hát (AI canh được rất ít chữ). Kiểm tra lại lời ở tab Bài hát → Lời bài hát, hoặc thử “Khớp kỹ (Whisper)”.",
          );
        if (issues.length)
          warnings.push(
            `${issues.length} dòng có thể canh sai (đánh dấu ⚠). Xem ở tab Bài hát → Dòng cần kiểm tra; sửa lời hoặc thử “Khớp kỹ (Whisper)”.`,
          );
        const warning = warnings.join(" ") || null;
        // Where the melody shows singing but no words were heard: a stand-in.
        const timed =
          words &&
          withHums(words, await api.melodyNotes(sourceId).catch(() => null));
        halt();
        if (timed)
          saveToLibrary(songId, {
            aligned: { sourceId, lines: timed, v: ALIGN_VERSION, issues },
          });
        return { lines: timed, error: timed ? null : "canh thời gian thất bại", warning };
      } catch (e) {
        const error = errorText(e);
        if (error !== "cancelled") console.warn("Lyrics alignment failed:", error);
        return { lines: null, error, warning: null };
      }
    })().finally(() => {
      preparing.delete(sourceId);
      preparingMode.delete(sourceId);
    });
    preparing.set(sourceId, job);
    preparingMode.set(sourceId, mode);
  }
  return job;
}

/** Letters only Vietnamese uses among Latin-script languages. */
const VI_LETTERS =
  /[ăâđêôơưàáạảãằắặẳẵầấậẩẫèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i;

/**
 * The language Whisper should hear: "vi" (which also picks the Vietnamese
 * lyrics model) unless the published lyrics are plainly another language,
 * then null for Whisper to detect it. Without lyrics: Vietnamese, as before.
 */
export function lyricLanguage(published: Line[] | null): "vi" | null {
  if (!published?.length) return "vi";
  const words = published.flatMap((l) => l.text.split(/\s+/)).filter(Boolean);
  const vi = words.filter((w) => VI_LETTERS.test(w)).length;
  return vi >= words.length * 0.15 ? "vi" : null;
}

/** What the singer actually sings (Whisper), or why it couldn't run. */
async function listen(
  sourceId: string,
  published: Line[] | null,
): Promise<{ heard: HeardLine[] | null; error: string | null }> {
  try {
    // Each distinct published line once: Whisper then knows the song's
    // words, which stops it inventing text over the singing.
    const prompt = published
      ? [...new Set(published.map((l) => l.text))].join(". ")
      : null;
    const heard = await api.transcribeVocal(sourceId, prompt, lyricLanguage(published));
    return { heard, error: null };
  } catch (e) {
    // Stopped by the user: end the whole pipeline, not just this step.
    if (errorText(e) === "cancelled") throw e;
    console.warn("Speech recognition failed:", errorText(e));
    return { heard: null, error: errorText(e) };
  }
}

/**
 * Below this median line score (mean log-probability of a line's letters)
 * the vocal doesn't fit the lyrics. Measured on one song: its own lyrics
 * -0.74, another song's under the same title -3.96.
 */
const MISFIT_SCORE = -2;

/**
 * A line scoring below this wasn't really found in the vocal. One alone is
 * often a tag or a hum ("(Hey, Kewtiie)", "Uhm-mm", still placed right);
 * two in a row are a passage this recording doesn't sing (a cover dropping
 * a verse: -6.9 to -8.7), which only hearing the singer can sort out.
 */
const UNSUNG_SCORE = -5;

/** A fitted line scoring below this is reported for the user to check. */
const DOUBT_SCORE = -3;

/** The open song's doubtful lines from its last fit (for the ⚠ marks and the list). */
export function lyricIssues(songId: string): LyricIssue[] {
  return libraryEntry(songId)?.aligned?.issues ?? [];
}

/** Whether two lines in a row score below `UNSUNG_SCORE`. */
function unsungPassage(times: (WordTime | null)[][]): boolean {
  const low = times.map((ws) => {
    const placed = ws.filter((w): w is WordTime => !!w);
    return placed.length > 0 && placed.reduce((a, w) => a + w.score, 0) / placed.length < UNSUNG_SCORE;
  });
  return low.some((l, i) => l && low[i + 1]);
}

/** The median over lines of each line's mean word score (0 = clearly sung). */
/** How well a fit went: scores, and each line's offset from its LRC time. */
interface Fit {
  score: number;
  unsung: boolean;
  lineScores: number[];
  /** Placed start − LRC start per line (empty without LRC times). */
  lrcDiffs: (number | null)[];
  /** Share of the words the aligner could hear (scoring at least `WORD_MIN`). */
  heardShare: number;
}

const newFit = (): Fit => ({ score: 0, unsung: false, lineScores: [], lrcDiffs: [], heardShare: 0 });

/** A line within this (seconds) of a neighbour's LRC offset keeps step with it. */
const IN_STEP = 0.5;
/** Share of lines in step above which the lyrics fit, whatever the scores. */
const IN_STEP_SHARE = 0.8;

/**
 * Per line: whether its offset to the LRC matches the previous or next
 * line's. Neighbours, not one global offset: LRC files timed to another
 * edit shift part-way through (a longer intro, a shorter interlude).
 */
function inStep(diffs: (number | null)[]): boolean[] {
  const near = (a: number | null, b: number | null | undefined) =>
    a !== null && b !== null && b !== undefined && Math.abs(a - b) <= IN_STEP;
  return diffs.map((d, i) => {
    const { prev, next, before, after } = sides(diffs, i);
    return near(d, prev) || near(d, next) || near(d, before) || near(d, after);
  });
}

/** The nearest offsets on each side of line `i`, and the median of up to three on each side. */
function sides(diffs: (number | null)[], i: number) {
  const pick = (from: number, step: number) => {
    const out: number[] = [];
    for (let j = from; j >= 0 && j < diffs.length && out.length < 3; j += step) {
      const d = diffs[j];
      if (d !== null) out.push(d);
    }
    return out;
  };
  const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : null);
  const b = pick(i - 1, -1);
  const a = pick(i + 1, 1);
  return { prev: b[0] ?? null, next: a[0] ?? null, before: median(b), after: median(a) };
}

/**
 * Lines the aligner could hardly find (a hum, an ad-lib: "Uhm-mm-mm, mm"
 * hung 1.8 s early on a held "m") moved, whole, to where the LRC puts them
 * by the lines around them, when those agree on one offset (after the
 * aligner's own guide, `guide_windows` in align.rs).
 */
function snapToLrc(first: (WordTime | null)[][], lrc: number[], scores: number[]): (WordTime | null)[][] {
  const start = (ws: (WordTime | null)[]) => ws.find((w): w is WordTime => !!w) ?? null;
  const end = (ws: (WordTime | null)[]) => [...ws].reverse().find((w): w is WordTime => !!w) ?? null;
  const diffs = first.map((ws, i) => {
    const s = start(ws);
    return s ? s.start - lrc[i] : null;
  });
  const onTime = inStep(diffs);
  // The offset the lines in step around a line agree on (up to three each
  // side; lines out of step don't count: in a chorus the aligner lost, a
  // run of them would outvote the rest).
  const reference = (from: number, step: number) => {
    const v: number[] = [];
    for (let j = from; j >= 0 && j < diffs.length && v.length < 3; j += step)
      if (onTime[j] && scores[j] >= REFERENCE_SCORE && diffs[j] !== null) v.push(diffs[j]!);
    return v.length ? v.sort((a, b) => a - b)[Math.floor(v.length / 2)] : null;
  };
  const target = first.map((ws, i) => {
    if (!start(ws) || onTime[i] || !(scores[i] < DOUBT_SCORE)) return null;
    const before = reference(i - 1, -1);
    const after = reference(i + 1, 1);
    // Both sides must agree: with lines in step on one side only (the end of
    // a song whose LRC is timed to another version) the LRC is no guide, and
    // the aligner's own guide has already kept the line near it.
    if (before === null || after === null || Math.abs(before - after) > IN_STEP) return null;
    return lrc[i] + (before + after) / 2;
  });
  const out = first.slice();
  first.forEach((ws, i) => {
    const s = start(ws);
    const e = end(ws);
    const to = target[i];
    if (!s || !e || to === null) return;
    // After the start of the line before's last word, not its end: a held
    // last word soaks up the hum after it ("(Mm-mm)" 2 s late). It is cut
    // short where this line now starts.
    const prev = out[i - 1] ?? [];
    const last = end(prev);
    const lo = last ? last.start + 0.1 : 0;
    const hi = target[i + 1] ?? start(out[i + 1] ?? [])?.start ?? Infinity;
    const at = Math.max(to, lo);
    if (last && last.end > at) out[i - 1] = prev.map((w) => (w === last ? { ...w, end: at } : w));
    const len = e.end - s.start;
    const room = hi - at;
    if (room < Math.min(len, 0.25 * ws.length)) return;
    const k = Math.min(1, room / len);
    out[i] = ws.map((w) =>
      w && {
        start: at + (w.start - s.start) * k,
        end: at + (w.end - s.start) * k,
        // Kept as placed: the line is where its neighbours say.
        score: Math.max(w.score, WORD_MIN),
      },
    );
  });
  return out;
}

/** Lines the aligner could hardly find (and not in step with the LRC): shown for the user to check. */
function findIssues(lines: Line[], words: Line[], fit: Fit): LyricIssue[] {
  const onTime = inStep(fit.lrcDiffs);
  const issues: LyricIssue[] = [];
  lines.forEach((l, i) => {
    const sc = fit.lineScores[i];
    // Same lines in the same order (the fast fit drops none); a chorus
    // repeats, so match by position, by text only as a fallback.
    const placed = words.length === lines.length ? words[i] : words.find((w) => w.text === l.text);
    if (sc !== undefined && sc < DOUBT_SCORE && placed && !onTime[i])
      issues.push({ text: placed.text, start: placed.start, score: Math.round(sc * 100) / 100 });
  });
  return issues;
}

/**
 * Whisper's fit loses to the published lyrics' with this many more flagged
 * lines, or this much less of its words heard by the aligner.
 */
const WORSE_ISSUES = 2;
/** Lines scoring below this can't vouch for an offset (as `GUIDE_REFERENCE` in align.rs). */
const REFERENCE_SCORE = -3;
/** Seconds within which both fits placing a line confirm it. */
const CONFIRM_GAP = 0.5;
const WORSE_SHARE = 0.05;

function medianLineScore(times: (WordTime | null)[][]): number {
  const lines = times
    .map((ws) => ws.filter((w): w is WordTime => !!w))
    .filter((ws) => ws.length)
    .map((ws) => ws.reduce((a, w) => a + w.score, 0) / ws.length)
    .sort((a, b) => a - b);
  return lines.length ? lines[Math.floor(lines.length / 2)] : -Infinity;
}

/** Word-level timing from the MMS aligner, choosing between disputed versions. */
async function timeWords(
  sourceId: string,
  lines: Line[],
  fit?: Fit,
): Promise<Line[] | null> {
  // Where Whisper heard each line (none for lines it didn't hear).
  const windows = (lines as MergedLine[]).map((l) => l.heardAt ?? null);
  // Published line times (LRC), when the lines are the published ones.
  const timed = lines.some((l) => l.start > 0);
  const lrc = timed && windows.every((w) => !w) ? lines.map((l) => l.start) : null;
  // Numbers are aligned as they are read out, in the lyrics' language.
  const vietnamese = lyricLanguage(lines) === "vi";
  const align = (texts: string[][]) =>
    api.alignLyrics(
      sourceId,
      texts.map((l) => l.map((w) => spokenForm(w, vietnamese))),
      windows,
      lrc,
    );
  const aligned = await align(lines.map((l) => l.words.map((w) => w.text)));
  const scores = aligned.map((ws) => {
    const placed = ws.filter((w): w is WordTime => !!w);
    return placed.length ? placed.reduce((a, w) => a + w.score, 0) / placed.length : NaN;
  });
  const first = lrc ? snapToLrc(aligned, lrc, scores) : aligned;
  if (fit) {
    fit.score = medianLineScore(aligned);
    fit.unsung = unsungPassage(aligned);
    fit.lrcDiffs = lrc
      ? first.map((ws, i) => {
          const at = ws.find((w): w is WordTime => !!w);
          return at ? at.start - lrc[i] : null;
        })
      : [];
    fit.lineScores = scores;
    const all = aligned.flat();
    fit.heardShare = all.filter((w) => w && w.score >= WORD_MIN).length / (all.length || 1);
  }
  let times = first.flat();
  // Where Whisper and the LRC disagree outright, align the other version
  // too and keep whichever the vocal fits better; then time the result.
  const merged = lines as MergedLine[];
  const variants = variantCount(merged);
  if (variants) {
    const results = [first];
    for (let v = 1; v <= variants; v++)
      results.push(await align(alternatives(merged, v)));
    const chosen = chooseVariants(merged, results);
    if (chosen.changed) {
      lines = chosen.lines;
      times = (
        await align(lines.map((l) => l.words.map((w) => w.text)))
      ).flat();
    }
  }
  // With most lines in step with the LRC the timing holds even where few
  // letters score well (a chorus under thick backing vocals at -4 to -7).
  const trusted = !!lrc && !!fit && inStep(fit.lrcDiffs).filter(Boolean).length >= fit.lrcDiffs.length * IN_STEP_SHARE;
  return retime(lines, times, lrc, trusted);
}

/** Move the whole LRC to where the vocal activity fits best; the applied offset, or null. */
async function shiftWhole(
  token: number,
  lines: Line[],
): Promise<number | null> {
  const env = await api.vocalActivity().catch(() => null);
  const now = st().song;
  if (!env || !isCurrent(token) || !now || now.userOffset !== 0) return null;
  const offset = estimateLyricOffset(env, lines);
  if (offset === null) return null;
  st().patchSong({ userOffset: offset });
  return offset;
}

/** Search for the original → download → AI separation. Lyrics load in parallel. */
export async function openSong(opened: SongMeta) {
  // Under the name the user corrected it to, if they did.
  const meta = withName(opened, libraryEntry(opened.id)?.lyricsQuery);
  const token = ++loadToken;
  resetPitchTrail();
  await api.pause().catch(() => {});
  const initial: SongState = {
    meta,
    phase: "searching",
    message: "Đang tìm bản thu gốc…",
    progress: 0,
    info: null,
    lyrics: {
      status: "loading",
      lines: null,
      plain: null,
      instrumental: false,
    },
    originals: [],
    sourceId: null,
    sourcePath: null,
    separation: null,
    userOffset: 0,
    aligning: null,
    keyAuto: true,
    busy: null,
  };
  useStore.setState({ song: initial, view: "stage", ended: false, pos: 0 });
  st().pushHistory(meta);

  const saved = libraryEntry(meta.id);
  const showLyrics = (l: Lyrics) => {
    const lines = l.synced ? withFixes(meta.id, parseLrc(l.synced)) : null;
    st().patchSong({
      lyrics: {
        status:
          lines?.length || l.plain || l.instrumental ? "ready" : "missing",
        lines: lines?.length ? lines : null,
        plain: l.plain,
        instrumental: l.instrumental,
      },
    });
    void autoAlign(token);
  };
  if (saved?.lyrics) {
    showLyrics(saved.lyrics);
  } else {
    api
      .getLyrics(meta)
      .then((l) => {
        // The user already picked lyrics by hand: keep theirs.
        if (!isCurrent(token) || pickedLyrics.has(meta.id)) return;
        showLyrics(l);
        fetchedLyrics.set(meta.id, l);
        saveToLibrary(meta.id, { lyrics: l });
      })
      .catch(() => {
        if (!isCurrent(token)) return;
        st().patchSong({
          lyrics: {
            status: "missing",
            lines: null,
            plain: null,
            instrumental: false,
          },
        });
        void autoAlign(token);
      });
  }

  // Sung before: reuse the chosen recording instead of searching again.
  if (saved?.sourceId) {
    st().patchSong({ originals: saved.originals });
    const source = saved.originals.find((r) => r.video.id === saved.sourceId)
      ?.video ?? {
      id: saved.sourceId,
      title: meta.title,
      channel: meta.artist,
      duration: meta.duration,
      views: null,
    };
    const ready = await api
      .stemsCached([saved.sourceId])
      .catch(() => [] as string[]);
    if (!isCurrent(token)) return;
    await buildFrom(source, token, ready.length ? saved.sourcePath : undefined);
    return;
  }

  // Picked from a YouTube search: that video is the recording.
  if (meta.video) {
    const originals = [{ video: meta.video, score: 100 }];
    st().patchSong({ originals });
    saveToLibrary(meta.id, { originals });
    await buildFrom(meta.video, token);
    return;
  }

  const q = `${meta.artist} ${meta.title.replace(/\s*[([].*?[)\]]/g, "")}`;
  const [official, plain] = await Promise.all([
    settle(api.ytSearch(`${q} official audio`, 8)),
    settle(api.ytSearch(`${q} audio`, 6)),
  ]);
  if (!isCurrent(token)) return;
  if (!official && !plain) {
    st().patchSong({
      phase: "error",
      message: "Không kết nối được YouTube. Kiểm tra mạng rồi thử lại.",
    });
    return;
  }
  const originals = rankOriginals(
    [...(official ?? []), ...(plain ?? [])],
    meta,
  );
  st().patchSong({ originals });
  saveToLibrary(meta.id, { originals: originals.slice(0, 6) });
  if (!originals.length) {
    st().patchSong({
      phase: "error",
      message: "Không tìm thấy bản thu nào của bài này.",
    });
    return;
  }
  await buildFrom(originals[0].video, token);
}

/**
 * Prepare `video` as the song's recording. `cachedPath` skips the download
 * when the separated stems are already on disk (the backend then never
 * needs the original file).
 */
async function buildFrom(video: Video, token: number, cachedPath?: string) {
  let path = cachedPath ?? "";
  if (!cachedPath) {
    st().patchSong({
      phase: "downloading",
      message: "Đang tải bản thu gốc…",
      progress: 0,
    });
    try {
      path = await api.ytDownload(video.id);
    } catch (e) {
      if (isCurrent(token))
        st().patchSong({ phase: "error", message: errorText(e) });
      return;
    }
    if (!isCurrent(token)) return;
  }
  st().patchSong({
    phase: "separating",
    message: cachedPath
      ? "Đang mở bài đã tách sẵn…"
      : "Đang tách giọng bằng AI…",
    sourceId: video.id,
    sourcePath: path,
    // Already separated: nothing to track, the stems just load.
    separation: cachedPath
      ? null
      : { job: token, fraction: 0, ready: 0, speed: 0 },
  });
  void loadVideo();
  try {
    // The load token doubles as the job id, so events from a song the user
    // has already left can be recognised and ignored.
    const info = await api.songSeparate(path, video.id, token);
    if (!isCurrent(token)) return;
    const songId = st().song?.meta.id;
    if (songId) {
      const originals = st().song?.originals ?? [];
      const prev = libraryEntry(songId);
      // A pick the user made while the recording was being prepared wins.
      const pick = prev?.lyricsPick ?? pickedLyrics.get(songId);
      const query = prev?.lyricsQuery ?? lyricsQueries.get(songId);
      const lyrics = (pick && fetchedLyrics.get(songId)) || prev?.lyrics || fetchedLyrics.get(songId);
      saveToLibrary(songId, {
        sourceId: video.id,
        sourcePath: path,
        originals: originals.slice(0, 6),
        ...(lyrics ? { lyrics } : {}),
        ...(pick ? { lyricsPick: pick } : {}),
        ...(query ? { lyricsQuery: query } : {}),
      });
    }
    applySongKey(info);
    // Cached songs come back complete; otherwise wait for the head start.
    st().patchSong(
      info.separating ? { info } : { info, phase: "ready", separation: null },
    );
    void autoAlign(token).finally(() => restoreSettings(token));
    void loadMelody(token);
    void loadBeats(token);
    void applyBacking(token);
  } catch (e) {
    if (!isCurrent(token) || errorText(e) === "superseded") return;
    await fallBackToRemover(path, errorText(e), token);
  }
}

/** Fetch the recording's HD video (picture only) for the background, when wanted. */
export async function loadVideo() {
  const { song, videoBg } = st();
  if (
    !videoBg ||
    !song?.sourceId ||
    song.video?.status === "loading" ||
    song.video?.status === "ready"
  )
    return;
  const id = song.sourceId;
  const mine = () => st().song?.sourceId === id;
  st().patchSong({ video: { status: "loading", progress: 0 } });
  const un = onVideoProgress((p) => {
    if (p.id === id && mine() && st().song?.video?.status === "loading")
      st().patchSong({ video: { status: "loading", progress: p.fraction } });
  });
  try {
    const path = await api.ytDownloadVideo(id);
    if (mine())
      st().patchSong({ video: { status: "ready", path, progress: 1 } });
  } catch (e) {
    if (mine())
      st().patchSong({
        video: { status: "error", progress: 0, message: errorText(e) },
      });
  } finally {
    void un.then((f) => f());
  }
}


/** Told when the harmony is turned on from elsewhere (the parts page), so its controls catch up. */
const backingListeners = new Set<() => void>();
export function onBackingChange(f: () => void): () => void {
  backingListeners.add(f);
  return () => backingListeners.delete(f);
}

/** The open song's automatic harmony (scale steps, empty = off; and its style): each song its own. */
export function backingChoice(): { degrees: number[]; style: BackingStyle } {
  const id = st().song?.meta.id;
  const b = id ? (libraryEntry(id)?.settings?.backing ?? pendingBacking.get(id)) : undefined;
  return { degrees: b?.degrees ?? [], style: b?.style ?? "choir" };
}

/** A harmony chosen before the song's library entry exists (saved with its settings later). */
const pendingBacking = new Map<string, { degrees: number[]; style: BackingStyle }>();

/** Choose the automatic harmony and make it for the open song (a few seconds). */
/** Where the open song's harmony belongs (chorus, climaxes, held notes), from its lyrics and loudness. */
export function suggestBacking(): HarmonySuggestion | null {
  const song = st().song;
  const lines = song?.lyrics.lines;
  if (!song || !lines?.length) return null;
  return suggestHarmony(lines, song.beats?.energy, ENERGY_STEP, song.userOffset);
}

/**
 * A harmony turned on for a song whose harmony lines were never chosen: put
 * it where an arranger would (the suggestion) rather than on the whole song.
 * Returns how many lines got it, 0 if left as it was.
 */
async function placeBackingFirstTime(): Promise<number> {
  const song = st().song;
  const lines = song?.lyrics.lines;
  if (!song || !lines?.length) return 0;
  const saved = songParts(song.meta.id);
  if (saved.backing.length || saved.autoBacking === false) return 0;
  const sugg = suggestBacking();
  if (!sugg?.lines.size) return 0;
  const backing = toParts(lines, sugg.lines, song.userOffset);
  const parts = { ...saved, backing };
  saveToLibrary(song.meta.id, { parts });
  const lead = saved.original.length ? leadParts(savedSegments(lines, saved.original, song.userOffset), saved.adjust?.original, saved.laps) : [];
  await api.songParts(backing, lead).catch(() => undefined);
  return sugg.lines.size;
}

export async function setBacking(degrees: number[], style: BackingStyle) {
  // Leaving the record's own backing (as loud as the music): back to a generated harmony's level.
  const was = backingChoice();
  if (was.degrees.length && was.style === "original" && style !== "original" && degrees.length) st().setParam("backing", 0.35);
  const id = st().song?.meta.id;
  if (id) {
    pendingBacking.set(id, { degrees, style });
    saveSettings();
  }
  st().patchSong({ busy: degrees.length ? (style === "original" ? "Đang tách bè gốc…" : "Đang tạo bè…") : null });
  followMusic();
  try {
    // The record's own backing sings only where the record has it: no placing.
    const placed = degrees.length && style !== "original" ? await placeBackingFirstTime() : 0;
    await api.songBacking(degrees, style);
    // (The record's own backing says so itself when its first split is done.)
    if (degrees.length && style !== "original")
      st().toast(
        (style === "choir"
          ? "Đã tạo bè hợp xướng theo giai điệu bài."
          : style === "voice"
            ? "Đã tạo bè từ giọng ca sĩ gốc."
            : "Đã tách bè gốc của bài: bè vang lên đúng những chỗ bản thu có bè.") +
          (placed ? ` Bè đặt ở ${placed} dòng điệp khúc và cao trào; sửa ở ✂ Phân đoạn.` : ""),
        "success",
      );
  } catch (e) {
    if (errorText(e) !== "superseded") st().toast(`Không tạo được bè: ${errorText(e)}`, "error");
  } finally {
    st().patchSong({ busy: null });
  }
}

/** The parts chosen for a song (none = harmony on the whole song, no original singer). */
export function songParts(songId: string): SongParts {
  return libraryEntry(songId)?.parts ?? { backing: [], original: [] };
}

/** Who sings each line of the open song's lyrics (duets), as marked in the parts editor. */
export function songSingers(): (Singer | undefined)[] {
  const song = st().song;
  const lines = song?.lyrics.lines ?? [];
  if (!song) return [];
  return lineSingers(lines, songParts(song.meta.id).singers, song.userOffset);
}

/** Choose the open song's parts: kept with the song and applied now. */
export async function setParts(parts: SongParts, lead?: [number, number, number, number, number, number][]) {
  const song = st().song;
  if (!song) return;
  saveToLibrary(song.meta.id, { parts });
  // Overlaps reaching into the user's lines are split by the male/female
  // model the first time: some seconds each.
  const overlaps = (lead ?? []).some(([a, fa, fb, b]) => fa - a > 0.02 || b - fb > 0.02);
  if (overlaps) st().toast("Đang tách hai giọng ở chỗ hát chồng (lần đầu mất khoảng 20 giây mỗi chỗ)…", "info");
  try {
    await api.songParts(parts.backing, lead ?? parts.original.map(([a, b]): [number, number, number, number, number, number] => [a, a, b, b, 0, 0]));
    // Lines marked for harmony with the harmony off: turn it on (a choir a
    // third above), or marking them would do nothing.
    if (parts.backing.length && !backingChoice().degrees.length) {
      st().toast("Đã lưu phân đoạn và bật bè hợp xướng quãng 3 trên. Đổi kiểu bè ở tab Trộn → Bè tự động.", "success");
      await setBacking([2], "choir");
      backingListeners.forEach((f) => f());
      return;
    }
    st().toast("Đã lưu phân đoạn.", "success");
  } catch (e) {
    if (errorText(e) !== "superseded") st().toast(`Không áp dụng được phân đoạn: ${errorText(e)}`, "error");
  }
}

/** Once the separated vocal is in: the song's parts, then the chosen automatic harmony. */
async function applyBacking(token: number) {
  const song = st().song;
  if (song && isCurrent(token) && song.info && !song.info.separating) {
    // Redrawn by the current rules around the lines they cover (older saves
    // could reach into the next line).
    const saved = songParts(song.meta.id);
    const lines = song.lyrics.lines ?? [];
    const parts = {
      original: lines.length
        ? leadParts(savedSegments(lines, saved.original, song.userOffset), saved.adjust?.original, saved.laps)
        : saved.original.map(([a, b]): [number, number, number, number, number, number] => [a, a, b, b, 0, 0]),
      backing: normalizeParts(lines, saved.backing, song.userOffset, saved.adjust?.backing),
    };
    if (parts.backing.length || parts.original.length)
      await api.songParts(parts.backing, parts.original).catch(() => undefined);
  }
  const { degrees, style } = backingChoice();
  if (!degrees.length || !isCurrent(token) || !song?.info || song.info.separating || song.info.vocalRemoved) return;
  followMusic();
  // The choir follows the melody: have it first (cached after the first time).
  await api.songBacking(degrees, style).catch(() => undefined);
}

/**
 * The record's own backing is as loud as on the record: its level follows
 * the instrumental's (the two were mixed together in the studio), so it has
 * no level of its own to set.
 */
function followMusic() {
  const { degrees, style } = backingChoice();
  if (!degrees.length || style !== "original") return;
  const p = st().params;
  if (p.instrumental !== undefined && p.backing !== p.instrumental) st().setParam("backing", p.instrumental);
}
useStore.subscribe((s, prev) => {
  if (s.params.instrumental !== prev.params.instrumental) followMusic();
});

// Splitting a song's own backing takes minutes: say when it is done, from any tab.
void onBackingProgress((p) => {
  if (p.fraction >= 1 && p.source === st().song?.sourceId) st().toast("Đã tách xong bè gốc của bài: bè đã vang lên ở những chỗ bài có bè.", "success");
});

/** Find the song's beat (once per recording, then cached) for countdowns on the beat. */
async function loadBeats(token: number) {
  const song = st().song;
  if (!isCurrent(token) || !song?.sourceId || !song.info || song.info.separating || song.info.vocalRemoved || song.beats) return;
  const beats = await api.songBeats(song.sourceId).catch(() => null);
  if (isCurrent(token) && beats) st().patchSong({ beats });
}

/** Find the original singer's melody (once per recording, then cached) for the note bars. */
async function loadMelody(token: number) {
  const song = st().song;
  if (
    !isCurrent(token) ||
    !song?.sourceId ||
    !song.info ||
    song.info.separating ||
    song.info.vocalRemoved ||
    song.melody
  )
    return;
  const notes = await api.melodyNotes(song.sourceId).catch(() => null);
  if (isCurrent(token) && notes) st().patchSong({ melody: notes });
}

/** Put back the key, tempo, lyric timing and autotune key set for this song last time. */
async function restoreSettings(token: number) {
  const song = st().song;
  if (
    !isCurrent(token) ||
    song?.restored ||
    !song?.info ||
    song.info.separating
  )
    return;
  const s = libraryEntry(song.meta.id)?.settings;
  // Each song has its own mix; a song without one starts from the defaults,
  // not from whatever the last song used.
  st().setParams(Object.fromEntries(SONG_MIX.map((k) => [k, s?.mix?.[k] ?? DEFAULT_PARAMS[k]])));
  if (s) {
    if (s.userOffset) st().patchSong({ userOffset: s.userOffset });
    if (s.trim) st().patchSong({ trim: s.trim });
    if (s.cuts?.length) st().patchSong({ cuts: s.cuts });
    if (s.key) {
      st().patchSong({ keyAuto: false });
      st().setParams({ tune_key: s.key.tonic, tune_scale: s.key.scale });
    }
    if (
      s.semitones !== song.info.semitones ||
      Math.abs(s.tempo - song.info.tempo) > 1e-3
    )
      await transform(s.semitones, s.tempo);
  }
  // Kept on the song itself, so a reload of this module can't lose it.
  if (isCurrent(token)) {
    st().patchSong({ restored: true });
    // A harmony chosen before the settings were back: keep it with them.
    if (pendingBacking.has(song.meta.id)) saveSettings();
  }
}

/** Key and tempo just picked but still being rendered (song id, values). */
let wanted: { song: string; semitones: number; tempo: number } | null = null;

/** Save this song's settings as they are now (the key/tempo being rendered counts). */
function saveSettings() {
  const { song, params } = st();
  if (!song?.info || !song.restored) return;
  const w = wanted?.song === song.meta.id ? wanted : null;
  saveToLibrary(song.meta.id, {
    settings: {
      semitones: w?.semitones ?? song.info.semitones,
      tempo: w?.tempo ?? song.info.tempo,
      userOffset: song.userOffset,
      key: song.keyAuto
        ? undefined
        : {
            tonic: Math.round(params.tune_key),
            scale: Math.round(params.tune_scale),
          },
      trim: song.trim,
      cuts: song.cuts?.length ? song.cuts : undefined,
      mix: Object.fromEntries(SONG_MIX.map((k) => [k, params[k] ?? DEFAULT_PARAMS[k]])),
      backing: pendingBacking.get(song.meta.id) ?? libraryEntry(song.meta.id)?.settings?.backing,
    },
  });
}

/** Levels that belong to a song (its mix), not to the singer's voice. */
const SONG_MIX = ["instrumental", "guide", "backing", "lead"] as const;

/** Remember a key/tempo the moment it is picked, before it has been rendered. */
export function rememberTransform(semitones: number, tempo: number) {
  const id = st().song?.meta.id;
  if (!id) return;
  wanted = { song: id, semitones, tempo };
  saveSettings();
}

// Remember per-song changes (after the saved ones are back in place).
useStore.subscribe((s, prev) => {
  const song = s.song;
  const was = prev.song;
  if (
    !song?.info ||
    !was ||
    song.meta.id !== was.meta.id ||
    !song.restored ||
    !was.restored
  )
    return;
  const changed =
    song.userOffset !== was.userOffset ||
    song.info.semitones !== was.info?.semitones ||
    song.info.tempo !== was.info?.tempo ||
    song.keyAuto !== was.keyAuto ||
    song.trim !== was.trim ||
    song.cuts !== was.cuts ||
    SONG_MIX.some((k) => s.params[k] !== prev.params[k]) ||
    (!song.keyAuto &&
      (s.params.tune_key !== prev.params.tune_key ||
        s.params.tune_scale !== prev.params.tune_scale));
  if (changed) saveSettings();
});

/** When the AI can't run, the basic remover still gives a usable track. */
async function fallBackToRemover(path: string, reason: string, token: number) {
  st().toast(
    `Không tách giọng bằng AI được (${reason}). Chuyển sang lọc giọng cơ bản.`,
    "error",
  );
  st().patchSong({
    phase: "separating",
    message: "Đang lọc giọng…",
    separation: null,
  });
  try {
    const info = await api.songVocalRemoval(path);
    if (!isCurrent(token)) return;
    applySongKey(info);
    st().patchSong({ info, phase: "ready" });
  } catch (e) {
    if (isCurrent(token) && errorText(e) !== "superseded")
      st().patchSong({ phase: "error", message: errorText(e) });
  }
}

/** Route separator events to the current song. Call once at startup. */
export function listenForSeparation() {
  const progress = onSeparateProgress((p) => {
    const song = st().song;
    if (p.job !== loadToken || !song?.info?.separating) return;
    const patch: Partial<SongState> = { separation: p };
    if (
      song.phase === "separating" &&
      p.ready >= startThreshold(p, song.info.sourceDuration)
    )
      patch.phase = "ready";
    st().patchSong(patch);
  });
  const done = onSeparateDone(({ job, info }) => {
    const song = st().song;
    if (job !== loadToken || !song) return;
    st().patchSong({
      info,
      separation: null,
      phase: song.phase === "separating" ? "ready" : song.phase,
    });
    void autoAlign(job).finally(() => restoreSettings(job));
    void loadMelody(job);
    void loadBeats(job);
    void applyBacking(job);
  });
  const failed = onSeparateError(({ job, message }) => {
    const song = st().song;
    if (job !== loadToken || !song?.sourcePath) return;
    void api.pause();
    void fallBackToRemover(song.sourcePath, message, job);
  });
  return () => {
    for (const un of [progress, done, failed]) void un.then((f) => f());
  };
}

/** Use a different recording of the song (e.g. if the first had an intro). */
export async function switchSource(r: Ranked) {
  const token = ++loadToken;
  await api.pause().catch(() => {});
  resetPitchTrail();
  st().patchSong({
    userOffset: 0,
    info: null,
    restored: false,
    melody: null,
    beats: null,
    video: null,
  });
  await buildFrom(r.video, token);
}

export async function switchToVocalRemover() {
  const path = st().song?.sourcePath;
  if (!path) return;
  const token = ++loadToken;
  await api.pause().catch(() => {});
  st().patchSong({
    phase: "separating",
    message: "Đang lọc giọng…",
    separation: null,
  });
  try {
    const info = await api.songVocalRemoval(path);
    if (!isCurrent(token)) return;
    applySongKey(info);
    st().patchSong({ info, phase: "ready" });
  } catch (e) {
    if (isCurrent(token) && errorText(e) !== "superseded")
      st().patchSong({ phase: "error", message: errorText(e) });
  }
}

export async function transform(semitones: number, tempo: number) {
  const song = st().song;
  if (!song?.info) return;
  st().patchSong({
    busy:
      semitones !== song.info.semitones
        ? "Đang đổi tông…"
        : "Đang đổi nhịp độ…",
  });
  try {
    const info = await api.songTransform(semitones, tempo);
    if (
      wanted &&
      wanted.semitones === info.semitones &&
      Math.abs(wanted.tempo - info.tempo) < 1e-3
    )
      wanted = null;
    st().patchSong({ info, busy: null });
    applySongKey(info);
  } catch (e) {
    st().patchSong({ busy: null });
    if (errorText(e) !== "superseded") st().toast(errorText(e), "error");
  }
}

/**
 * Correct the spelling of word `k` in line `li` of the open song. The fix is
 * kept for the song and applied to every line with the same text.
 */
export function fixWord(li: number, k: number, text: string) {
  const song = st().song;
  const line = song?.lyrics.lines?.[li];
  const w = line?.words[k];
  const t = text.trim().replace(/\s+/g, " ");
  if (!song || !line || !w || t === w.text) return;
  // Fixes are kept per original word; this one may already be a piece of
  // a split word, so rebuild the whole original word's text around it.
  const src = w.src ?? k;
  const group = line.words.filter((x, j) => (x.src ?? j) === src);
  const replaced = group
    .map((x) => (x === w ? t : x.text))
    .filter(Boolean)
    .join(" ");
  const orig = line.orig ?? line.text;
  const key = `${orig}|${src}`;
  const fixes = { ...(libraryEntry(song.meta.id)?.fixes ?? {}) };
  if (replaced === (line.base ?? line.words)[src]?.text) delete fixes[key];
  else fixes[key] = replaced;
  saveToLibrary(song.meta.id, { fixes });
  st().patchSong({
    lyrics: {
      ...song.lyrics,
      lines: withFixes(song.meta.id, song.lyrics.lines!),
    },
  });
}

/** The open song's line flagged by `issue` (same text, near its time), or -1. */
export function issueLine(issue: LyricIssue): number {
  const lines = st().song?.lyrics.lines ?? [];
  return lines.findIndex((l) => l.text === issue.text && Math.abs(l.start - issue.start) < 1.5);
}

/**
 * Move line `li` of the open song `dt` seconds (all its words), for a line
 * the fit placed a little early or late. Kept with the fitted lyrics, so it
 * stays; its warning (if any) moves with it.
 */
export function nudgeLine(li: number, dt: number) {
  const song = st().song;
  const line = song?.lyrics.lines?.[li];
  if (!song || !line) return;
  const id = song.meta.id;
  const shift = (l: Line): Line => ({
    ...l,
    start: l.start + dt,
    end: l.end + dt,
    words: l.words.map((w) => ({ ...w, start: w.start + dt, end: w.end + dt })),
    ...(l.base ? { base: l.base.map((w) => ({ ...w, start: w.start + dt, end: w.end + dt })) } : {}),
  });
  const aligned = libraryEntry(id)?.aligned;
  if (aligned) {
    // The saved line: the same one before corrections (its original text), at the same time.
    const key = line.orig ?? line.text;
    const j = aligned.lines.findIndex((l) => (l.orig ?? l.text) === key && Math.abs(l.start - line.start) < 0.05);
    const lines = aligned.lines.slice();
    if (j >= 0) lines[j] = shift(lines[j]);
    const issues = aligned.issues?.map((it) => (it.text === line.text && Math.abs(it.start - line.start) < 1.5 ? { ...it, start: it.start + dt } : it));
    saveToLibrary(id, { aligned: { ...aligned, lines, issues } });
  }
  const lines = song.lyrics.lines!.slice();
  lines[li] = shift(line);
  st().patchSong({ lyrics: { ...song.lyrics, lines } });
}

/**
 * Give the words of line `li` of the open song new times (`times[i]` for
 * `words[i]`). With `save`, they are kept with the fitted lyrics (a word
 * split by a correction gives its original word the span of its pieces);
 * without, only the stage has them (for hearing them before saving).
 */
export function retimeWords(li: number, times: { start: number; end: number }[], save: boolean) {
  const song = st().song;
  const line = song?.lyrics.lines?.[li];
  if (!song || !line || times.length !== line.words.length) return;
  const words = line.words.map((w, i) => ({ ...w, start: times[i].start, end: times[i].end }));
  const moved: Line = { ...line, words, start: words[0].start, end: words[words.length - 1].end };
  if (save) {
    const id = song.meta.id;
    const aligned = libraryEntry(id)?.aligned;
    const key = line.orig ?? line.text;
    const j = aligned ? aligned.lines.findIndex((l) => (l.orig ?? l.text) === key && Math.abs(l.start - line.start) < 0.05) : -1;
    if (aligned && j >= 0) {
      const old = aligned.lines[j];
      const span = (k: number) => {
        const of = words.filter((w, i) => (w.src ?? i) === k);
        return of.length ? { start: Math.min(...of.map((w) => w.start)), end: Math.max(...of.map((w) => w.end)) } : null;
      };
      const ws = old.words.map((w, k) => ({ ...w, ...(span(k) ?? {}) }));
      const lines = aligned.lines.slice();
      lines[j] = { ...old, words: ws, start: ws[0]?.start ?? old.start, end: ws[ws.length - 1]?.end ?? old.end };
      const issues = aligned.issues?.filter((it) => !(it.text === line.text && Math.abs(it.start - line.start) < 1.5));
      saveToLibrary(id, { aligned: { ...aligned, lines, issues } });
    }
  }
  const lines = song.lyrics.lines!.slice();
  lines[li] = moved;
  st().patchSong({ lyrics: { ...song.lyrics, lines } });
}

/** The user checked a flagged line and it is right: drop its warning. */
export function dismissIssue(issue: LyricIssue) {
  const song = st().song;
  const aligned = song && libraryEntry(song.meta.id)?.aligned;
  if (!song || !aligned) return;
  const issues = (aligned.issues ?? []).filter((it) => !(it.text === issue.text && Math.abs(it.start - issue.start) < 0.01));
  saveToLibrary(song.meta.id, { aligned: { ...aligned, issues } });
  // Re-render what reads the warnings (the stage's ⚠, this list).
  st().patchSong({ lyrics: { ...song.lyrics, lines: song.lyrics.lines?.slice() ?? null } });
}

/**
 * Delete a whole line (the audience shouting, an announcer): every word of
 * it fixed to nothing, so it stays gone when the lyrics are fitted again.
 * Lines with the same text go too. Offers to undo.
 */
export function deleteLine(li: number) {
  const song = st().song;
  const line = song?.lyrics.lines?.[li];
  if (!song || !line) return;
  const id = song.meta.id;
  const before = libraryEntry(id)?.fixes ?? {};
  const orig = line.orig ?? line.text;
  const fixes = { ...before };
  (line.base ?? line.words).forEach((_, k) => (fixes[`${orig}|${k}`] = ""));
  saveToLibrary(id, { fixes });
  const lines = song.lyrics.lines!;
  st().patchSong({ lyrics: { ...song.lyrics, lines: withFixes(id, lines) } });
  st().toast(`Đã xóa dòng “${line.text}”.`, "info", {
    label: "Hoàn tác",
    run: () => {
      saveToLibrary(id, { fixes: before });
      const now = st().song;
      // The lines as they were (the deleted one included), corrections re-applied.
      if (now?.meta.id === id)
        st().patchSong({
          lyrics: { ...now.lyrics, lines: withFixes(id, lines) },
        });
    },
  });
}

export function closeSong() {
  loadToken++;
  void api.songUnload();
  useStore.setState({ song: null, view: "search", playing: false });
}
