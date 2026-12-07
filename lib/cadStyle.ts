/**
 * Turns an Ordnance Survey vector style into survey-drawing linework.
 *
 * The competitor drawings we're matching aren't screenshots of a map — they're
 * OS MasterMap/NGD topography drawn as thin grey lines: building footprints,
 * both kerb lines of every road, pavement edges, property boundaries. A raster
 * basemap can't produce that at any resolution.
 *
 * Rather than hand-listing OS's source-layer names — which are undocumented
 * and would silently rot when OS changes their schema — this walks whatever
 * style OS serves and rewrites it by layer *type*. Fills lose their colour and
 * keep only an outline, lines go thin and grey, text goes grey. The result
 * reads as a drawing backdrop whatever OS put in the style.
 */

export type AnyStyle = {
  version: number;
  sources: Record<string, Record<string, unknown>>;
  sprite?: string | Array<{ id: string; url: string }>;
  glyphs?: string;
  layers: Array<Record<string, any>>;
  [k: string]: unknown;
};

/**
 * Ink weights, chosen to read like a plotted drawing rather than a web map.
 *
 * OS serve their topography as filled polygons — buildings, road surfaces,
 * land parcels. A drawing wants the edges, not the fills, and it wants them
 * ranked: buildings read heaviest, road casings next, then structures and
 * boundaries. MapLibre's `fill-outline-color` is stuck at one pixel, which is
 * what made the first attempt look washed out, so anything needing real weight
 * gets a companion line layer drawn over the top of the fill.
 */
const PAPER = "#ffffff";
const DEFAULT_INK = "#c0c0c0";
const TEXT = "#5f5f5f";

type Weight = { color: string; width: number };

/**
 * Ink weights, measured from real traffic management drawings rather than
 * guessed.
 *
 * Sampling the base mapping in five issued Vision drawings gave core lines at
 * #bababa-#bebebe with a median of #d0d0d0 — light grey, fine line. That is
 * much lighter than looks right in isolation, and it is deliberate: the base
 * map is a backdrop, and the cones, signs and hatching drawn over it are the
 * content. An earlier attempt here used near-black building outlines, which
 * would have fought the overlay and made the finished drawing unreadable.
 *
 * These sit a step stronger than the measured plot values because a designer
 * has to work with them on screen before anything is plotted.
 */
const WEIGHTS: Record<string, Weight> = {
  bld_fts_buildingpart: { color: "#7d7d7d", width: 1.0 },
  Local_buildings: { color: "#7d7d7d", width: 0.9 },
  District_buildings: { color: "#7d7d7d", width: 0.9 },

  trn_fts_roadtrackorpath: { color: "#8a8a8a", width: 0.95 },
  trn_fts_roadline: { color: "#8a8a8a", width: 0.95 },
  Roads: { color: "#8a8a8a", width: 0.95 },
  trn_ntwk_pathlink: { color: "#c4c4c4", width: 0.6 },
  trn_fts_rail: { color: "#a8a8a8", width: 0.75 },
  trn_fts_cartographicraildetail: { color: "#b4b4b4", width: 0.6 },

  str_fts_structure: { color: "#b0b0b0", width: 0.7 },
  str_fts_structureline: { color: "#bcbcbc", width: 0.6 },
  str_fts_compoundstructure: { color: "#b0b0b0", width: 0.7 },
  str_fts_fieldboundary: { color: "#dcdcdc", width: 0.45 },

  lnd_fts_land: { color: "#dcdcdc", width: 0.45 },
  lnd_fts_landform: { color: "#dcdcdc", width: 0.45 },
  lnd_fts_landformline: { color: "#dcdcdc", width: 0.45 },

  wtr_fts_water: { color: "#a9c2d2", width: 0.7 },
  wtr_ntwk_waterlink: { color: "#a9c2d2", width: 0.6 },
  Surfacewater: { color: "#a9c2d2", width: 0.7 },
  Waterlines: { color: "#a9c2d2", width: 0.6 },
};

// Fills in this set are heavy enough to deserve a real stroke rather than the
// one-pixel outline a fill layer can manage.
const NEEDS_STROKE = new Set(
  Object.entries(WEIGHTS)
    .filter(([, w]) => w.width >= 0.7)
    .map(([name]) => name)
);

/**
 * How heavily the base map is drawn.
 *
 * "light" matches what was measured off issued drawings — core lines around
 * #bababa, because the map is a backdrop and the TM overlay is the content.
 * Heavier settings are offered because that is a judgement call, and whoever
 * is drawing over it is better placed to make it than a measurement is.
 */
export type InkWeight = "light" | "medium" | "dark";

/** Shifts a grey towards black. 0 = unchanged, 1 = black. */
function darken(hex: string, amount: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m || amount <= 0) return hex;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((c) => Math.max(0, Math.round(c * (1 - amount))));
  return "#" + ch.map((c) => c.toString(16).padStart(2, "0")).join("");
}

const INK_SCALE: Record<InkWeight, { darken: number; widen: number }> = {
  light: { darken: 0, widen: 1 },
  medium: { darken: 0.38, widen: 1.15 },
  dark: { darken: 0.72, widen: 1.35 },
};

/**
 * How the base map is coloured.
 *
 * "mono" is the drawing backdrop: every fill dropped to paper, linework in
 * grey, so the cones, signs and hatching drawn over it stay the content.
 *
 * "building-fill" and "colour" match the two styles OS partners issue as
 * prints. The palette below was sampled from issued OS MasterMap prints rather
 * than guessed — buildings come out #ffdcaf on a full-colour sheet and a
 * lighter #ffe4c2 where buildings are the only thing filled.
 *
 * For traffic management work "mono" usually wins: a full-colour base fights
 * the coloured TM symbology laid over it. The other two are offered because
 * that is the drawer's judgement, and because a client who has been buying
 * prints from a mapping bureau expects to recognise what they are looking at.
 */
/**
 * Bump this whenever the cartography below changes.
 *
 * The style endpoint is cached for an hour in the browser and a day on the
 * CDN, keyed only by ink and theme. Without a version in the URL, a palette
 * fix ships and every existing drawer carries on seeing the old one for up to
 * a day with no way to force it -- which is exactly what happened when the
 * small-scale colour fix landed and the map did not change.
 */
export const STYLE_VERSION = 4;

export type MapTheme = "mono" | "building-fill" | "colour";

/** Buildings on a sheet where they are the only filled feature. */
const BUILDING_ONLY_FILL = "#ffe4c2";

/**
 * OS cartographic fills, sampled from an issued 1:2500 MasterMap print.
 * Anything not listed falls back to paper, so an unknown OS layer stays white
 * rather than guessing a colour for it.
 */
const COLOUR_FILLS: Record<string, string> = {
  bld_fts_buildingpart: "#ffdcaf",
  Local_buildings: "#ffdcaf",
  District_buildings: "#ffdcaf",

  trn_fts_roadtrackorpath: "#d7d7d7",
  Roads: "#d7d7d7",

  wtr_fts_water: "#beffff",
  Surfacewater: "#beffff",

  lnd_fts_land: "#ffffcc",
  lnd_fts_landform: "#d2ffb4",

  str_fts_structure: "#d2d2aa",
  str_fts_compoundstructure: "#d2d2aa",
};

/**
 * Minimum ink darkening per theme.
 *
 * A coloured fill needs a line dark enough to hold its edge against it; the
 * light grey that reads correctly on a white sheet disappears over peach. So
 * the coloured themes impose a floor and the ink setting can only go darker.
 */
const THEME_INK_FLOOR: Record<MapTheme, number> = {
  mono: 0,
  "building-fill": 0.55,
  colour: 0.45,
};

/** The fill a layer takes under a given theme. */
/**
 * The fill a layer takes under a given theme.
 *
 * `original` is whatever OS had on the layer, and it matters at small scales.
 * The sampled palette above came off a 1:2500 print, so it only names the
 * detailed topography layers. Zoomed out, OS serve a different set entirely --
 * GB_land, Urban_areas, Woodland, Greenspace, Foreshore, National_parks -- and
 * returning paper for all of those turned "full colour" into a near-white page
 * above about zoom 15. Measured against the live style: at zoom 8 to 15 only
 * one or two of nine or ten fill sources were being coloured.
 *
 * So full colour now keeps OS's own cartography wherever there is no sampled
 * value to use instead. The sampled values still win where they exist, because
 * those are matched to what a customer gets on an issued print.
 */
function fillFor(
  src: string | undefined,
  theme: MapTheme,
  original?: unknown
): unknown {
  if (theme === "mono") return PAPER;
  if (theme === "building-fill") {
    return src && src in COLOUR_FILLS && COLOUR_FILLS[src] === "#ffdcaf"
      ? BUILDING_ONLY_FILL
      : PAPER;
  }
  if (src && COLOUR_FILLS[src]) return COLOUR_FILLS[src];
  return original ?? PAPER;
}

/* -------------------------------------------------------------------------
 * Small-scale roads.
 *
 * OS serve two completely different road datasets depending on zoom, and they
 * need opposite treatment.
 *
 * From about zoom 16 in it is detailed topography: `trn_fts_roadtrackorpath`
 * as polygons, so you get both kerb lines of every carriageway. Stripping that
 * back to an outline is exactly right -- it is survey linework.
 *
 * Zoomed out it is OS Zoomstack: 172 `Roads` line layers, classified into
 * motorway / primary / A / B / minor / local / restricted, each drawn as a
 * casing-and-fill pair whose width ramps with zoom. A motorway casing is
 * 6.7px at zoom 14 where a local road is 4.7px, and that width ramp *is* the
 * road hierarchy -- there is no classification attribute to filter on.
 *
 * The old rewrite put every one of those 172 layers through the same
 * `WEIGHTS.Roads` entry and drew them all at 0.85px in one grey. That threw
 * away the hierarchy and, because casing and fill collapsed onto each other,
 * turned every road into two grey hairlines indistinguishable from a field
 * boundary. Zoomed out for a road closure the network simply did not read,
 * which is what a drawer reported from a Halifax job.
 *
 * So these layers keep OS's own geometry -- width ramp, casing/fill pairing,
 * draw order -- and only the colour is restyled. A white carriageway inside a
 * grey casing is what a traffic management base map looks like anyway.
 * ---------------------------------------------------------------------- */

/** The Zoomstack road source-layer, served below roughly zoom 16. */
const SMALL_SCALE_ROADS = "Roads";

/**
 * Whether a Zoomstack road layer is the casing or the carriageway fill.
 *
 * OS suffix the layer id `/1` for the casing and `/0` for the fill, which
 * holds for all 154 of the paired layers. The remaining 18 are single-line
 * layers at the lowest zooms with no suffix, so they fall back to colour:
 * OS only ever use white for a carriageway fill.
 */
function roadRole(layer: Record<string, any>): "casing" | "fill" {
  const id = String(layer.id ?? "");
  if (id.endsWith("/0")) return "fill";
  if (id.endsWith("/1")) return "casing";
  const colour = String(layer.paint?.["line-color"] ?? "").toUpperCase();
  return colour === "#FFFFFF" ? "fill" : "casing";
}

/** Casing ink for the small-scale road network, before the ink setting. */
const ROAD_CASING = "#8a8a8a";

export function toCadLinework(
  style: AnyStyle,
  ink: InkWeight = "light",
  theme: MapTheme = "mono"
): AnyStyle {
  const scale = INK_SCALE[ink];
  const w = scale.widen;
  const d = Math.max(scale.darken, THEME_INK_FLOOR[theme]);
  const tune = (c: string) => darken(c, d);
  const layers: Record<string, any>[] = [];

  for (const layer of style.layers) {
    const src = layer["source-layer"] as string | undefined;
    const weight = src ? WEIGHTS[src] : undefined;
    const next: Record<string, any> = {
      ...layer,
      paint: { ...(layer.paint ?? {}) },
      layout: { ...(layer.layout ?? {}) },
    };

    switch (layer.type) {
      case "background":
        next.paint["background-color"] = PAPER;
        delete next.paint["background-pattern"];
        layers.push(next);
        break;

      case "fill": {
        // Keep the shape; the theme decides whether it keeps a colour.
        next.paint["fill-color"] = fillFor(src, theme, layer.paint?.["fill-color"]);
        // Forcing opacity to 1 is right for the flat themes, but full colour
        // relies on OS's own layering -- woodland over land over coastline --
        // and flattening it stacks solid blocks on top of each other.
        next.paint["fill-opacity"] =
          theme === "colour" ? (layer.paint?.["fill-opacity"] ?? 1) : 1;
        next.paint["fill-outline-color"] = tune(weight?.color ?? DEFAULT_INK);
        delete next.paint["fill-pattern"];
        layers.push(next);

        if (src && NEEDS_STROKE.has(src)) {
          layers.push({
            id: `${layer.id}__edge`,
            type: "line",
            source: layer.source,
            "source-layer": src,
            ...(layer.filter ? { filter: layer.filter } : {}),
            ...(layer.minzoom !== undefined ? { minzoom: layer.minzoom } : {}),
            ...(layer.maxzoom !== undefined ? { maxzoom: layer.maxzoom } : {}),
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": tune(weight!.color), "line-width": weight!.width * w },
          });
        }
        break;
      }

      case "line":
        if (src === SMALL_SCALE_ROADS) {
          // Keep OS's width ramp untouched -- it carries the road hierarchy.
          const role = roadRole(layer);
          next.paint["line-color"] =
            theme === "colour"
              ? (layer.paint?.["line-color"] ?? PAPER)
              : role === "fill"
                ? PAPER
                : tune(ROAD_CASING);
          next.paint["line-opacity"] = 1;
          delete next.paint["line-pattern"];
          delete next.paint["line-gradient"];
          layers.push(next);
          break;
        }

        next.paint["line-color"] = tune(weight?.color ?? DEFAULT_INK);
        next.paint["line-opacity"] = 1;
        next.paint["line-width"] = weight
          ? weight.width * w
          : thinLine(layer.paint?.["line-width"]);
        delete next.paint["line-pattern"];
        delete next.paint["line-gradient"];
        layers.push(next);
        break;

      case "symbol": {
        // Street names and house numbers are half the value of a survey
        // drawing, so they stay — just in drawing ink.
        next.paint["text-color"] = tune(TEXT);
        next.paint["text-halo-color"] = PAPER;
        next.paint["text-halo-width"] = 1.6;
        delete next.layout["icon-image"];
        delete next.paint["icon-color"];

        // OS lay street names along the road centreline, so a name on a steep
        // road ends up near-vertical and the drawer has to turn the sheet to
        // read it. Aligning the glyphs to the viewport keeps every name
        // upright while it still follows the road it belongs to.
        if (next.layout["text-field"] !== undefined) {
          next.layout["text-rotation-alignment"] = "viewport";
          next.layout["text-pitch-alignment"] = "viewport";
          next.layout["text-keep-upright"] = true;

          // A name placed at the middle of the visible stretch of road is far
          // less likely to be sliced in half by the edge of the sheet than one
          // placed wherever the line first has room.
          if (next.layout["symbol-placement"] === "line") {
            next.layout["symbol-placement"] = "line-center";
          }

          // Keep names clear of each other and of the sheet edge.
          next.layout["text-padding"] = Math.max(
            2,
            Number(next.layout["text-padding"] ?? 2)
          ) + 4;
          next.layout["text-allow-overlap"] = false;
          next.layout["text-ignore-placement"] = false;
        }

        layers.push(next);
        break;
      }

      case "fill-extrusion":
        // 3D buildings have no place on a plan drawing.
        break;

      default:
        layers.push(next);
    }
  }

  return { ...style, layers };
}


/**
 * Halves a line width wherever it appears, including inside MapLibre's
 * zoom-interpolation expressions. Used for layers we have no explicit weight
 * for, so unknown OS layers stay proportionate instead of becoming slabs.
 */
function thinLine(width: unknown): unknown {
  if (typeof width === "number") return Math.max(0.5, width * 0.5);
  if (Array.isArray(width)) return width.map((v) => (typeof v === "number" ? thinLine(v) : v));
  if (width && typeof width === "object") {
    const w = width as { stops?: Array<[number, number]> };
    if (Array.isArray(w.stops)) {
      return { ...w, stops: w.stops.map(([z, v]) => [z, Math.max(0.5, v * 0.5)]) };
    }
  }
  return width ?? 0.7;
}

/**
 * Points every URL in the style back at our own proxy, so the OS API key stays
 * on the server. Tiles, sprites and glyphs all carry the key otherwise.
 */
export function rewriteUrls(style: AnyStyle, base: string): AnyStyle {
  const proxy = (url: string) => {
    const match = url.match(/^https:\/\/api\.os\.uk\/(.+?)(\?.*)?$/);
    return match ? `${base}/api/os/${match[1]}` : url;
  };

  const sources: AnyStyle["sources"] = {};
  for (const [id, source] of Object.entries(style.sources ?? {})) {
    const copy: Record<string, unknown> = { ...source };

    if (Array.isArray(copy.tiles)) {
      copy.tiles = (copy.tiles as string[]).map(proxy);
    }

    if (typeof copy.url === "string") {
      // OS point the source at an OGC tileset document rather than TileJSON,
      // which MapLibre can't read — and following it would hand the browser
      // tile URLs with our key in them. Build the tile template directly
      // instead. OS order the path tileMatrix/tileRow/tileCol, so it's
      // {z}/{y}/{x}, not the {z}/{x}/{y} nearly every other service uses.
      const tileset = copy.url.match(
        /^https:\/\/api\.os\.uk\/(.+?\/tiles\/[^/?]+)(\?.*)?$/
      );
      if (tileset) {
        copy.tiles = [`${base}/api/os/${tileset[1]}/{z}/{y}/{x}`];
        delete copy.url;
      } else {
        copy.url = proxy(copy.url);
      }
    }

    sources[id] = copy;
  }

  return {
    ...style,
    sources,
    sprite:
      typeof style.sprite === "string"
        ? proxy(style.sprite)
        : Array.isArray(style.sprite)
          ? style.sprite.map((s) => ({ ...s, url: proxy(s.url) }))
          : style.sprite,
    glyphs: typeof style.glyphs === "string" ? proxy(style.glyphs) : style.glyphs,
  };
}

/* -------------------------------------------------------------------------
 * Layer groups.
 *
 * OS serve this style as roughly 1,200 individual layers, which is no use as
 * a control panel. These group them the way a drawer thinks about a base map,
 * so vegetation clutter or labels that clash with TM symbology can be dropped
 * without touching anything else.
 *
 * Membership is decided from the source-layer name, because OS's own layer ids
 * are not stable. Labels are tested first: a road name belongs with the other
 * text, not with the roads.
 * ---------------------------------------------------------------------- */

export const LAYER_GROUPS = [
  { id: "buildings", label: "Buildings" },
  { id: "roads", label: "Roads & kerbs" },
  { id: "paths", label: "Footways & paths" },
  { id: "structures", label: "Walls & structures" },
  { id: "boundaries", label: "Boundaries" },
  { id: "land", label: "Land & vegetation" },
  { id: "water", label: "Water" },
  { id: "rail", label: "Railways" },
  { id: "contours", label: "Contours" },
  { id: "labels", label: "Names & numbers" },
] as const;

export type LayerGroupId = (typeof LAYER_GROUPS)[number]["id"];

/** Groups hidden unless the drawer asks for them. */
export const DEFAULT_HIDDEN: LayerGroupId[] = ["contours"];

const GROUP_MATCHERS: Array<[LayerGroupId, RegExp]> = [
  ["buildings", /^(bld_fts_buildingpart|Local_buildings|District_buildings)/],
  ["roads", /^(trn_fts_roadtrackorpath|trn_fts_roadline|Roads)/],
  ["paths", /^trn_ntwk_path/],
  ["structures", /^str_fts_(structure|compoundstructure)/],
  ["boundaries", /^str_fts_fieldboundary/],
  ["rail", /^(trn_fts_rail|trn_fts_cartographicraildetail|Railway)/],
  ["contours", /^Contours/],
  ["water", /^(wtr_|Surfacewater|Waterlines|Foreshore|Water:)/],
  [
    "land",
    /^(lnd_fts_|Woodland|Greenspace|Urban_areas|Functional_sites|National_park|GB_land|European_land|Ornament|Landcover|Landform)/,
  ],
];

/**
 * The group a style layer belongs to, or null for anything structural —
 * backgrounds and the like — that should never be switched off.
 */
export function layerGroup(
  sourceLayer: string | undefined,
  type: string
): LayerGroupId | null {
  if (!sourceLayer) return null;
  if (type === "symbol" || /\/label$/.test(sourceLayer)) return "labels";
  for (const [id, re] of GROUP_MATCHERS) {
    if (re.test(sourceLayer)) return id;
  }
  return null;
}
