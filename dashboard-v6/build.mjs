// zero-dependency static build: content-hashes css/js/font into public/assets
// and writes a no-cache index.html + build.json carrying the build identity.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const src = join(root, 'src');
const out = join(root, 'public');
const assets = join(out, 'assets');
const h = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 10);

// clear contents (not the dir itself, so a local static server rooted here keeps working)
if (existsSync(out)) for (const f of readdirSync(out)) rmSync(join(out, f), { recursive: true, force: true });
mkdirSync(assets, { recursive: true });

const font = readFileSync(join(src, 'fonts', 'AlloVariableFriendly.woff2'));
const fontName = `allo-${h(font)}.woff2`;
writeFileSync(join(assets, fontName), font);
copyFileSync(join(src, 'fonts', 'OFL-Allo.txt'), join(assets, 'OFL-Allo.txt'));

const css = readFileSync(join(src, 'styles.css'), 'utf8').replaceAll('{{FONT}}', `/assets/${fontName}`);
const cssName = `styles-${h(css)}.css`;
writeFileSync(join(assets, cssName), css);

const js = readFileSync(join(src, 'app.js'), 'utf8');
const jsName = `app-${h(js)}.js`;
writeFileSync(join(assets, jsName), js);

// four series glyphs in their 2x2 positions: S25 diamond, S50 triangle, M25 circle, M50 square
const mark = [
  `<rect width="32" height="32" rx="7" fill="#151a24"/>`,
  `<path d="M9.5 4.5L14.5 9.5L9.5 14.5L4.5 9.5Z" fill="#7DD3FC"/>`,
  `<path d="M22.5 4.8L27.5 14L17.5 14Z" fill="#C4B5FD"/>`,
  `<circle cx="9.5" cy="22.5" r="4.6" fill="#4F8BE8"/>`,
  `<rect x="18.3" y="18.3" width="8.4" height="8.4" fill="#F5D04C"/>`,
].join('');
const favicon = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${mark}</svg>`);

const htmlTpl = readFileSync(join(src, 'index.html'), 'utf8');
const buildHash = h(css + js + fontName + htmlTpl);
const builtUtc = new Date().toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const html = htmlTpl
  .replaceAll('{{CSS}}', `/assets/${cssName}`)
  .replaceAll('{{JS}}', `/assets/${jsName}`)
  .replaceAll('{{FONT}}', `/assets/${fontName}`)
  .replaceAll('{{FAVICON}}', favicon)
  .replaceAll('{{MARK}}', mark)
  .replaceAll('{{BUILD_HASH}}', buildHash)
  .replaceAll('{{BUILD_UTC}}', builtUtc);
writeFileSync(join(out, 'index.html'), html);
writeFileSync(join(out, 'build.json'), JSON.stringify({ hash: buildHash, built_utc: builtUtc, css: cssName, js: jsName }) + '\n');

console.log(`built ${buildHash} · ${cssName} · ${jsName} · ${fontName}`);
