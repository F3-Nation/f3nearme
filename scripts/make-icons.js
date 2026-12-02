#!/usr/bin/env node
/**
 * Render the app icons (src/assets/icon/*) from the flag mark.
 *
 *   npm run icons
 *
 * Headless Chrome draws each size onto a canvas and hands the PNGs back
 * through the page's DOM; the small ones are also packed into favicon.ico.
 * No dependencies beyond a local Chrome (set CHROME to point elsewhere).
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.join(__dirname, '..', 'src', 'assets', 'icon');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const ORANGE = '#FF7A3D';
const INK = '#1B0D04';
// The header's mark, on a 30-unit grid: a flagpole with a pennant.
const FLAG = 'M10 23V7l11 4-11 4';

/**
 * radius: how far the tile's corners are rounded (0 = full bleed).
 * scale:  size of the flag about the centre; below 1 keeps it inside the
 *         safe zone of whatever mask a home screen applies.
 * stroke: heavier at small sizes so the flag survives.
 */
const ICONS = [
  // browser tabs: rounded tile on a clear background
  { file: 'favicon-16x16.png', size: 16, radius: 7, scale: 1.12, stroke: 3 },
  { file: 'favicon-32x32.png', size: 32, radius: 7.5, scale: 1.06, stroke: 2.7 },
  { file: null, size: 48, radius: 7.5, scale: 1.04, stroke: 2.6 }, // favicon.ico only
  // iOS cuts its own corners and paints clear pixels black, so: full bleed
  { file: 'apple-touch-icon.png', size: 180, radius: 0, scale: 1, stroke: 2.4 },
  { file: 'android-chrome-192x192.png', size: 192, radius: 7, scale: 1, stroke: 2.4 },
  { file: 'android-chrome-512x512.png', size: 512, radius: 7, scale: 1, stroke: 2.4 },
  { file: 'maskable-192x192.png', size: 192, radius: 0, scale: 0.9, stroke: 2.4 },
  { file: 'maskable-512x512.png', size: 512, radius: 0, scale: 0.9, stroke: 2.4 },
];

const svg = ({ size = 32, radius, scale, stroke }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 30 30">` +
  `<rect width="30" height="30" rx="${radius}" fill="${ORANGE}"/>` +
  `<g transform="translate(15 15) scale(${scale}) translate(-15.5 -15)">` +
  `<path d="${FLAG}" fill="none" stroke="${INK}" stroke-width="${stroke}" stroke-linejoin="round"/>` +
  `</g></svg>`;

function render() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-'));
  const page = path.join(tmp, 'icons.html');
  fs.writeFileSync(page, `<!DOCTYPE html><body><script>
    const icons = ${JSON.stringify(ICONS.map(i => ({ size: i.size, svg: svg(i) })))};
    Promise.all(icons.map(({ size, svg }) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = c.height = size;
        c.getContext('2d').drawImage(img, 0, 0, size, size);
        resolve(c.toDataURL('image/png'));
      };
      img.onerror = reject;
      img.src = 'data:image/svg+xml;base64,' + btoa(svg);
    }))).then(urls => { document.body.innerHTML = '<pre id="out">' + urls.join('\\n') + '</pre>'; });
  </script></body>`);
  const dom = execFileSync(CHROME, ['--headless=new', '--virtual-time-budget=5000', '--dump-dom', 'file://' + page],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  fs.rmSync(tmp, { recursive: true });
  const out = /<pre id="out">([^<]*)<\/pre>/.exec(dom);
  if (!out) throw new Error('Chrome did not return the icons');
  return out[1].trim().split('\n').map(url => Buffer.from(url.split(',')[1], 'base64'));
}

/** An .ico is a small directory followed by the images; PNGs go in as they are. */
function ico(entries) {
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size, at); // width
    header.writeUInt8(size, at + 1); // height
    header.writeUInt16LE(1, at + 4); // colour planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...entries.map(e => e.png)]);
}

const pngs = render();
ICONS.forEach((icon, i) => {
  if (pngs[i].readUInt32BE(16) !== icon.size) throw new Error(`wrong size for ${icon.file || 'ico'}`);
  if (icon.file) fs.writeFileSync(path.join(OUT, icon.file), pngs[i]);
});
fs.writeFileSync(path.join(OUT, 'favicon.ico'),
  ico(ICONS.map((icon, i) => ({ size: icon.size, png: pngs[i] })).filter(e => e.size <= 48)));
// tabs that take a vector get one, sharp at any size
fs.writeFileSync(path.join(OUT, 'favicon.svg'), svg({ radius: 7.5, scale: 1.06, stroke: 2.7 }) + '\n');
console.log(`wrote ${ICONS.filter(i => i.file).length} PNGs, favicon.svg and favicon.ico to src/assets/icon`);
