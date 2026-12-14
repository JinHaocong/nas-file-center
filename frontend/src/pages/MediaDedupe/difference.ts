interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Difference {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  region: Region | null;
  identical: boolean;
}

/**
 * Compare equally scaled previews. Count clustered outliers in small tiles so JPEG
 * noise doesn't turn a small edit into a full-frame bounding box. Keep a per-pixel
 * mask for large, scattered differences where a single box would hide the detail.
 */
export function difference(left: Uint8ClampedArray, right: Uint8ClampedArray, width: number, height: number): Difference {
  const step = 8;
  const columns = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const tiles = new Uint8Array(columns * rows);
  const pixels = new Uint8ClampedArray(width * height * 4);
  let identical = true;
  for (let i = 0; i < width * height; i++) {
    const pos = i * 4;
    const delta = Math.max(
      Math.abs(left[pos] - right[pos]), Math.abs(left[pos + 1] - right[pos + 1]),
      Math.abs(left[pos + 2] - right[pos + 2]), Math.abs(left[pos + 3] - right[pos + 3]),
    );
    if (delta === 0) continue;
    identical = false;
    if (delta < 12) continue;
    pixels[pos] = 255;
    pixels[pos + 1] = 192;
    pixels[pos + 2] = 36;
    pixels[pos + 3] = Math.min(176, (delta - 10) * 2);
    if (delta >= 46) tiles[Math.floor(i / width / step) * columns + Math.floor(i % width / step)]++;
  }
  let minX = width, minY = height, maxX = 0, maxY = 0;
  for (let i = 0; i < tiles.length; i++) {
    if (tiles[i] < 4) continue;
    const x = (i % columns) * step;
    const y = Math.floor(i / columns) * step;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + step);
    maxY = Math.max(maxY, y + step);
  }
  let region: Region | null = null;
  if (minX < maxX && minY < maxY && (maxX - minX) * (maxY - minY) < width * height * .45) {
    const x = Math.max(0, minX - step);
    const y = Math.max(0, minY - step);
    region = { x, y, width: Math.min(width, maxX + step) - x, height: Math.min(height, maxY + step) - y };
  }
  return { width, height, pixels, region, identical };
}

export async function compareImages(a: string, b: string) {
  const images = await Promise.all([a, b].map(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  }));
  const canvas = document.createElement('canvas');
  const ratio = Math.min(1, 768 / Math.max(images[1].naturalWidth, images[1].naturalHeight));
  const width = canvas.width = Math.max(1, Math.round(images[1].naturalWidth * ratio));
  const height = canvas.height = Math.max(1, Math.round(images[1].naturalHeight * ratio));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法读取预览像素');
  const [left, right] = images.map(image => {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height).data;
  });
  return difference(left, right, width, height);
}

/** Pan the crop just far enough to keep a marked edge visible in a wide preview. */
export function projection(diff: Difference, frameWidth: number, frameHeight: number, contain: boolean) {
  const scale = (contain ? Math.min : Math.max)(frameWidth / diff.width, frameHeight / diff.height);
  const width = diff.width * scale;
  const height = diff.height * scale;
  const x = (frameWidth - width) / 2;
  const y = (frameHeight - height) * .55;
  const r = diff.region;
  if (!r || contain) return { width, height, left: x, top: y };
  const fit = (origin: number, edge: number, length: number, frame: number, full: number) => {
    const start = edge * scale;
    const end = (edge + length) * scale;
    const move = Math.min(frame - end - 15, Math.max(15 - start, origin));
    return Math.min(0, Math.max(frame - full, move));
  };
  return { width, height, left: fit(x, r.x, r.width, frameWidth, width),
    top: fit(y, r.y, r.height, frameHeight, height) };
}
