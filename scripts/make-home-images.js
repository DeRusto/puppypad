// Regenerates the small home-page puppy variants from the full-size artwork in src/assets.
// Run after replacing a source illustration: node scripts/make-home-images.js
const path = require('path');
const sharp = require('sharp');

const ASSETS = path.join(__dirname, '..', 'src', 'assets');
const NAMES = ['pup-hero', 'pup-accident', 'pup-guestbook', 'pup-coder'];
const WIDTHS = [180, 360]; // the home page shows them 180 CSS px wide: 1x and 2x

(async () => {
  for (const name of NAMES) {
    const source = path.join(ASSETS, `${name}.webp`);
    const { width: sourceWidth, height: sourceHeight } = await sharp(source).metadata();
    const baseHeight = Math.round(sourceHeight * WIDTHS[0] / sourceWidth); // the 1x height; 2x is exactly double so both ratios match the HTML
    for (const width of WIDTHS) {
      const out = path.join(ASSETS, `${name}-${width}.webp`);
      const info = await sharp(source).resize({ width, height: baseHeight * width / WIDTHS[0], fit: 'fill' }).webp({ quality: 72, effort: 6 }).toFile(out);
      console.log(`${path.basename(out)} ${info.width}x${info.height} ${info.size} bytes`);
    }
  }
})();
