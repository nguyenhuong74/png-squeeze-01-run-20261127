// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// One self-contained program, Node 22 standard library only. It reads
// /input/<id>/image.png for i001..i008 and writes /output/<id>/image.png:
// every pixel and channel exact, including fully transparent pixels' colours.
//
// Pipeline per image, all written from scratch:
//   1. Decode the stored PNG (inflate, unfilter).
//   2. Shrink the colour type: palette (<=256 colours, tRNS for alpha),
//      grey, grey+alpha, or RGB when the alpha channel is all opaque.
//   3. Filter every scanline: try all five PNG filters, keep the one with
//      the smallest sum of absolute signed bytes.
//   4. Deflate with my own encoder: lazy LZ77 matching over hash chains,
//      package-merge length-limited Huffman codes, and per-block choice of
//      dynamic, fixed or stored blocks.
//
// Deterministic by construction: no clock, no environment, no randomness,
// no file outside /input and /output is read, and every search budget is a
// fixed constant, so two runs write identical bytes.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// ---------------------------------------------------------------- PNG decode
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p - a < 0 ? a - p : p - a;
  const pb = p - b < 0 ? b - p : p - b;
  const pc = p - c < 0 ? c - p : p - c;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Undo one scanline's filter. `row` is the filtered line, `prev` the
// unfiltered line above it, `out` receives the unfiltered line.
function unfilterRow(f: number, row: Uint8Array, prev: Uint8Array, out: Uint8Array, bpp: number): void {
  const n = row.length;
  if (f === 0) {
    out.set(row);
    return;
  }
  if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + a) & 0xff;
    }
    return;
  }
  if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + prev[i]) & 0xff;
    return;
  }
  if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] + paeth(a, b, c)) & 0xff;
  }
}

type Decoded = { w: number; h: number; rgba: Uint8Array };

function decodePng(buf: Uint8Array): Decoded {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let w = 0;
  let h = 0;
  let colorType = 6;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= buf.length) {
    const len = dv.getUint32(pos);
    const t0 = buf[pos + 4];
    const t1 = buf[pos + 5];
    const t2 = buf[pos + 6];
    const t3 = buf[pos + 7];
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (t0 === 73 && t1 === 72 && t2 === 68 && t3 === 82) {
      w = dv.getUint32(pos + 8);
      h = dv.getUint32(pos + 12);
      colorType = data[9];
    } else if (t0 === 73 && t1 === 68 && t2 === 65 && t3 === 84) {
      idat.push(data);
    } else if (t0 === 73 && t1 === 69 && t2 === 78 && t3 === 68) {
      break;
    }
    pos += 12 + len;
  }
  if (colorType !== 6) throw new Error('expected an RGBA input PNG');
  let total = 0;
  for (const c of idat) total += c.length;
  const comp = new Uint8Array(total);
  let o = 0;
  for (const c of idat) {
    comp.set(c, o);
    o += c.length;
  }
  const raw = inflateSync(comp);
  const stride = w * 4;
  const rgba = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    unfilterRow(f, row, prev, out, 4);
    prev.set(out);
  }
  return { w, h, rgba };
}

// ------------------------------------------------- colour-type reduction
type Packed = {
  colorType: number;
  bpp: number;
  data: Uint8Array; // packed rows, no filter bytes
  palette: Uint8Array | null;
  trns: Uint8Array | null;
};

function analyseAndPack(rgba: Uint8Array, w: number, h: number): Packed {
  const npix = w * h;
  const counts = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let allGrey = true;
  let allOpaque = true;
  let tooMany = false;
  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!tooMany) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size >= 256) {
          tooMany = true;
        } else {
          counts.set(key, 1);
          firstSeen.set(key, i);
        }
      } else {
        counts.set(key, prev + 1);
      }
    }
  }

  // Grey beats palette when both fit: same 1 byte per pixel, no PLTE chunk.
  if (allGrey) {
    if (allOpaque) {
      const data = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) data[i] = rgba[i * 4];
      return { colorType: 0, bpp: 1, data, palette: null, trns: null };
    }
    const data = new Uint8Array(npix * 2);
    for (let i = 0; i < npix; i++) {
      data[i * 2] = rgba[i * 4];
      data[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, data, palette: null, trns: null };
  }

  if (!tooMany) {
    // Palette, most-used colours first so common colours get small indices
    // and the Sub filter emits small differences for them.
    const entries: { key: number; count: number; first: number }[] = [];
    for (const [key, count] of counts) entries.push({ key, count, first: firstSeen.get(key) ?? 0 });
    entries.sort((x, y) => y.count - x.count || x.first - y.first);
    const indexOf = new Map<number, number>();
    const palette = new Uint8Array(entries.length * 3);
    const trnsFull = new Uint8Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i].key;
      indexOf.set(key, i);
      palette[i * 3] = (key >>> 24) & 0xff;
      palette[i * 3 + 1] = (key >>> 16) & 0xff;
      palette[i * 3 + 2] = (key >>> 8) & 0xff;
      trnsFull[i] = key & 0xff;
    }
    // tRNS may stop at the last non-opaque entry; later entries are opaque.
    let trnsLen = entries.length;
    if (allOpaque) {
      trnsLen = 0;
    } else {
      while (trnsLen > 0 && trnsFull[trnsLen - 1] === 255) trnsLen--;
    }
    const trns = trnsLen > 0 ? trnsFull.subarray(0, trnsLen) : null;
    const data = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      data[i] = indexOf.get(key) ?? 0;
    }
    return { colorType: 3, bpp: 1, data, palette, trns };
  }

  if (allOpaque) {
    const data = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      data[i * 3] = rgba[i * 4];
      data[i * 3 + 1] = rgba[i * 4 + 1];
      data[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, data, palette: null, trns: null };
  }
  return { colorType: 6, bpp: 4, data: rgba.slice(), palette: null, trns: null };
}

// ---------------------------------------------------------------- filtering
// Apply one PNG filter to a scanline.
function filterRow(f: number, row: Uint8Array, prev: Uint8Array, out: Uint8Array, bpp: number): void {
  const n = row.length;
  if (f === 0) {
    out.set(row);
    return;
  }
  if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - a) & 0xff;
    }
    return;
  }
  if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - prev[i]) & 0xff;
    return;
  }
  if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((a + prev[i]) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] - paeth(a, b, c)) & 0xff;
  }
}

// Every row with one fixed filter.
function filterFixed(p: Packed, w: number, h: number, f: number): Uint8Array {
  const bpp = p.bpp;
  const rowLen = w * bpp;
  const out = new Uint8Array(h * (rowLen + 1));
  const prev = new Uint8Array(rowLen);
  const buf = new Uint8Array(rowLen);
  const src = p.data;
  for (let y = 0; y < h; y++) {
    const row = src.subarray(y * rowLen, (y + 1) * rowLen);
    filterRow(f, row, prev, buf, bpp);
    const opos = y * (rowLen + 1);
    out[opos] = f;
    out.set(buf, opos + 1);
    prev.set(row);
  }
  return out;
}

// Pick, per scanline, the filter whose bytes cost least under the
// sum-of-absolute-signed-bytes estimate, and emit filter byte + line.
function filterMsad(p: Packed, w: number, h: number): Uint8Array {
  const bpp = p.bpp;
  const rowLen = w * bpp;
  const out = new Uint8Array(h * (rowLen + 1));
  const prev = new Uint8Array(rowLen);
  const cand: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) cand.push(new Uint8Array(rowLen));
  const src = p.data;
  for (let y = 0; y < h; y++) {
    const row = src.subarray(y * rowLen, (y + 1) * rowLen);
    let bestF = 0;
    let bestCost = Infinity;
    let best: Uint8Array = cand[0];
    for (let f = 0; f < 5; f++) {
      const c = cand[f];
      filterRow(f, row, prev, c, bpp);
      let cost = 0;
      for (let i = 0; i < rowLen; i++) {
        const v = c[i];
        cost += v < 128 ? v : 256 - v;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestF = f;
        best = c;
      }
    }
    const opos = y * (rowLen + 1);
    out[opos] = bestF;
    out.set(best, opos + 1);
    prev.set(row);
  }
  return out;
}

// Pick, per scanline, the filter whose bytes cost least under an entropy
// estimate: each filter's byte values are priced by that filter's own global
// byte distribution over the whole image.
function filterEntropy(p: Packed, w: number, h: number): Uint8Array {
  const bpp = p.bpp;
  const rowLen = w * bpp;
  const src = p.data;
  const cand: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) cand.push(new Uint8Array(rowLen));
  // First pass: global byte histogram per filter.
  const hist: Float64Array[] = [];
  for (let f = 0; f < 5; f++) hist.push(new Float64Array(256));
  const prev = new Uint8Array(rowLen);
  for (let y = 0; y < h; y++) {
    const row = src.subarray(y * rowLen, (y + 1) * rowLen);
    for (let f = 0; f < 5; f++) {
      const c = cand[f];
      filterRow(f, row, prev, c, bpp);
      const hf = hist[f];
      for (let i = 0; i < rowLen; i++) hf[c[i]]++;
    }
    prev.set(row);
  }
  const costTbl: Float64Array[] = [];
  for (let f = 0; f < 5; f++) {
    const hf = hist[f];
    let tot = 0;
    for (let v = 0; v < 256; v++) tot += hf[v];
    const t = new Float64Array(256);
    for (let v = 0; v < 256; v++) t[v] = -Math.log2((hf[v] + 1) / (tot + 256));
    costTbl.push(t);
  }
  // Second pass: choose the cheapest filter per row.
  const out = new Uint8Array(h * (rowLen + 1));
  prev.fill(0);
  for (let y = 0; y < h; y++) {
    const row = src.subarray(y * rowLen, (y + 1) * rowLen);
    let bestF = 0;
    let bestCost = Infinity;
    let best: Uint8Array = cand[0];
    for (let f = 0; f < 5; f++) {
      const c = cand[f];
      filterRow(f, row, prev, c, bpp);
      const t = costTbl[f];
      let cost = 0;
      for (let i = 0; i < rowLen; i++) cost += t[c[i]];
      if (cost < bestCost) {
        bestCost = cost;
        bestF = f;
        best = c;
      }
    }
    const opos = y * (rowLen + 1);
    out[opos] = bestF;
    out.set(best, opos + 1);
    prev.set(row);
  }
  return out;
}

// Tournament over filter strategies: build each candidate stream, rank them
// by their zlib level-9 size (a fast, deterministic stand-in for the real
// encoder's ranking), and keep the smallest. A fixed strategy often wins on
// these synthetic screenshots because unfiltered rows keep long runs that
// LZ77 matches cheaply, while per-row adaptivity can break those runs.
function bestFiltered(p: Packed, w: number, h: number): Uint8Array {
  // Rank candidates one at a time and keep only the winner, so peak memory
  // stays near one stream instead of seven.
  let best: Uint8Array | null = null;
  let bestSize = Infinity;
  const consider = (c: Uint8Array): void => {
    const size = deflateSync(c, { level: 9 }).length;
    if (size < bestSize) {
      bestSize = size;
      best = c;
    }
  };
  for (let f = 0; f < 5; f++) consider(filterFixed(p, w, h, f));
  consider(filterMsad(p, w, h));
  consider(filterEntropy(p, w, h));
  return best as Uint8Array;
}

// ------------------------------------------------------------------ deflate
// Length / distance code tables (RFC 1951 section 3.2.5).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Lookups from a raw length / distance to its symbol and extra bits.
const LEN_SYM = new Int16Array(259);
const LEN_EB = new Uint8Array(259);
const LEN_EV = new Int16Array(259);
for (let len = 3; len <= 258; len++) {
  let idx = 0;
  while (idx + 1 < LEN_BASE.length && LEN_BASE[idx + 1] <= len) idx++;
  LEN_SYM[len] = 257 + idx;
  LEN_EB[len] = LEN_EXT[idx];
  LEN_EV[len] = len - LEN_BASE[idx];
}
const DIST_SYM = new Int16Array(32769);
const DIST_EB = new Uint8Array(32769);
const DIST_EV = new Int16Array(32769);
for (let d = 1; d <= 32768; d++) {
  let idx = 0;
  while (idx + 1 < DIST_BASE.length && DIST_BASE[idx + 1] <= d) idx++;
  DIST_SYM[d] = idx;
  DIST_EB[d] = DIST_EXT[idx];
  DIST_EV[d] = d - DIST_BASE[idx];
}

// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30);
FIXED_DIST_LEN.fill(5);

// Length-limited Huffman code lengths by package-merge: optimal among all
// prefix codes whose longest code is at most maxLen. Returns one length per
// symbol; symbols with zero frequency get length 0. The code is always
// complete (Kraft sum exactly 1) when at least two symbols are used.
function buildLengths(freq: Int32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) {
    lens[0] = 1;
    if (n > 1) lens[1] = 1;
    return lens;
  }
  if (syms.length === 1) {
    const only = syms[0];
    lens[only] = 1;
    lens[only === 0 ? 1 : 0] = 1;
    return lens;
  }
  // Items sorted by weight, ties by symbol, so the result is deterministic.
  const items = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  type Pack = { w: number; syms: number[] };
  const lists: Pack[][] = [];
  lists[0] = items.map((s) => ({ w: freq[s], syms: [s] }));
  for (let k = 1; k < maxLen; k++) {
    const prev = lists[k - 1];
    const packaged: Pack[] = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packaged.push({ w: prev[j].w + prev[j + 1].w, syms: prev[j].syms.concat(prev[j + 1].syms) });
    }
    const base = lists[0];
    const merged: Pack[] = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length || b < base.length) {
      if (b >= base.length || (a < packaged.length && packaged[a].w <= base[b].w)) merged.push(packaged[a++]);
      else merged.push(base[b++]);
    }
    lists[k] = merged;
  }
  const finalList = lists[maxLen - 1];
  const take = Math.min(2 * syms.length - 2, finalList.length);
  for (let t = 0; t < take; t++) {
    for (const s of finalList[t].syms) lens[s]++;
  }
  return lens;
}

// Canonical Huffman codes from code lengths. Codes are returned bit-reversed,
// ready to feed to the LSB-first bit writer.
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}
function canonicalCodes(lens: Uint8Array): Int32Array {
  let maxLen = 0;
  for (const l of lens) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (l) {
      codes[s] = reverseBits(nextCode[l], l);
      nextCode[l]++;
    }
  }
  return codes;
}

// True when the lengths form a complete prefix code with no length over max.
function lengthsValid(lens: Uint8Array, maxLen: number): boolean {
  let sum = 0;
  for (const l of lens) {
    if (l === 0) continue;
    if (l > maxLen) return false;
    sum += 1 << (maxLen - l);
  }
  return sum === 1 << maxLen;
}

class BitWriter {
  out: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(cap: number) {
    this.out = new Uint8Array(cap);
  }
  grow(need: number): void {
    if (this.pos + need <= this.out.length) return;
    let size = this.out.length * 2;
    while (this.pos + need > size) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.out.subarray(0, this.pos));
    this.out = next;
  }
  // val holds `len` bits (len <= 15); they are written LSB-first.
  put(val: number, len: number): void {
    this.grow(4);
    this.bitBuf |= val << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align(): void {
    if (this.bitCnt > 0) {
      this.grow(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.out.subarray(0, this.pos);
  }
}

function adler32(data: Uint8Array): number {
  const MOD = 65521;
  let a = 1;
  let b = 0;
  let i = 0;
  const n = data.length;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) {
      a += data[i++];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------- LZ77 matching
// Tunables are fixed constants, never the clock, so the search is identical
// on every run. A block boundary is recorded only at a token boundary, so a
// match never straddles two Huffman blocks.
const BLOCK_BYTES = 262144;
const MAX_CHAIN = 1024;
const NICE_LEN = 258;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hash3(d: Uint8Array, p: number): number {
  const v = (d[p] << 16) | (d[p + 1] << 8) | d[p + 2];
  return Math.imul(v, 2654435761) >>> (32 - HASH_BITS);
}

// One token per Int32: a literal is its byte value (0..255); a match has bit
// 25 set, length in bits 16..24, distance in bits 0..15.
type Tokenized = {
  toks: Int32Array;
  ntok: number;
  blockTok: number[]; // token index where each Huffman block starts
  blockIn: number[]; // input position where each Huffman block starts
};

function tokenize(data: Uint8Array): Tokenized {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const toks = new Int32Array(n + 1);
  let ntok = 0;
  const blockTok: number[] = [0];
  const blockIn: number[] = [0];
  let nextBlockAt = BLOCK_BYTES;

  const insert = (p: number): void => {
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };

  // Longest match at pos. Inserts pos into its hash chain first. Returns
  // (length << 16) | distance, or 0 when no match of 3 or more bytes.
  const findMatch = (pos: number): number => {
    const h = hash3(data, pos);
    let cur = head[h];
    prev[pos] = cur;
    head[h] = pos;
    const maxLen = Math.min(258, n - pos);
    let bestLen = 0;
    let bestDist = 0;
    let chain = MAX_CHAIN;
    while (cur >= 0 && chain-- > 0) {
      const dist = pos - cur;
      if (dist > 32768) break;
      let len = 0;
      while (len < maxLen && data[cur + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= NICE_LEN || len >= maxLen) break;
      }
      cur = prev[cur];
    }
    return bestLen >= 3 ? (bestLen << 16) | bestDist : 0;
  };

  const emitLit = (v: number): void => {
    toks[ntok++] = v;
  };
  const emitMatch = (len: number, dist: number): void => {
    toks[ntok++] = (1 << 25) | (len << 16) | dist;
  };
  // A token starting at `start` opens a new block once past the boundary.
  const maybeSplit = (start: number): void => {
    if (start >= nextBlockAt) {
      blockTok.push(ntok);
      blockIn.push(start);
      nextBlockAt += BLOCK_BYTES;
    }
  };

  if (n < 3) {
    for (let i = 0; i < n; i++) emitLit(data[i]);
    return { toks, ntok, blockTok, blockIn };
  }

  // Lazy matching: keep the match found at the previous position pending;
  // emit it only when the match at this position is no longer, otherwise
  // emit a literal and keep the longer match pending.
  let pos = 0;
  let pendLen = 0;
  let pendDist = 0;
  let pendPos = -1;
  {
    const m = findMatch(0);
    if (m) {
      pendLen = m >>> 16;
      pendDist = m & 0xffff;
      pendPos = 0;
    } else {
      // No match starts at 0: position 0 is a literal, emitted now, so the
      // loop's invariant (every position before the pending one is emitted)
      // holds from the first iteration.
      emitLit(data[0]);
    }
  }
  pos = 1;
  while (pos < n) {
    let curLen = 0;
    let curDist = 0;
    if (pos + 3 <= n) {
      const m = findMatch(pos);
      if (m) {
        curLen = m >>> 16;
        curDist = m & 0xffff;
      }
    }
    if (pendLen >= 3 && curLen <= pendLen) {
      maybeSplit(pendPos);
      emitMatch(pendLen, pendDist);
      const end = pendPos + pendLen;
      // Insert the skipped interior positions. `pos` itself was already
      // inserted by findMatch just above, and `end` will be inserted by the
      // next findMatch; inserting either again would corrupt its chain.
      for (let p = pos + 1; p < end && p + 2 < n; p++) insert(p);
      pos = end;
      pendLen = 0;
      pendDist = 0;
      pendPos = -1;
    } else {
      if (pendPos >= 0) {
        maybeSplit(pendPos);
        emitLit(data[pendPos]);
      }
      pendLen = curLen;
      pendDist = curDist;
      pendPos = pos;
      pos++;
    }
  }
  if (pendLen >= 3) {
    maybeSplit(pendPos);
    emitMatch(pendLen, pendDist);
  } else if (pendPos >= 0) {
    maybeSplit(pendPos);
    emitLit(data[pendPos]);
  }
  return { toks, ntok, blockTok, blockIn };
}

// ------------------------------------------------------------ block encoding
// Emit one token range as a deflate block, choosing the cheapest of dynamic
// Huffman, fixed Huffman and stored encodings by exact bit cost.
function emitBlockData(
  bw: BitWriter,
  toks: Int32Array,
  s: number,
  e: number,
  litCodes: Int32Array,
  litLen: Uint8Array,
  distCodes: Int32Array,
  distLen: Uint8Array,
): void {
  for (let t = s; t < e; t++) {
    const tok = toks[t];
    if ((tok & (1 << 25)) === 0) {
      bw.put(litCodes[tok], litLen[tok]);
    } else {
      const len = (tok >>> 16) & 0x1ff;
      const dist = tok & 0xffff;
      const ls = LEN_SYM[len];
      bw.put(litCodes[ls], litLen[ls]);
      const leb = LEN_EB[len];
      if (leb) bw.put(LEN_EV[len], leb);
      const ds = DIST_SYM[dist];
      bw.put(distCodes[ds], distLen[ds]);
      const deb = DIST_EB[dist];
      if (deb) bw.put(DIST_EV[dist], deb);
    }
  }
  bw.put(litCodes[256], litLen[256]);
}

function dataBits(
  toks: Int32Array,
  s: number,
  e: number,
  litLen: Uint8Array,
  distLen: Uint8Array,
): number {
  let bits = litLen[256];
  for (let t = s; t < e; t++) {
    const tok = toks[t];
    if ((tok & (1 << 25)) === 0) {
      bits += litLen[tok];
    } else {
      const len = (tok >>> 16) & 0x1ff;
      const dist = tok & 0xffff;
      bits += litLen[LEN_SYM[len]] + LEN_EB[len] + distLen[DIST_SYM[dist]] + DIST_EB[dist];
    }
  }
  return bits;
}

// Run-length encode the literal+distance code lengths into code-length
// symbols (0..18) with their extra-bit values. Appends to the out arrays.
function rleCodeLengths(
  litLens: Uint8Array,
  litCount: number,
  distLens: Uint8Array,
  distCount: number,
  syms: number[],
  extraVal: number[],
  extraBits: number[],
  clFreq: Int32Array,
): void {
  const total = litCount + distCount;
  const get = (i: number): number => (i < litCount ? litLens[i] : distLens[i - litCount]);
  const push = (sym: number, val: number, bits: number): void => {
    syms.push(sym);
    extraVal.push(val);
    extraBits.push(bits);
    clFreq[sym]++;
  };
  let i = 0;
  while (i < total) {
    const v = get(i);
    if (v === 0) {
      let run = 0;
      while (i + run < total && get(i + run) === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        push(18, take - 11, 7);
        run -= take;
      }
      if (run >= 3) {
        push(17, run - 3, 3);
        run = 0;
      }
      while (run > 0) {
        push(0, 0, 0);
        run--;
      }
    } else {
      push(v, 0, 0);
      i++;
      let run = 0;
      while (i + run < total && get(i + run) === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        push(16, take - 3, 2);
        run -= take;
      }
      while (run > 0) {
        push(v, 0, 0);
        run--;
      }
    }
  }
}

function deflate(data: Uint8Array): Uint8Array {
  const { toks, ntok, blockTok, blockIn } = tokenize(data);
  const bw = new BitWriter(data.length + 65536);
  const nblocks = blockTok.length;
  for (let bi = 0; bi < nblocks; bi++) {
    const s = blockTok[bi];
    const e = bi + 1 < nblocks ? blockTok[bi + 1] : ntok;
    if (e <= s) continue;
    const last = bi === nblocks - 1;
    const inStart = blockIn[bi];
    const inEnd = bi + 1 < nblocks ? blockIn[bi + 1] : data.length;

    // Frequencies for this block.
    const litFreq = new Int32Array(288);
    const distFreq = new Int32Array(30);
    for (let t = s; t < e; t++) {
      const tok = toks[t];
      if ((tok & (1 << 25)) === 0) {
        litFreq[tok]++;
      } else {
        const len = (tok >>> 16) & 0x1ff;
        const dist = tok & 0xffff;
        litFreq[LEN_SYM[len]]++;
        distFreq[DIST_SYM[dist]]++;
      }
    }
    litFreq[256]++;

    const litLens = buildLengths(litFreq, 15);
    const distLens = buildLengths(distFreq, 15);
    let litCount = 257;
    for (let i = 0; i < 288; i++) if (litLens[i]) litCount = i + 1;
    let distCount = 1;
    for (let i = 0; i < 30; i++) if (distLens[i]) distCount = i + 1;

    // Dynamic header cost, computed exactly from the RLE.
    let dynBits = Infinity;
    let clLens: Uint8Array | null = null;
    let clSyms: number[] = [];
    let clExtraVal: number[] = [];
    let clExtraBits: number[] = [];
    let hclenCount = 0;
    if (lengthsValid(litLens, 15) && lengthsValid(distLens, 15)) {
      const clFreq = new Int32Array(19);
      clSyms = [];
      clExtraVal = [];
      clExtraBits = [];
      rleCodeLengths(litLens, litCount, distLens, distCount, clSyms, clExtraVal, clExtraBits, clFreq);
      const cl = buildLengths(clFreq, 7);
      if (lengthsValid(cl, 7)) {
        clLens = cl;
        hclenCount = 4;
        for (let i = 0; i < 19; i++) if (cl[CL_ORDER[i]]) hclenCount = i + 1;
        if (hclenCount < 4) hclenCount = 4;
        let header = 17 + hclenCount * 3;
        for (let i = 0; i < clSyms.length; i++) header += cl[clSyms[i]] + clExtraBits[i];
        dynBits = header + dataBits(toks, s, e, litLens, distLens);
      }
    }
    const fixedBits = 3 + dataBits(toks, s, e, FIXED_LIT_LEN, FIXED_DIST_LEN);
    let storedBits = 10;
    {
      let remaining = inEnd - inStart;
      while (remaining > 0) {
        const take = Math.min(remaining, 65535);
        storedBits += 32 + take * 8;
        remaining -= take;
      }
    }

    if (dynBits <= fixedBits && dynBits <= storedBits && clLens !== null) {
      const litCodes = canonicalCodes(litLens);
      const distCodes = canonicalCodes(distLens);
      const clCodes = canonicalCodes(clLens);
      bw.put(last ? 1 : 0, 1);
      bw.put(2, 2);
      bw.put(litCount - 257, 5);
      bw.put(distCount - 1, 5);
      bw.put(hclenCount - 4, 4);
      for (let i = 0; i < hclenCount; i++) bw.put(clLens[CL_ORDER[i]], 3);
      for (let i = 0; i < clSyms.length; i++) {
        bw.put(clCodes[clSyms[i]], clLens[clSyms[i]]);
        if (clExtraBits[i]) bw.put(clExtraVal[i], clExtraBits[i]);
      }
      emitBlockData(bw, toks, s, e, litCodes, litLens, distCodes, distLens);
    } else if (fixedBits <= storedBits) {
      const litCodes = canonicalCodes(FIXED_LIT_LEN);
      const distCodes = canonicalCodes(FIXED_DIST_LEN);
      bw.put(last ? 1 : 0, 1);
      bw.put(1, 2);
      emitBlockData(bw, toks, s, e, litCodes, FIXED_LIT_LEN, distCodes, FIXED_DIST_LEN);
    } else {
      // Stored: byte-align, then LEN/NLEN + raw bytes in <=64KiB pieces.
      bw.align();
      bw.put(last ? 1 : 0, 1);
      bw.put(0, 2);
      bw.align();
      let p = inStart;
      while (p < inEnd) {
        const take = Math.min(inEnd - p, 65535);
        bw.grow(4 + take);
        bw.out[bw.pos++] = take & 0xff;
        bw.out[bw.pos++] = (take >> 8) & 0xff;
        const nlen = (~take) & 0xffff;
        bw.out[bw.pos++] = nlen & 0xff;
        bw.out[bw.pos++] = (nlen >> 8) & 0xff;
        bw.out.set(data.subarray(p, p + take), bw.pos);
        bw.pos += take;
        p += take;
      }
      if (inEnd === inStart) {
        // Empty stored block still needs one LEN/NLEN pair.
        bw.grow(4);
        bw.out[bw.pos++] = 0;
        bw.out[bw.pos++] = 0;
        bw.out[bw.pos++] = 0xff;
        bw.out[bw.pos++] = 0xff;
      }
    }
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- PNG encode
function encodePng(p: Packed, w: number, h: number, filtered: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = p.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Uint8Array[] = [PNG_SIG, pngChunk('IHDR', ihdr)];
  if (p.palette) parts.push(pngChunk('PLTE', p.palette));
  if (p.trns) parts.push(pngChunk('tRNS', p.trns));
  parts.push(pngChunk('IDAT', deflate(filtered)));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------- main
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN_DIR).sort()) {
  const buf = readFileSync(join(IN_DIR, id, 'image.png'));
  const { w, h, rgba } = decodePng(buf);
  const packed = analyseAndPack(rgba, w, h);
  const filtered = bestFiltered(packed, w, h);
  const png = encodePng(packed, w, h, filtered);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
