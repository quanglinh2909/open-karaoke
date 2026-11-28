import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { retimeWords } from "../lib/loader";
import { songTime, useStore } from "../lib/store";

type Span = { start: number; end: number };

/** Shortest a word can be (seconds). */
const MIN_WORD = 0.08;

/** Lyric time now (the song's clock, with its tempo and the user's offset). */
function lyricNow(): number {
  const s = useStore.getState().song;
  return songTime() * (s?.info?.tempo ?? 1) - (s?.userOffset ?? 0);
}

/** Play from lyric time `t`. */
function playFrom(t: number) {
  const s = useStore.getState().song;
  void api.seek(Math.max(0, (t + (s?.userOffset ?? 0)) / (s?.info?.tempo ?? 1)));
  void api.play();
}

/**
 * Words kept in order without overlapping after word `k` changed: the ones
 * after it move later as needed, keeping their length, and the ones before
 * it end sooner (at least `MIN_WORD` long); the last ends before `limit`.
 */
function settle(s: Span[], k: number, limit: number): Span[] {
  const out = s.map((x) => ({ ...x }));
  // Later words move later, keeping their length, until a gap takes it up.
  for (let i = k + 1; i < out.length; i++) {
    const push = out[i - 1].end - out[i].start;
    if (push <= 0) break;
    out[i].start += push;
    out[i].end += push;
  }
  for (let i = k - 1; i >= 0; i--) {
    if (out[i].end > out[i + 1].start) out[i].end = out[i + 1].start;
    if (out[i].start > out[i].end - MIN_WORD) out[i].start = out[i].end - MIN_WORD;
  }
  const last = out[out.length - 1];
  if (last && last.end > limit) last.end = Math.max(last.start + MIN_WORD, limit);
  return out.map((x) => ({ start: Math.round(x.start * 100) / 100, end: Math.round(x.end * 100) / 100 }));
}

type Drag = { k: number; mode: "move" | "start" | "end"; x0: number; from: Span[]; moved: boolean };

/**
 * Timing a line word by word on a timeline: each word a block as long as
 * it is sung. Drag a block to move the word, its right edge to make it
 * longer or shorter (the next words make room), its left edge to start it
 * sooner or later; click one to hear it. Or tap along first: each press of
 * Space (or the big button) starts the next word, held for as long as it is
 * sung. Changes show on stage at once; saved with "Lưu".
 */
export function WordTimer() {
  const li = useStore((s) => s.wordTimer);
  const line = useStore((s) => (li === null ? null : (s.song?.lyrics.lines?.[li] ?? null)));
  const close = () => useStore.getState().set({ wordTimer: null });
  // The line as it was, to put back on cancel.
  const original = useRef<Span[] | null>(null);
  const [times, setTimes] = useState<Span[]>([]);
  const [changed, setChanged] = useState(false);
  const [tapping, setTapping] = useState(false);
  const tapsRef = useRef<{ start: number; end: number | null }[]>([]);
  const [tapCount, setTapCount] = useState(0);
  const [now, setNow] = useState(-Infinity);
  const box = useRef<HTMLDivElement | null>(null);
  const lane = useRef<HTMLDivElement | null>(null);
  const drag = useRef<Drag | null>(null);
  const [width, setWidth] = useState(560);

  useEffect(() => {
    if (li === null || !line) {
      original.current = null;
      return;
    }
    if (!original.current) {
      original.current = line.words.map((w) => ({ start: w.start, end: w.end }));
      setTimes(original.current);
      setChanged(false);
      setTapping(false);
      tapsRef.current = [];
      setTapCount(0);
      box.current?.focus();
    }
  }, [li, line]);

  // The playhead.
  useEffect(() => {
    if (li === null) return;
    let raf = 0;
    const loop = () => {
      setNow(lyricNow());
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [li]);

  useEffect(() => {
    const el = lane.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [li, times.length]);

  if (li === null || !line || !original.current || times.length !== line.words.length) return null;
  const n = line.words.length;
  const nextLine = useStore.getState().song?.lyrics.lines?.[li + 1];
  const limit = (nextLine?.start ?? Infinity) - 0.05;

  // The timeline: the line's original span with room either side (grown if words move out).
  const all = [...original.current, ...times];
  const v0 = Math.min(...all.map((s) => s.start)) - 0.6;
  const v1 = Math.max(...all.map((s) => s.end)) + 0.6;
  const pps = width / (v1 - v0);
  const xOf = (t: number) => (t - v0) * pps;

  const apply = (next: Span[]) => {
    setTimes(next);
    setChanged(true);
    retimeWords(li, next, false);
  };

  // ---- dragging
  const down = (e: React.PointerEvent, k: number, mode: Drag["mode"]) => {
    if (tapping) return;
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { k, mode, x0: e.clientX, from: times, moved: false };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x0;
    if (Math.abs(dx) > 3) d.moved = true;
    if (!d.moved) return;
    const dt = dx / pps;
    const s = d.from.map((x) => ({ ...x }));
    const w = s[d.k];
    if (d.mode === "move") {
      w.start += dt;
      w.end += dt;
    } else if (d.mode === "end") w.end = Math.max(w.start + MIN_WORD, w.end + dt);
    else w.start = Math.min(w.end - MIN_WORD, w.start + dt);
    setTimes(settle(s, d.k, limit));
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.moved) apply(times);
    // Hear the word (a click, or after moving it).
    playFrom(times[d.k].start - 1);
  };

  // ---- tapping along
  const startTapping = () => {
    tapsRef.current = [];
    setTapCount(0);
    setTapping(true);
    playFrom(times[0].start - 2);
  };
  const press = () => {
    if (!tapping || tapsRef.current.length >= n) return;
    tapsRef.current = [...tapsRef.current, { start: lyricNow(), end: null }];
    setTapCount(tapsRef.current.length);
  };
  const release = () => {
    const t = tapsRef.current;
    if (!tapping || !t.length) return;
    const last = t[t.length - 1];
    if (last.end === null && lyricNow() - last.start >= 0.2) last.end = lyricNow();
    if (t.length < n) return;
    setTapping(false);
    // Each word from its tap, as long as it was held (else as long as before), never past the next.
    const s = t.map(({ start, end }, i) => {
      const len = Math.max(0.12, original.current![i].end - original.current![i].start);
      const cap = i + 1 < t.length ? t[i + 1].start : limit;
      return { start, end: Math.max(start + MIN_WORD, Math.min(end ?? start + len, cap)) };
    });
    const next = settle(s, 0, limit);
    apply(next);
    playFrom(next[0].start - 1);
  };

  const cancel = () => {
    if (changed && original.current) retimeWords(li, original.current, false);
    void api.pause();
    close();
  };
  const save = () => {
    retimeWords(li, times, true);
    void api.pause();
    useStore.getState().toast("Đã lưu giờ từng chữ của dòng.", "success");
    close();
  };

  // Ticks every half second along the timeline.
  const ticks: number[] = [];
  for (let t = Math.ceil(v0 * 2) / 2; t <= v1; t += 0.5) ticks.push(t);
  const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

  return (
    <div
      className="modal-bg"
      tabIndex={-1}
      ref={box}
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
      onKeyDown={(e) => {
        if (e.key === " ") {
          e.preventDefault();
          if (e.repeat) return;
          if (tapping) press();
          else startTapping();
        } else if (e.key === "Escape") cancel();
        else if (e.key === "Enter" && changed && !tapping) save();
      }}
      onKeyUp={(e) => {
        if (e.key === " ") {
          e.preventDefault();
          release();
        }
      }}
    >
      <div className="modal word-timer">
        <h3>Chỉnh giờ từng chữ</h3>
        <div className="sub">
          {tapping
            ? `Nhấn Space khi ca sĩ bắt đầu mỗi chữ, giữ khi chữ còn ngân, thả khi hết (${tapCount}/${n})`
            : "Kéo mép phải của một chữ để nó dài ra hoặc ngắn lại, kéo cả chữ để dời nó; bấm vào chữ để nghe. Các chữ sau tự nhường chỗ."}
        </div>
        <div className="wt-lane" ref={lane} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
          {ticks.map((t) => (
            <div key={t} className={`wt-tick ${Number.isInteger(t) ? "major" : ""}`} style={{ left: xOf(t) }}>
              {Number.isInteger(t) && <span>{clock(t)}</span>}
            </div>
          ))}
          {times.map((s, k) => {
            const sung = now >= s.start;
            const next = tapping && k === tapCount;
            return (
              <div
                key={k}
                className={`wt-block ${sung ? "sung" : ""} ${next ? "next" : ""}`}
                style={{ left: xOf(s.start), width: Math.max(6, (s.end - s.start) * pps) }}
                onPointerDown={(e) => down(e, k, "move")}
                title={`${line.words[k].text}: ${s.start.toFixed(2)}–${s.end.toFixed(2)} s (dài ${(s.end - s.start).toFixed(2)} s)`}
              >
                <div className="wt-edge left" onPointerDown={(e) => down(e, k, "start")} />
                <span>{line.words[k].text}</span>
                <div className="wt-edge right" onPointerDown={(e) => down(e, k, "end")} />
              </div>
            );
          })}
          {now > v0 && now < v1 && <div className="wt-head" style={{ left: xOf(now) }} />}
        </div>
        {tapping ? (
          <button
            className="btn primary wt-tap"
            onMouseDown={(e) => {
              e.preventDefault();
              press();
            }}
            onMouseUp={release}
          >
            Gõ nhịp ({tapCount}/{n}): nhấn khi bắt đầu chữ, giữ khi ngân
          </button>
        ) : (
          <div className="row" style={{ gap: 8, marginTop: 14 }}>
            <button className="btn" style={{ flex: 1 }} onClick={startTapping} title="Đặt nhanh cả dòng bằng cách gõ theo giọng hát (phím Space)">
              ⌨ Gõ nhịp cả dòng
            </button>
            <button className="btn" onClick={() => playFrom(times[0].start - 1)}>
              ▶ Nghe cả dòng
            </button>
          </div>
        )}
        <div className="row" style={{ gap: 8, marginTop: 18, justifyContent: "flex-end" }}>
          <button className="btn" onClick={cancel}>
            Hủy
          </button>
          <button className="btn primary" onClick={save} disabled={!changed || tapping}>
            Lưu
          </button>
        </div>
      </div>
    </div>
  );
}
