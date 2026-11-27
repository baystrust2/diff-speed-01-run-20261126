// A fast drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of
// input { old, new }, two texts, as one string. Written from the rule in the kit's
// RULES.txt (and the header of the house baseline's vendor/makefun-diff/index.js):
// lines cut after every "\n"; common prefix, then common suffix, kept; between them
// Myers's greedy search, keeping on each diagonal the path furthest into the old
// text, the deletion's when a deletion and an insertion reach the same point, never
// past either text's end, no edge pruning, every run of equal lines followed as far
// as it goes, the first path to reach both ends the script; the patch as specified
// (makefun-diff/1 header, hunks with 3 context lines, runs at most 6 kept lines
// apart sharing a hunk, "%" after a line with no trailing newline).
//
// Speed comes from doing the same search on interned line ids in flat typed
// arrays, with no per-step allocation, and from emitting each patch segment as one
// slice of the original text instead of one string per line.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const NL = /\n(?!$)/g;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Tokenize a text into interned line ids, plus the line starts for patch output. */
function tokenize(text, mapNL, mapBare, nextId) {
  const parts = text.split('\n');
  // The empty text has no lines; any other text ends with a newline exactly
  // when its last part is empty.
  const endsNL = text.endsWith('\n') || text.length === 0;
  const n = endsNL ? parts.length - 1 : parts.length;
  const ids = new Int32Array(n + 1);
  const starts = new Uint32Array(n + 1);
  ids[n] = -1; // snake sentinel: never equal to a real id (>= 0) nor to b's (-2)
  let at = 0;
  for (let i = 0; i < n; i++) {
    starts[i] = at;
    at += parts[i].length + 1;
    const bare = i === n - 1 && !endsNL;
    const map = bare ? mapBare : mapNL;
    let id = map.get(parts[i]);
    if (id === undefined) {
      id = nextId.value++;
      map.set(parts[i], id);
    }
    ids[i] = id;
  }
  starts[n] = text.length;
  return { parts, n, endsNL, ids, starts };
}

/** The V rows of the search, kept between cases: row d lives at offset d*d. */
let VBUF16 = new Uint16Array(1 << 24);
let VBUF32 = new Int32Array(1 << 24);

/**
 * The edit runs of the middle region (ids a[0..n), b[0..m), both with a sentinel
 * at their end: a[n] = -1, b[m] = -2), as [{ kind, count }] in order, kind one of
 * KEEP/DELETE/INSERT. The same search the rule states, with the same tie-break.
 * The rows hold each diagonal's furthest x; while the middle fits in 16 bits
 * they are Uint16 (0xffff the dead mark), else Int32 (-1 the dead mark).
 */
let VBACK = null;

/**
 * The edit runs of the middle region. V is the rows' store, already sized for
 * the search (grown here when the search outgrows it, and handed back in
 * VBACK); DEAD is the value no real x can take in it. Called with one V type
 * throughout a run, so the search stays monomorphic.
 */
function editRuns(a, b, n, m, V, DEAD) {
  if (n === 0 && m === 0) return [];
  const km = n - m;
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) { x++; y++; }
  V[0] = x;
  let D = -1;
  if (x === n && y === m) D = 0;
  for (let d = 1; D < 0 && d <= n + m; d++) {
    const need = d * d + 2 * d + 1;
    if (need > V.length) {
      const grown = new V.constructor(V.length * 2);
      grown.set(V);
      V = grown;
    }
    const prevOff = (d - 1) * (d - 1);
    const curOff = d * d;
    // Edge diagonal k = -d: only an insertion, from diagonal -d + 1 (prevOff).
    {
      const px = V[prevOff];
      if (px !== DEAD && px + d - 1 < m) {
        let xx = px;
        let yy = xx + d;
        while (a[xx] === b[yy]) { xx++; yy++; }
        V[curOff] = xx;
      } else {
        V[curOff] = DEAD;
      }
    }
    // Interior diagonals k = -d + 2 .. d - 2, step 2. Each step's insertion
    // source is the next step's deletion source, so it is carried along.
    let pxDel = V[prevOff];
    let pxIns = V[prevOff + 2];
    let curIdx = curOff + 2;
    for (let k = -d + 2; k <= d - 2; k += 2) {
      let xx;
      if (pxDel !== DEAD && pxDel < n) {
        const delX = pxDel + 1;
        xx = pxIns !== DEAD && pxIns - k - 1 < m && pxIns > delX ? pxIns : delX;
      } else if (pxIns !== DEAD && pxIns - k - 1 < m) {
        xx = pxIns;
      } else {
        V[curIdx] = DEAD;
        curIdx += 2;
        pxDel = pxIns;
        pxIns = V[prevOff + k + d + 2];
        continue;
      }
      let yy = xx - k;
      while (a[xx] === b[yy]) { xx++; yy++; }
      V[curIdx] = xx;
      curIdx += 2;
      pxDel = pxIns;
      pxIns = V[prevOff + k + d + 2];
    }
    // Edge diagonal k = d: only a deletion, from diagonal d - 1.
    {
      const px = V[prevOff + 2 * d - 2];
      if (px !== DEAD && px < n) {
        let xx = px + 1;
        let yy = xx - d;
        while (a[xx] === b[yy]) { xx++; yy++; }
        V[curOff + 2 * d] = xx;
      } else {
        V[curOff + 2 * d] = DEAD;
      }
    }
    // Only diagonal km can have reached both ends; it was visited this d when
    // |km| <= d and d - km is even, and its row entry says how far it reached.
    if (km >= -d && km <= d && ((d - km) & 1) === 0 && V[curOff + km + d] === n) D = d;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the search back from (D, km) to (0, 0), re-deriving each step's choice
  // from the stored rows, exactly as the forward search chose it.
  const opsK = [];
  const opsC = [];
  let d = D;
  let k = km;
  x = V[D * D + km + D];
  while (d > 0) {
    const prevOff = (d - 1) * (d - 1);
    let delX = -2;
    let insX = -2;
    let pxDel = DEAD;
    let pxIns = DEAD;
    if (k > -d) {
      pxDel = V[prevOff + k - 1 + d - 1];
      if (pxDel !== DEAD && pxDel < n) delX = pxDel + 1;
    }
    if (k < d) {
      pxIns = V[prevOff + k + 1 + d - 1];
      if (pxIns !== DEAD && pxIns - k - 1 < m) insX = pxIns;
    }
    if (delX >= insX) {
      const snake = x - (pxDel + 1);
      if (snake > 0) { opsK.push(KEEP); opsC.push(snake); }
      opsK.push(DELETE);
      opsC.push(1);
      x = pxDel;
      k = k - 1;
    } else {
      const snake = x - pxIns;
      if (snake > 0) { opsK.push(KEEP); opsC.push(snake); }
      opsK.push(INSERT);
      opsC.push(1);
      x = pxIns;
      k = k + 1;
    }
    d--;
  }
  if (x > 0) { opsK.push(KEEP); opsC.push(x); }
  // Reverse and merge consecutive runs of one kind, as the linked-list path does.
  const runs = [];
  for (let i = opsK.length - 1; i >= 0; i--) {
    const kind = opsK[i];
    const count = opsC[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  VBACK = V;
  return runs;
}

/** One patch segment: the lines [s, e) of a text, each with its op in front. */
function segment(op, text, starts, s, e, nLines, endsNL) {
  if (s >= e) return '';
  let chunk = op + text.slice(starts[s], starts[e]).replace(NL, '\n' + op);
  if (e === nLines && !endsNL) chunk += '\n%\n';
  return chunk;
}

/** make.fun's own patch of two texts, as one string. */
function diffPatch(oldText, newText) {
  const mapNL = new Map();
  const mapBare = new Map();
  const nextId = { value: 0 };
  const A = tokenize(oldText, mapNL, mapBare, nextId);
  const B = tokenize(newText, mapNL, mapBare, nextId);
  // The bare last line's id must differ from the same content with a newline:
  // tokenize already keeps them in separate maps, but both maps share one
  // counter, so a bare id can equal a with-newline id of another content only
  // when the maps disagree -- they cannot: each id is handed out once.
  const a = A.ids;
  const b = B.ids;
  const n = A.n;
  const m = B.n;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  // The middle region: fresh id arrays with the other side's sentinel, so the
  // snake stops at either end (a's sentinel -1, b's -2, never equal).
  const am = new Int32Array(n - prefix - suffix + 1);
  const bm = new Int32Array(m - prefix - suffix + 1);
  am.set(a.subarray(prefix, n - suffix));
  bm.set(b.subarray(prefix, m - suffix));
  am[n - prefix - suffix] = -1;
  bm[m - prefix - suffix] = -2;
  const nMid = n - prefix - suffix;
  const mMid = m - prefix - suffix;
  // x stays below 65535 while the middle fits in 16 bits; otherwise the same
  // search runs on 32-bit rows.
  const small = nMid < 65535 && mMid < 65535;
  runs.push(...editRuns(am, bm, nMid, mMid, small ? VBUF16 : VBUF32, small ? 0xffff : -1));
  if (small) VBUF16 = VBACK;
  else VBUF32 = VBACK;
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept
  // lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      if (at < c.o) out.push(segment('=', oldText, A.starts, at, c.o, n, A.endsNL));
      if (c.dels > 0) out.push(segment('-', oldText, A.starts, c.o, c.o + c.dels, n, A.endsNL));
      if (c.ins > 0) out.push(segment('+', newText, B.starts, c.p, c.p + c.ins, m, B.endsNL));
      at = c.o + c.dels;
    }
    if (at < oldEnd) out.push(segment('=', oldText, A.starts, at, oldEnd, n, A.endsNL));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
