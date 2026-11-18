// Motion & pacing: camera movement per shot, how scenes change (transitions), and musical rhythm.
// Works on tiny greyscale frames (64x36) so a minute of video analyses in a few seconds.
import { execFile } from "node:child_process";
import { FFMPEG } from "./video.js";

const W = 64, H = 36;

function grab(args, maxBuffer = 1 << 27) {
  return new Promise((res) => execFile(FFMPEG, args, { encoding: "buffer", maxBuffer }, (e, out) => res(out || Buffer.alloc(0))));
}

async function frames(video, start, dur, fps) {
  const buf = await grab(["-v", "error", "-ss", String(start), "-t", String(dur), "-i", video, "-an",
    "-vf", `fps=${fps},scale=${W}:${H}:flags=area,format=gray`, "-f", "rawvideo", "-"]);
  const out = [];
  for (let i = 0; (i + 1) * W * H <= buf.length; i++) out.push(buf.subarray(i * W * H, (i + 1) * W * H));
  return out;
}

const at = (f, x, y) => f[Math.max(0, Math.min(H - 1, y)) * W + Math.max(0, Math.min(W - 1, x))];

/** Best global move from frame a to b: shift (dx, dy) in pixels and zoom (scale), by brute-force search on the centre. */
function globalMove(a, b) {
  let best = { err: Infinity, dx: 0, dy: 0, sc: 1 };
  for (const sc of [0.96, 1, 1.04]) {
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      let err = 0;
      for (let y = 6; y < H - 6; y += 2) for (let x = 8; x < W - 8; x += 2) {
        const sx = Math.round((x - W / 2) * sc + W / 2 + dx), sy = Math.round((y - H / 2) * sc + H / 2 + dy);
        err += Math.abs(b[y * W + x] - at(a, sx, sy));
      }
      if (err < best.err) best = { err, dx, dy, sc };
    }
  }
  return best;
}

const mean = (f) => f.reduce((s, v) => s + v, 0) / f.length;
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
function sharp(f) {   // mean absolute Laplacian: drops during blur transitions
  let s = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++)
    s += Math.abs(4 * f[y * W + x] - f[y * W + x - 1] - f[y * W + x + 1] - f[(y - 1) * W + x] - f[(y + 1) * W + x]);
  return s / ((W - 2) * (H - 2));
}

function describeShot(moves, energy) {
  if (!moves.length) return { camera: "still", energy: "static" };
  // push in = content grows, so each new pixel samples nearer the old centre (scale < 1)
  const sum = moves.reduce((s, m) => ({ dx: s.dx + m.dx, dy: s.dy + m.dy, z: s.z + (m.sc < 1 ? 1 : m.sc > 1 ? -1 : 0) }), { dx: 0, dy: 0, z: 0 });
  const n = moves.length, jitter = moves.filter((m, i) => i && (m.dx !== moves[i - 1].dx || m.dy !== moves[i - 1].dy)).length / n;
  let camera = "still";
  if (Math.abs(sum.z) / n > 0.25) camera = sum.z > 0 ? "push in (zoom)" : "pull out";
  else if (Math.abs(sum.dx) / n > 0.25 || Math.abs(sum.dy) / n > 0.25)
    camera = Math.abs(sum.dx) >= Math.abs(sum.dy) ? (sum.dx > 0 ? "pan / slide left" : "pan / slide right") : (sum.dy > 0 ? "tilt / scroll up" : "tilt / scroll down");
  else if (jitter > 0.5) camera = "handheld / floating";
  const e = energy < 1.5 ? "static" : energy < 5 ? "gentle" : energy < 12 ? "lively" : "fast";
  return { camera, energy: e };
}

/** Tempo of the soundtrack (BPM) from the onset envelope's autocorrelation, plus where the beats fall. */
async function rhythm(video, start, dur) {
  const raw = await grab(["-v", "error", "-ss", String(start), "-t", String(dur), "-i", video, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]);
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
  const hop = 80;                                                            // 100 envelope frames per second
  const env = [];
  for (let i = 0; i + hop <= pcm.length; i += hop) { let s = 0; for (let j = i; j < i + hop; j++) s += pcm[j] * pcm[j]; env.push(Math.sqrt(s / hop)); }
  if (env.length < 400) return null;
  const on = env.map((v, i) => Math.max(0, v - (env[i - 1] ?? v)));       // onset strength
  let best = { bpm: null, r: 0 };
  for (let bpm = 70; bpm <= 180; bpm++) {
    const lag = 6000 / bpm; let r = 0;
    for (let i = 0; i + lag * 2 < on.length; i++) r += on[i] * (on[Math.round(i + lag)] + 0.5 * on[Math.round(i + 2 * lag)]);
    if (r > best.r) best = { bpm, r };
  }
  if (!best.bpm) return null;
  // phase: the offset whose beat grid collects the most onset energy
  const period = 6000 / best.bpm; let phase = 0, pr = -1;
  for (let ph = 0; ph < period; ph++) { let r = 0; for (let t = ph; t < on.length; t += period) r += on[Math.round(t)] || 0; if (r > pr) { pr = r; phase = ph; } }
  return { bpm: best.bpm, beatPeriod: period / 100, firstBeat: start + phase / 100 };
}

export async function analyseMotion(video, start, dur, boundaries) {
  const fps = Math.min(8, Math.max(2, 900 / dur));
  const fr = await frames(video, start, dur, fps);
  if (fr.length < 4) return null;
  const lumas = fr.map(mean), sharps = fr.map(sharp);
  const pairs = fr.slice(1).map((f, i) => ({ d: diff(fr[i], f), m: globalMove(fr[i], f) }));
  // gradual transitions (dissolves, blur fades) change little per frame but a lot over ~0.8 s: add those boundaries too
  const half = Math.max(1, Math.round(fps * 0.4));
  // use the change left over AFTER undoing the camera move, so a scroll or pan isn't mistaken for a new scene
  const resid = pairs.map((p) => p.m.err / 288);   // 288 = samples globalMove compares
  const pile = resid.map((_, i) => resid.slice(Math.max(0, i - half), i + half + 1).reduce((s, v) => s + v, 0));
  const med = [...pile].sort((a, b) => a - b)[Math.floor(pile.length / 2)] || 0;
  const found = [];
  pile.forEach((v, i) => {
    // ...and the frames either side must show a different scene, not the same shot after some handheld wobble
    const a = fr[Math.max(0, i - half)], b = fr[Math.min(fr.length - 1, i + half + 1)];
    const differs = globalMove(a, b).err / 288 > Math.max(10, 3 * (med / (2 * half + 1)));
    if (differs && v > Math.max(8, med * 4) && v >= (pile[i - 1] ?? 0) && v >= (pile[i + 1] ?? 0)) {
      const t = start + (i + 1) / fps;
      if (!found.length || t - found.at(-1) > 1.2) found.push(t);
    }
  });
  // keep a boundary only if the picture ~0.5 s either side really differs once camera movement is undone
  const resMed = [...resid].sort((a, b) => a - b)[Math.floor(resid.length / 2)] || 0;
  const realChange = (t) => {
    const i = Math.round((t - start) * fps), a = fr[Math.max(0, i - half - 1)], b = fr[Math.min(fr.length - 1, i + half + 1)];
    return globalMove(a, b).err / 288 > Math.max(10, 3 * resMed);
  };
  const merged = [...boundaries, ...found].sort((a, b) => a - b).filter((b, i, a) => !i || b - a[i - 1] > 0.8).filter(realChange);
  // shots between boundaries (cuts, settled changes and gradual transitions)
  const edges = [start, ...merged.filter((b) => b > start + 0.5 && b < start + dur - 0.5), start + dur];
  const shots = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const i0 = Math.ceil((edges[k] - start) * fps) + 1, i1 = Math.floor((edges[k + 1] - start) * fps) - 1;
    const inner = pairs.slice(i0, Math.max(i0, i1)).filter((p) => p.d < 25);   // ignore the transition frames
    const energy = inner.length ? inner.reduce((s, p) => s + p.d, 0) / inner.length : 0;
    shots.push({ start: +edges[k].toFixed(1), end: +edges[k + 1].toFixed(1), ...describeShot(inner.map((p) => p.m), energy) });
  }
  // how each boundary changes
  const sharpMed = [...sharps].sort((a, b) => a - b)[Math.floor(sharps.length / 2)] || 1;
  const transitions = edges.slice(1, -1).map((b) => {
    const c = Math.round((b - start) * fps), w = Math.ceil(fps * 0.6), lo = Math.max(0, c - w);
    const win = pairs.slice(lo, c + w), seg = lumas.slice(lo, c + w), shp = sharps.slice(lo, c + w);
    const peak = Math.max(...win.map((p) => p.d), 0), busy = win.filter((p) => p.d > Math.max(3, peak * 0.35)).length;
    const moved = win.some((p) => Math.abs(p.m.dx) >= 3 || Math.abs(p.m.dy) >= 3);
    let type;
    const blurred = Math.min(...shp) < sharpMed * 0.55 && busy >= 2;
    if (Math.min(...seg) < 18) type = blurred ? "blur fade through black" : "fade through black";
    else if (blurred) type = "blur dissolve";
    else if (Math.max(...seg) > 240 && Math.max(...seg) - Math.min(...seg) > 25) type = "fade through white";
    else if (moved && busy >= 2) type = "whip / slide";
    else if (busy <= 1 && peak > 18) type = "hard cut";
    else type = "crossfade / morph";
    return { at: +b.toFixed(1), type, seconds: +(Math.max(1, busy) / fps).toFixed(2) };
  });
  const beat = await rhythm(video, start, dur);
  if (beat) {
    const inner = edges.slice(1, -1);
    const onBeat = inner.filter((b) => { const ph = ((b - beat.firstBeat) % beat.beatPeriod + beat.beatPeriod) % beat.beatPeriod; return Math.min(ph, beat.beatPeriod - ph) < 0.09; });
    beat.cutsOnBeat = inner.length ? Math.round((100 * onBeat.length) / inner.length) : null;
  }
  return { shots, transitions, rhythm: beat };
}

export function motionText(mo) {
  if (!mo) return [];
  const L = ["Motion & pacing (measured):"];
  const lens = mo.shots.map((s) => s.end - s.start);
  L.push(`  Shots: ${mo.shots.length}, average ${(lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length)).toFixed(1)} s`
    + (mo.rhythm ? ` | music ~${mo.rhythm.bpm} BPM (beat every ${mo.rhythm.beatPeriod.toFixed(2)} s)${mo.rhythm.cutsOnBeat !== null ? `, ${mo.rhythm.cutsOnBeat}% of scene changes land on a beat` : ""}` : ""));
  const kinds = {};
  for (const t of mo.transitions) (kinds[t.type] ||= []).push(t.seconds);
  L.push(`  Transitions: ${Object.entries(kinds).map(([k, v]) => `${v.length}x ${k} (~${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2)} s)`).join(", ") || "none"}`);
  const cams = {};
  for (const s of mo.shots) cams[s.camera] = (cams[s.camera] || 0) + 1;
  L.push(`  Camera: ${Object.entries(cams).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} x${v}`).join(", ")}`);
  L.push(`  Per shot: ${mo.shots.map((s) => `[${s.start}-${s.end}s] ${s.camera}, ${s.energy}`).join(" | ")}`);
  return L;
}
