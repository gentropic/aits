// Images in the terminal, no dependencies: a small PNG decoder, then Sixel (Windows Terminal 1.22+, xterm -ti vt340,
// WezTerm, foot, mlterm) or a truecolor half-block fallback that works in any modern terminal.
import { inflateSync } from "node:zlib";

/** Decode a PNG (non-interlaced; any colour type; bit depth 1-16) to {w, h, rgb: Uint8Array w*h*3} on white. */
export function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8, w, h, depth, ctype, interlace, palette = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("latin1", pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (interlace) throw new Error("interlaced PNG");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  const bpp = Math.max(1, (channels * depth) >> 3);           // bytes per pixel, for the filters
  const stride = Math.ceil((w * channels * depth) / 8);
  const raw = inflateSync(Buffer.concat(idat));
  const img = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = img.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let p = line[x];
      if (f === 1) p += a; else if (f === 2) p += b; else if (f === 3) p += (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[x] = p & 255;
    }
    prev = out;
  }
  const sample = (y, i) => {   // sample i of row y, scaled to 0-255
    if (depth === 8) return img[y * stride + i];
    if (depth === 16) return img[y * stride + i * 2];
    const bit = i * depth, v = (img[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    return ctype === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r, g, b, al = 255;
    const i = x * channels;
    if (ctype === 3) { const k = sample(y, x); r = palette[k * 3]; g = palette[k * 3 + 1]; b = palette[k * 3 + 2]; if (trns && k < trns.length) al = trns[k]; }
    else if (ctype === 0 || ctype === 4) { r = g = b = sample(y, i); if (ctype === 4) al = sample(y, i + 1); }
    else { r = sample(y, i); g = sample(y, i + 1); b = sample(y, i + 2); if (ctype === 6) al = sample(y, i + 3); }
    const o = (y * w + x) * 3;   // composite on white: plots expect a white page
    rgb[o] = (r * al + 255 * (255 - al)) / 255; rgb[o + 1] = (g * al + 255 * (255 - al)) / 255; rgb[o + 2] = (b * al + 255 * (255 - al)) / 255;
  }
  return { w, h, rgb };
}

/** Box-filter downscale to fit within maxW x maxH (never upscales). */
export function fit(img, maxW, maxH) {
  const s = Math.min(1, maxW / img.w, maxH / img.h);
  if (s >= 1) return img;
  const w = Math.max(1, Math.round(img.w * s)), h = Math.max(1, Math.round(img.h * s)), rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y / s), y1 = Math.max(y0 + 1, Math.floor((y + 1) / s));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x / s), x1 = Math.max(x0 + 1, Math.floor((x + 1) / s));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < img.h; yy++) for (let xx = x0; xx < x1 && xx < img.w; xx++) {
        const o = (yy * img.w + xx) * 3; r += img.rgb[o]; g += img.rgb[o + 1]; b += img.rgb[o + 2]; n++;
      }
      const o = (y * w + x) * 3; rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n;
    }
  }
  return { w, h, rgb };
}

/** Sixel with a fixed 6x7x6 colour cube (252 colours): fast, and fine for plots and maps. */
/** Kitty graphics protocol (kitty, WezTerm, Ghostty, Konsole): the PNG itself, base64 in 4096-byte chunks, shown `cols`
 *  terminal columns wide (the terminal scales it, keeping the aspect). q=2: no replies, or they'd land in the input. */
export function toKitty(png, cols) {
  const b64 = Buffer.from(png).toString("base64");
  let out = "";
  for (let i = 0; i < b64.length; i += 4096) {
    const chunk = b64.slice(i, i + 4096), more = i + 4096 < b64.length ? 1 : 0;
    out += i === 0 ? `\x1b_Ga=T,f=100,q=2,c=${cols},m=${more};${chunk}\x1b\\` : `\x1b_Gm=${more};${chunk}\x1b\\`;
  }
  return out;
}

export function toSixel({ w, h, rgb }) {
  const LV = [6, 7, 6], idx = new Uint8Array(w * h);
  const q = (v, n) => Math.min(n - 1, Math.round((v * (n - 1)) / 255));
  for (let i = 0; i < w * h; i++) idx[i] = q(rgb[i * 3], 6) * 42 + q(rgb[i * 3 + 1], 7) * 6 + q(rgb[i * 3 + 2], 6);
  const used = new Set(idx);
  let out = `\x1bP0;1;0q"1;1;${w};${h}`;
  for (const c of used) {
    const r = Math.floor(c / 42), g = Math.floor((c % 42) / 6), b = c % 6;
    out += `#${c};2;${Math.round((r * 100) / (LV[0] - 1))};${Math.round((g * 100) / (LV[1] - 1))};${Math.round((b * 100) / (LV[2] - 1))}`;
  }
  for (let band = 0; band < h; band += 6) {
    const colours = new Set();
    for (let y = band; y < Math.min(h, band + 6); y++) for (let x = 0; x < w; x++) colours.add(idx[y * w + x]);
    let first = true;
    for (const c of colours) {
      let line = `${first ? "" : "$"}#${c}`, run = 0, last = -1;
      const flush = () => { if (run) line += run > 3 ? `!${run}${String.fromCharCode(63 + last)}` : String.fromCharCode(63 + last).repeat(run); };
      for (let x = 0; x < w; x++) {
        let bits = 0;
        for (let k = 0; k < 6 && band + k < h; k++) if (idx[(band + k) * w + x] === c) bits |= 1 << k;
        if (bits === last) run++; else { flush(); last = bits; run = 1; }
      }
      flush();
      out += line; first = false;
    }
    out += "-";
  }
  return out + "\x1b\\";
}

/** Truecolor half blocks: each character cell shows two pixels stacked (upper = foreground, lower = background). */
export function toHalfBlocks({ w, h, rgb }) {
  const px = (x, y) => { const o = (y * w + x) * 3; return `${rgb[o]};${rgb[o + 1]};${rgb[o + 2]}`; };
  const lines = [];
  for (let y = 0; y < h; y += 2) {
    let s = "";
    for (let x = 0; x < w; x++) s += `\x1b[38;2;${px(x, y)}m${y + 1 < h ? `\x1b[48;2;${px(x, y + 1)}m` : "\x1b[49m"}▀`;
    lines.push(s + "\x1b[0m");
  }
  return lines.join("\n");
}
