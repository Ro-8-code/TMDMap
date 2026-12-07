import maplibregl, {
  type Map as MLMap,
  type StyleSpecification as StyleSpec,
} from "maplibre-gl";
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

/**
 * The zoom at which OS start serving detailed topography.
 *
 * OS ship two different datasets through this one tileset and swap between
 * them here. From zoom 16 in, a tile over Halifax carries 235KB: building
 * footprints, both kerb lines of every carriageway, pavement edges. At zoom 15
 * the same tile is 8KB -- generalised Zoomstack lines and little else. The
 * British National Grid tileset has the identical cliff, between its 1:3125
 * and 1:6250 levels, so it is a property of the data rather than of a
 * projection or of our styling.
 *
 * That cliff is what a drawer hit on a full road closure. Signs have to be
 * shown well in advance of the works, so he zoomed out past 1:3125 to fit the
 * approach in -- and the detail he needed fell off the map.
 *
 * It cannot be styled back in, because at that zoom it is not in the tiles.
 * But it is in the zoom 16 tiles, so the export renders the drawer's chosen
 * extent *from* zoom 16 onto a proportionally larger canvas instead of from
 * the zoom he happens to be looking at. Same ground, same framing, full
 * topographic detail.
 */
const DETAIL_ZOOM = 16;

/**
 * Renders a view offscreen at a chosen zoom and canvas size.
 *
 * A detached map is used rather than moving the live one, so the drawer's view
 * never jumps while an export runs and a failure cannot stranded him somewhere
 * else on the map. It inherits the live style, so line weight, colour theme
 * and any hidden layer groups all carry over.
 */

/**
 * Scales a MapLibre size property by a constant.
 *
 * A plain number is multiplied. An expression is wrapped in a multiply rather
 * than having its numbers rewritten, because an expression's numbers include
 * its zoom stops and multiplying those would move the ramp instead of scaling
 * its output. A legacy stop function has only its output values touched, for
 * the same reason.
 */
function scaleSize(value: unknown, k: number): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "number") return value * k;
  if (Array.isArray(value)) return ["*", value, k];
  if (typeof value === "object") {
    const f = value as { stops?: Array<[number, number]> };
    if (Array.isArray(f.stops)) {
      return { ...f, stops: f.stops.map(([z, v]) => [z, v * k] as [number, number]) };
    }
  }
  return value;
}

/**
 * Scales every line weight and label size in a style by a constant.
 *
 * The detailed view is drawn on a canvas `gain` times wider than the space it
 * is shown in, so that the extent can be covered from OS's detailed zoom. The
 * picture is then scaled back down to fit, which divides every line weight and
 * every label by that same `gain` -- which is why the detailed view came back
 * paler and with smaller names than the live map it replaced, when it was
 * supposed to be the better of the two.
 *
 * Multiplying the weights and sizes up by `gain` before the render cancels the
 * scale down, so what lands on screen carries the detailed geometry at the
 * weight and label size the drawer already had.
 */
function magnifyStyle(style: StyleSpec, k: number): StyleSpec {
  if (!(k > 1.001)) return style;
  const layers = (style.layers ?? []).map((layer: Record<string, any>) => {
    const paint = { ...(layer.paint ?? {}) };
    const layout = { ...(layer.layout ?? {}) };

    if (paint["line-width"] !== undefined) {
      paint["line-width"] = scaleSize(paint["line-width"], k);
    }
    if (paint["line-gap-width"] !== undefined) {
      paint["line-gap-width"] = scaleSize(paint["line-gap-width"], k);
    }
    if (paint["text-halo-width"] !== undefined) {
      paint["text-halo-width"] = scaleSize(paint["text-halo-width"], k);
    }
    if (paint["circle-radius"] !== undefined) {
      paint["circle-radius"] = scaleSize(paint["circle-radius"], k);
    }
    if (layout["text-size"] !== undefined) {
      layout["text-size"] = scaleSize(layout["text-size"], k);
    }
    if (layout["icon-size"] !== undefined) {
      layout["icon-size"] = scaleSize(layout["icon-size"], k);
    }
    // Label spacing and padding are in screen pixels too, so they have to
    // climb with the glyphs or names crowd together on the big canvas and
    // collide out of existence.
    if (layout["symbol-spacing"] !== undefined) {
      layout["symbol-spacing"] = scaleSize(layout["symbol-spacing"], k);
    }
    if (layout["text-padding"] !== undefined) {
      layout["text-padding"] = scaleSize(layout["text-padding"], k);
    }

    return { ...layer, paint, layout };
  });
  return { ...style, layers } as StyleSpec;
}

async function renderOffscreen(
  source: MLMap,
  zoom: number,
  widthCss: number,
  heightCss: number,
  pixelRatio: number,
  magnify = 1
): Promise<{ canvas: HTMLCanvasElement; map: MLMap; dispose: () => void }> {
  const holder = document.createElement("div");
  holder.style.cssText =
    `position:fixed;left:-20000px;top:0;width:${widthCss}px;height:${heightCss}px;pointer-events:none;`;
  document.body.appendChild(holder);

  const centre = source.getCenter();
  const map = new maplibregl.Map({
    container: holder,
    style: magnifyStyle(source.getStyle(), magnify),
    center: [centre.lng, centre.lat],
    zoom,
    bearing: source.getBearing(),
    pitch: source.getPitch(),
    pixelRatio,
    interactive: false,
    attributionControl: false,
    preserveDrawingBuffer: true,
    fadeDuration: 0,
  });

  const dispose = () => {
    try {
      map.remove();
    } catch {
      /* already gone */
    }
    holder.remove();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The map took too long to draw for export.")),
        30000
      );
      map.once("error", (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error("The map failed to draw for export."));
      });
      map.once("load", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Tiles for the whole extent still have to arrive and label collision has
    // to settle, so wait for quiet rather than for the first painted frame.
    await settled(map, 25000);
    return { canvas: map.getCanvas(), map, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * How big a canvas is needed to hold the current extent at the detailed zoom.
 *
 * Covering the same ground from a deeper zoom costs 2^(gained zoom) pixels in
 * each direction, so the canvas grows quickly and is capped at what a modest
 * GPU will allocate. Where the full climb to `DETAIL_ZOOM` will not fit, it
 * climbs as far as it fits -- partly sharper beats a failed render, and the
 * two are the same below about 1:6000 anyway.
 */
function detailPlan(map: MLMap) {
  const src = map.getCanvas();
  const cssWidth = src.clientWidth || src.width;
  const cssHeight = src.clientHeight || src.height;
  const zoom = map.getZoom();
  const headroom = Math.log2(MAX_EXPORT_PX / Math.max(cssWidth, cssHeight));
  const detailZoom = Math.min(DETAIL_ZOOM, zoom + Math.max(0, headroom));
  const gain = Math.pow(2, Math.max(0, detailZoom - zoom));
  return {
    zoom,
    cssWidth,
    cssHeight,
    detailZoom,
    gain,
    widthCss: Math.round(cssWidth * gain),
    heightCss: Math.round(cssHeight * gain),
  };
}

/** Whether the view is zoomed out past the point where OS drop the detail. */
/**
 * How far below the detailed zoom the on-screen still is still worth drawing.
 *
 * OS's detailed topography carries every field boundary, track and parcel
 * edge. Brought down to a wide extent that stops being detail and becomes
 * noise -- at around 1:15000 it buries the road network the drawer came for,
 * and the small-scale map OS serve for that scale is both cleaner and already
 * on screen. Three zoom levels is the point measured against the Lune valley,
 * where the detailed version read as scribble and the live map read as a
 * drawing.
 */
const DETAIL_FLOOR = DETAIL_ZOOM - 3;

export function needsDetailRender(map: MLMap): boolean {
  const zoom = map.getZoom();
  return zoom < DETAIL_ZOOM - 0.01 && zoom >= DETAIL_FLOOR;
}

/**
 * Draws the current extent at the detailed zoom for display on screen.
 *
 * Screenshot mode is how this drawer produces every drawing -- he frames the
 * site, hides the interface and screenshots it -- so the screen has to carry
 * the same detail the export does, or zooming out to fit the advance signs in
 * still gives him an unusable drawing. The image returned covers exactly the
 * extent the live map is showing, so it can be laid straight over it.
 *
 * Resolution is aimed at the display rather than at a plot: enough to look
 * sharp at the size it is shown, and no more, because this runs while someone
 * is waiting rather than on a deliberate export.
 */
export async function renderDetailView(
  map: MLMap
): Promise<{ url: string; width: number; height: number }> {
  const plan = detailPlan(map);
  const screenRatio = map.getCanvas().width / plan.cssWidth;
  const wanted = (plan.cssWidth * screenRatio) / plan.widthCss;
  const pixelRatio = Math.max(
    1,
    Math.min(wanted, MAX_EXPORT_PX / Math.max(plan.widthCss, plan.heightCss))
  );

  const offscreen = await renderOffscreen(
    map,
    plan.detailZoom,
    plan.widthCss,
    plan.heightCss,
    pixelRatio,
    plan.gain
  );
  try {
    const canvas = offscreen.canvas;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png")
    );
    if (!blob) throw new Error("Could not draw the detailed view.");
    return { url: URL.createObjectURL(blob), width: canvas.width, height: canvas.height };
  } finally {
    offscreen.dispose();
  }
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

  const { cssWidth, detailZoom, widthCss, heightCss, gain } = detailPlan(map);

  // Spend any pixels left under the cap on resolution, so a view that was
  // already detailed still comes out at print density rather than screen.
  const ratioCeiling = MAX_EXPORT_PX / Math.max(widthCss, heightCss);
  const pixelRatio = Math.max(1, Math.min(TARGET_EXPORT_PX / widthCss, ratioCeiling));

  const offscreen = await renderOffscreen(
    map,
    detailZoom,
    widthCss,
    heightCss,
    pixelRatio,
    gain
  );
  try {
    // Ground per output pixel, which is what the scale bar and the burned-in
    // figure are measured against -- taken from the zoom actually rendered.
    const mpp = metresPerPixel(centre.lat, detailZoom) / pixelRatio;
    return await drawExport(
      offscreen.canvas,
      label,
      attribution,
      account,
      centre,
      mpp
    );
  } finally {
    offscreen.dispose();
  }
}

async function drawExport(
  src: HTMLCanvasElement,
  label: string,
  attribution: string,
  account: string,
  centre: { lat: number; lng: number },
  mpp: number
): Promise<Blob> {
  /**
   * Caption furniture is sized against the output, not the screen.
   *
   * The strip used to scale with the display's device-pixel ratio, which was
   * fine when the export was a copy of the on-screen canvas. Now that it is
   * rendered offscreen and can be several times larger, that figure would
   * leave the scale bar and lettering tiny on a big plot, so it is derived
   * from the exported width against the width a screen would have given.
   */
  const dpr = Math.max(1, src.width / 1400);

  const STRIP = Math.round(64 * dpr);
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height + STRIP;

  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("Could not create the export canvas.");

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

  /**
   * Attribution, right-aligned — it has to travel with the image.
   *
   * OS require the copyright acknowledgement on mapping taken from their
   * data, so it cannot come off: a drawing issued without it is outside the
   * licence the customer is relying on. What it does not have to be is
   * prominent, so it is set small and in a light grey that keeps it legible
   * on the plot while staying out of the way of the drawing.
   */
  ctx.textAlign = "right";
  ctx.fillStyle = "#9aa1a8";
  ctx.font = `${Math.round(7.5 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.fillText(attribution, out.width - pad, src.height + Math.round(36 * dpr));

  // The account this came from. Deliberately legible rather than hidden: a
  // drawing produced on someone else's login carries their address, which
  // makes sharing a login cost the person who shared it.
  if (account) {
    ctx.fillStyle = "#9aa1a8";
    ctx.font = `${Math.round(7.5 * dpr)}px ui-monospace, Menlo, monospace`;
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
