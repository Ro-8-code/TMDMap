import type { Map as MLMap } from "maplibre-gl";
import { gridRef } from "./osgb";

/**
 * Metres of ground per CSS pixel at a given latitude and zoom.
 *
 * The constant is 78271.5, not the 156543.03392 that most snippets quote.
 * That figure assumes 256px tiles; MapLibre's zoom is defined against 512px
 * tiles and renders at half that scale. With the wrong constant every scale
 * came out exactly twice what it claimed — a view labelled 1:500 was really
 * 1:250, and the metres-per-pixel burned into PNG exports was doubled too.
 * Measured against the map to confirm.
 */
export function metresPerPixel(lat: number, zoom: number) {
  return (78271.516964 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}

/**
 * The zoom at which the map draws at a given paper scale, assuming a 96 DPI
 * display — the same assumption AutoCAD and every UK drawing office makes.
 */
export function zoomForScale(scale: number, lat: number) {
  const metresPerCssPixel = (0.0254 / 96) * scale;
  return Math.log2((78271.516964 * Math.cos((lat * Math.PI) / 180)) / metresPerCssPixel);
}

/** A round scale-bar length that fits comfortably inside `maxPx` pixels. */
function niceBarLength(maxMetres: number) {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  let best = steps[0];
  for (const s of steps) if (s <= maxMetres) best = s;
  return best;
}

/**
 * Renders the current map view to a PNG with a caption strip burned in.
 *
 * The strip is the point of this: once the image is in AutoCAD there's no
 * metadata left, so the scale bar, grid reference and metres-per-pixel figure
 * have to be pixels in the image itself. Scaling the raster against a known
 * ground length is the reliable way in, whatever DPI the export happened at.
 */
/**
 * Pixels across we aim for in an export.
 *
 * A drawing office places these on A3. The sheet is 420mm wide and the map
 * window on a road closure drawing takes roughly 360mm of it, so 3000px lands
 * a little over 200dpi on the plot -- sharp enough that a client reading the
 * printed sheet cannot tell it came off a screen.
 */
const TARGET_EXPORT_PX = 3000;

/**
 * Most GPUs cap a renderbuffer at 16384px, but drivers in the field are less
 * generous and a failed allocation loses the whole export. 8192 is the figure
 * WebGL implementations are safe at, and it is well past what A3 needs.
 */
const MAX_EXPORT_PX = 8192;

/** Waits for the map to finish drawing, or gives up so the button never sticks. */
function settled(map: MLMap, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      map.off("idle", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    map.once("idle", finish);
    map.triggerRepaint();
  });
}

export async function captureMap(
  map: MLMap,
  label: string,
  attribution: string,
  account = ""
): Promise<Blob> {
  const src = map.getCanvas();
  const centre = map.getCenter();
  const zoom = map.getZoom();

  /**
   * Re-render at print resolution before reading the canvas.
   *
   * The export used to be a straight copy of the on-screen drawing buffer, so
   * on a standard office monitor it came out around 1400px wide. Placed on an
   * A3 sheet that is about 95dpi, and CAD can only interpolate it from there
   * -- which is why a drawer reported the base map looked blurry next to the
   * bureau mapping he had been buying.
   *
   * Raising the pixel ratio makes MapLibre rasterise the vector tiles again at
   * the larger size, so lines and lettering are genuinely drawn sharper rather
   * than an upscale of screen pixels. Everything in the caption strip below is
   * already measured in `dpr`, so it scales with it and the composition is
   * unchanged -- just more pixels in it.
   */
  const cssWidth = src.clientWidth || src.width;
  const cssHeight = src.clientHeight || src.height;
  const screenRatio = src.width / cssWidth;
  const wanted = Math.max(screenRatio, TARGET_EXPORT_PX / cssWidth);
  const ceiling = Math.min(
    MAX_EXPORT_PX / cssWidth,
    MAX_EXPORT_PX / Math.max(1, cssHeight)
  );
  const exportRatio = Math.max(1, Math.min(wanted, ceiling));

  const raised = exportRatio > screenRatio + 0.01;
  if (raised) {
    map.setPixelRatio(exportRatio);
    // Symbols and sprites are re-rasterised at the new ratio, so wait for the
    // map to go quiet rather than for a single frame.
    await settled(map, 8000);
  }

  try {
    return await drawExport(map, src, label, attribution, account, centre, zoom);
  } finally {
    if (raised) {
      map.setPixelRatio(screenRatio);
      map.triggerRepaint();
    }
  }
}

async function drawExport(
  map: MLMap,
  src: HTMLCanvasElement,
  label: string,
  attribution: string,
  account: string,
  centre: { lat: number; lng: number },
  zoom: number
): Promise<Blob> {
  // The map canvas is sized in device pixels; keep them, so the export is as
  // sharp as the display allowed rather than being downsampled to CSS pixels.
  const dpr = src.width / src.clientWidth;
  const mpp = metresPerPixel(centre.lat, zoom) / dpr;

  const STRIP = Math.round(64 * dpr);
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height + STRIP;

  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("Could not create the export canvas.");

  // MapLibre renders on demand, so make sure it has drawn before reading the
  // drawing buffer — otherwise it can come back empty. The wait is raced
  // against a timeout because a map with nothing left to draw may never fire
  // another event, and a stuck export button is worse than a stale frame.
  await settled(map, 2000);

  ctx.drawImage(src, 0, 0);

  // ---- caption strip ----
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, src.height, out.width, STRIP);
  ctx.fillStyle = "#111815";
  ctx.fillRect(0, src.height, out.width, Math.max(1, Math.round(2 * dpr)));

  const pad = Math.round(16 * dpr);
  const baseY = src.height + Math.round(26 * dpr);

  // Scale bar, sized to a round ground distance.
  const maxBarPx = Math.min(out.width * 0.25, 260 * dpr);
  const barMetres = niceBarLength(maxBarPx * mpp);
  const barPx = barMetres / mpp;
  const barY = src.height + Math.round(40 * dpr);

  ctx.strokeStyle = "#111815";
  ctx.fillStyle = "#111815";
  ctx.lineWidth = Math.max(1, Math.round(1.5 * dpr));
  ctx.beginPath();
  ctx.moveTo(pad, barY - Math.round(5 * dpr));
  ctx.lineTo(pad, barY);
  ctx.lineTo(pad + barPx, barY);
  ctx.lineTo(pad + barPx, barY - Math.round(5 * dpr));
  ctx.stroke();

  ctx.font = `${Math.round(11 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textBaseline = "alphabetic";
  ctx.fillText(
    barMetres >= 1000 ? `${barMetres / 1000} km` : `${barMetres} m`,
    pad + barPx + Math.round(8 * dpr),
    barY
  );

  // Location line.
  const ref = gridRef(centre.lat, centre.lng, 5);
  ctx.font = `600 ${Math.round(13 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.fillText(label || "Site location", pad, baseY);

  ctx.font = `${Math.round(11 * dpr)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.fillStyle = "#4a535d";
  const detail = [
    ref ? `NGR ${ref}` : null,
    `${centre.lat.toFixed(5)}, ${centre.lng.toFixed(5)}`,
    `${mpp.toFixed(3)} m/px`,
  ]
    .filter(Boolean)
    .join("   ·   ");
  ctx.fillText(detail, pad + Math.round(220 * dpr), baseY);

  // Attribution, right-aligned — it has to travel with the image.
  ctx.textAlign = "right";
  ctx.font = `${Math.round(10 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.fillText(attribution, out.width - pad, src.height + Math.round(36 * dpr));

  // The account this came from. Deliberately legible rather than hidden: a
  // drawing produced on someone else's login carries their address, which
  // makes sharing a login cost the person who shared it.
  if (account) {
    ctx.fillStyle = "#8a8a8a";
    ctx.font = `${Math.round(9 * dpr)}px ui-monospace, Menlo, monospace`;
    ctx.fillText(`Issued via TMDMap — TM Design Services Ltd · ${account}`, out.width - pad, src.height + Math.round(50 * dpr));
  }
  ctx.textAlign = "left";

  return new Promise((resolve, reject) => {
    out.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed."))),
      "image/png"
    );
  });
}

/** A filename a drawing office can read at a glance. */
export function captureFilename(label: string, lat: number, lon: number) {
  const ref = gridRef(lat, lon, 5)?.replace(/\s+/g, "") ?? "nogrid";
  const slug =
    label
      .trim()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "site";
  const stamp = new Date().toISOString().slice(0, 10);
  return `TMDMap_${slug}_${ref}_${stamp}.png`;
}
