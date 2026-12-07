"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import maplibregl, { Map as MLMap, type StyleSpecification } from "maplibre-gl";
import { Brand } from "../brand";
import type { SignIn } from "@/lib/devices";
import { gridRef } from "@/lib/osgb";
import {
  DEFAULT_HIDDEN,
  layerGroup,
  STYLE_VERSION,
  type LayerGroupId,
} from "@/lib/cadStyle";
import {
  captureFilename,
  captureMap,
  metresPerPixel,
  needsDetailRender,
  renderDetailView,
  zoomForScale,
} from "@/lib/capture";

/* ------------------------------------------------------------------------
 * Layer visibility and the National Grid graticule.
 *
 * Both are reapplied every time OS's stylesheet lands, because a style swap
 * throws away every layer and source the map was holding.
 * --------------------------------------------------------------------- */

function applyVisibility(map: MLMap, hidden: LayerGroupId[]) {
  const style = map.getStyle();
  if (!style?.layers) return;
  const off = new Set(hidden);
  for (const layer of style.layers) {
    const group = layerGroup(
      (layer as { "source-layer"?: string })["source-layer"],
      layer.type
    );
    if (!group) continue;
    try {
      map.setLayoutProperty(layer.id, "visibility", off.has(group) ? "none" : "visible");
    } catch {
      // The layer went away during a style swap; the next styledata fixes it.
    }
  }
}

type Hit = {
  id: string;
  label: string;
  sub: string;
  lat: number;
  lon: number;
  zoom: number;
  source: "postcode" | "osm";
};

type LayerId = "ngd-cad" | "ngd" | "leisure" | "outdoor" | "road" | "light" | "osm";

type LayerDef = {
  id: LayerId;
  name: string;
  note: string;
  attribution: string;
  /** Vector styles are fetched by URL; raster ones are built from tiles. */
  styleUrl?: string;
  tiles?: string[];
  maxzoom?: number;
  /** Lowest zoom the source actually serves. Below it the map renders blank. */
  minzoom?: number;
};

const OS_ATTRIB = "Contains OS data \u00a9 Crown copyright and database right";

const LAYERS: LayerDef[] = [
  {
    id: "ngd-cad",
    name: "OS NGD — linework",
    note: "MasterMap detail, drawing style",
    styleUrl: "/api/ngd-style?mode=cad",
    minzoom: 6,
    attribution: OS_ATTRIB,
  },
  {
    id: "ngd",
    name: "OS NGD — full colour",
    note: "Same detail, OS styling",
    styleUrl: "/api/ngd-style?mode=original",
    minzoom: 6,
    attribution: OS_ATTRIB,
  },
  {
    id: "leisure",
    name: "OS Leisure",
    note: "1:25k / 1:50k paper style",
    tiles: ["/api/tiles/Leisure_3857/{z}/{x}/{y}"],
    maxzoom: 16,
    attribution: "Contains OS data © Crown copyright and database right",
  },
  {
    id: "outdoor",
    name: "OS Outdoor",
    note: "Detailed, paths & contours",
    tiles: ["/api/tiles/Outdoor_3857/{z}/{x}/{y}"],
    maxzoom: 20,
    attribution: "Contains OS data © Crown copyright and database right",
  },
  {
    id: "road",
    name: "OS Road",
    note: "Highway network emphasis",
    tiles: ["/api/tiles/Road_3857/{z}/{x}/{y}"],
    maxzoom: 20,
    attribution: "Contains OS data © Crown copyright and database right",
  },
  {
    id: "light",
    name: "OS Light",
    note: "Minimal, clean backdrop",
    tiles: ["/api/tiles/Light_3857/{z}/{x}/{y}"],
    maxzoom: 20,
    attribution: "Contains OS data © Crown copyright and database right",
  },
  {
    id: "osm",
    name: "OpenStreetMap",
    note: "Fallback — no OS key needed",
    tiles: [
      "https://a.tile.openstreetmap.org/{z}/{x}/{y}.png",
      "https://b.tile.openstreetmap.org/{z}/{x}/{y}.png",
      "https://c.tile.openstreetmap.org/{z}/{x}/{y}.png",
    ],
    maxzoom: 19,
    attribution: "© OpenStreetMap contributors",
  },
];

// Standard UK drawing-office scales. Picking one sets the zoom so the map
// draws at that scale on a 96 DPI display.
const SCALES = [200, 500, 1250, 2500] as const;

/**
 * How long screenshot mode holds before the detailed still is shown.
 *
 * Long enough for the zoom-16 tiles to arrive and for MapLibre to finish
 * placing street names, which is what stops names being missing or clipped on
 * the finished sheet.
 */
const SETTLE_SECONDS = 5;

function styleFor(layerId: LayerId): string | StyleSpecification {
  const layer = LAYERS.find((l) => l.id === layerId) ?? LAYERS[0];

  // MapLibre accepts a style URL directly, so vector basemaps just hand it the
  // proxy endpoint and let it fetch.
  if (layer.styleUrl) return layer.styleUrl;

  return {
    version: 8 as const,
    sources: {
      base: {
        type: "raster" as const,
        tiles: layer.tiles!,
        tileSize: 256,
        maxzoom: layer.maxzoom ?? 19,
        attribution: layer.attribution,
      },
    },
    layers: [
      { id: "bg", type: "background" as const, paint: { "background-color": "#1c2521" } },
      { id: "base", type: "raster" as const, source: "base" },
    ],
  };
}

export default function MapView({
  osConfigured,
  account = "",
  signIns = [],
}: {
  osConfigured: boolean;
  account?: string;
  signIns?: SignIn[];
}) {
  const mapRef = useRef<MLMap | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // Default to OS Leisure, unless there's no OS key — then OSM, so the map
  // is never a blank grey rectangle on a fresh deploy.
  const [layerId, setLayerId] = useState<LayerId>(osConfigured ? "ngd-cad" : "osm");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [active, setActive] = useState(0);
  const [readout, setReadout] = useState({ lat: 54.5, lon: -3.2, zoom: 6 });
  const [label, setLabel] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [clean, setClean] = useState(false);

  /**
   * The detailed still shown over the map in screenshot mode.
   *
   * Screenshot mode is how drawings actually get made here -- frame the site,
   * hide the interface, screenshot -- so it has to carry the same detail the
   * PNG export does. OS stop serving topography below zoom 16, so zoomed out
   * the live map has nothing but generalised lines in it; this is the same
   * extent redrawn from the zoom 16 tiles and laid over the top.
   */
  const [detail, setDetail] = useState<string | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  /**
   * Seconds left on the settle countdown, or null when there isn't one.
   *
   * The detailed still is rendered from OS's zoom-16 topography, and the road
   * names on it are placed by MapLibre once the tiles are all in. Screenshot
   * too early and names are missing or half-placed, which is exactly the
   * "snipped off" problem. So screenshot mode holds for a fixed few seconds
   * and says so, rather than leaving the drawer guessing.
   */
  const [detailLeft, setDetailLeft] = useState<number | null>(null);
  const [ink, setInk] = useState<"light" | "medium" | "dark">("medium");
  const [theme, setTheme] = useState<"mono" | "building-fill" | "colour">("mono");

  /**
   * Whether the options panel is open.
   *
   * Starts open so the controls are found at all, and the choice is kept in
   * the browser so a drawer who wants the map clear only closes it once.
   * Reading localStorage can throw in a private window, so it is guarded and
   * falls back to open rather than failing.
   */
  const [panelOpen, setPanelOpen] = useState(true);

  useEffect(() => {
    try {
      if (localStorage.getItem("tmdmap.panel") === "closed") setPanelOpen(false);
    } catch {
      // No storage available; leave it open.
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("tmdmap.panel", panelOpen ? "open" : "closed");
    } catch {
      // Not being able to remember the preference is not worth an error.
    }
  }, [panelOpen]);
  const [showSecurity, setShowSecurity] = useState(false);
  const [exportingDxf, setExportingDxf] = useState(false);

  // Held in a ref so the export callback doesn't re-create on every layer swap.
  const attributionRef = useRef(LAYERS[0].attribution);

  // The map's own event handlers are registered once and would otherwise close
  // over the state as it was on the first render, so they read it from a ref.

  /* ------------------------------- the map ------------------------------- */

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: osConfigured
        ? `/api/ngd-style?mode=cad&ink=${ink}&theme=${theme}&v=${STYLE_VERSION}`
        : styleFor("osm"),
      center: [-3.2, 54.5], // roughly centred on Great Britain
      // Must clear the NGD source's minzoom of 6, or the default basemap opens
      // on a blank white page.
      zoom: 6.4,
      minZoom: osConfigured ? 6 : 0,
      maxZoom: 20,
      attributionControl: false,
      // Required so the drawing buffer can still be read when we export.
      preserveDrawingBuffer: true,
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.addControl(
      new maplibregl.ScaleControl({ maxWidth: 140, unit: "metric" }),
      "bottom-right"
    );

    const sync = () => {
      const c = map.getCenter();
      setReadout({ lat: c.lat, lon: c.lng, zoom: map.getZoom() });
    };
    map.on("move", sync);

    // A style swap discards every layer, so visibility and the grid have to be
    // reapplied each time OS's stylesheet lands rather than set once.
    map.on("styledata", () => {
      applyVisibility(map, DEFAULT_HIDDEN);
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, [osConfigured]);

  // Changing ink weight or colour theme reloads the style. The view is held so
  // the map does not jump while someone is comparing them side by side.
  const firstStyleKey = useRef(`${ink}|${theme}`);
  useEffect(() => {
    const map = mapRef.current;
    const key = `${ink}|${theme}`;
    if (!map || key === firstStyleKey.current) return;
    firstStyleKey.current = key;
    const center = map.getCenter();
    const zoom = map.getZoom();
    map.setStyle(`/api/ngd-style?mode=cad&ink=${ink}&theme=${theme}&v=${STYLE_VERSION}`);
    map.once("styledata", () => map.jumpTo({ center, zoom }));
  }, [ink, theme]);

  // Switching a group off is a visibility change, not a style reload: no
  // refetch, no OS transactions, and it lands instantly.
  useEffect(() => {
    const map = mapRef.current;
    if (map) applyVisibility(map, DEFAULT_HIDDEN);
  }, []);

  // Swapping basemap: replace the style but hold the current view, so
  // switching layers never loses the location you searched for.
  const initialLayer = useRef(layerId);
  useEffect(() => {
    const map = mapRef.current;
    // The map is created with the right style already; re-setting it on mount
    // races the initial style load and leaves the canvas blank.
    if (!map || layerId === initialLayer.current) return;
    const center = map.getCenter();
    const layer = LAYERS.find((l) => l.id === layerId);
    const floor = layer?.minzoom ?? 0;
    const zoom = Math.max(map.getZoom(), floor);

    map.setMinZoom(floor);
    map.setStyle(styleFor(layerId));
    map.once("styledata", () => {
      map.jumpTo({ center, zoom });
    });
  }, [layerId]);

  /* ------------------------------- search -------------------------------- */

  // Set when the query box is filled in by picking a result, so choosing a
  // place doesn't immediately re-run the search and re-open the dropdown.
  const suppressSearch = useRef(false);

  useEffect(() => {
    if (suppressSearch.current) {
      suppressSearch.current = false;
      return;
    }
    const q = query.trim();
    if (q.length < 2) {
      setHits([]);
      setSearching(false);
      return;
    }

    setSearching(true);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, {
          signal: controller.signal,
        });
        const body = await r.json();
        setHits(body.results ?? []);
        setActive(0);
        setOpen(true);
      } catch {
        /* aborted or offline — leave the previous results in place */
      } finally {
        setSearching(false);
      }
    }, 280);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query]);

  const goTo = useCallback((hit: Hit) => {
    const map = mapRef.current;
    if (!map) return;

    setOpen(false);
    suppressSearch.current = true;
    setQuery(hit.label);
    setLabel(hit.sub ? `${hit.label} — ${hit.sub.split(", ").slice(0, 2).join(", ")}` : hit.label);
    inputRef.current?.blur();

    map.flyTo({ center: [hit.lon, hit.lat], zoom: hit.zoom, duration: 1400 });

    // The site actually opened, which is a far better record than the
    // half-typed strings a search box produces.
    void fetch("/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "site_opened",
        lat: hit.lat,
        lon: hit.lon,
        gridRef: gridRef(hit.lat, hit.lon, 5),
        query: [hit.label, hit.sub].filter(Boolean).join(", "),
      }),
    }).catch(() => {});

    markerRef.current?.remove();
    markerRef.current = new maplibregl.Marker({ color: "#1a7a53" })
      .setLngLat([hit.lon, hit.lat])
      .addTo(map);
  }, []);

  const applyScale = useCallback((scale: number) => {
    const map = mapRef.current;
    if (!map) return;
    const z = zoomForScale(scale, map.getCenter().lat);
    map.easeTo({ zoom: Math.min(z, map.getMaxZoom()), duration: 500 });
  }, []);

  const onCapture = useCallback(async () => {
    const map = mapRef.current;
    if (!map || capturing) return;

    setCapturing(true);
    setNote(null);
    try {
      const blob = await captureMap(map, label || query, attributionRef.current, account);
      const c = map.getCenter();
      const name = captureFilename(label || query, c.lat, c.lng);

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);

      void fetch("/api/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "export_png",
          lat: readout.lat,
          lon: readout.lon,
          gridRef: gridRef(readout.lat, readout.lon, 5),
          jobRef: "",
        }),
      }).catch(() => {});

      setNote(`Saved ${name}`);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setCapturing(false);
    }
  }, [capturing, label, query]);

  const onExportDxf = useCallback(async () => {
    const map = mapRef.current;
    if (!map || exportingDxf) return;

    if (map.getZoom() < 16) {
      setNote("Zoom in to at least 1:2500 — OS only publish detail from zoom 16.");
      return;
    }

    setExportingDxf(true);
    setNote(null);
    try {
      const b = map.getBounds();
      const q = new URLSearchParams({
        west: String(b.getWest()),
        south: String(b.getSouth()),
        east: String(b.getEast()),
        north: String(b.getNorth()),
        zoom: String(Math.round(map.getZoom())),
      });

      const res = await fetch(`/api/export/dxf?${q}`);
      if (!res.ok) {
        setNote(await res.text());
        return;
      }

      const name =
        res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "site.dxf";
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);

      setNote(`Saved ${name} — ${res.headers.get("X-TMD-Entities") ?? "?"} entities`);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "DXF export failed.");
    } finally {
      setExportingDxf(false);
    }
  }, [exportingDxf]);

  // Clear the toast after a few seconds so it doesn't sit over the map.
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
  }, [note]);

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || hits.length === 0) {
      if (e.key === "Escape") inputRef.current?.blur();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      goTo(hits[active]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  }

  /**
   * Redraw the detailed still whenever screenshot mode is on and the view
   * settles. Panning and zooming stay on the live map, which is responsive;
   * the still is replaced once movement stops, so framing never fights a
   * render that takes a few seconds.
   */
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !clean) {
      setDetail((url) => {
        if (url) URL.revokeObjectURL(url);
        return null;
      });
      setDetailBusy(false);
      setDetailFailed(false);
      setDetailLeft(null);
      return;
    }

    let dropped = false;
    let timer: ReturnType<typeof setTimeout>;
    let tick: ReturnType<typeof setInterval> | undefined;

    const build = () => {
      clearTimeout(timer);
      // Let the view settle before spending a render on it.
      timer = setTimeout(async () => {
        if (dropped) return;
        if (!needsDetailRender(map)) {
          setDetail((url) => {
            if (url) URL.revokeObjectURL(url);
            return null;
          });
          setDetailBusy(false);
          setDetailFailed(false);
          setDetailLeft(null);
          return;
        }
        setDetailBusy(true);
        setDetailFailed(false);

        // Count the hold down out loud, so it is obvious the map isn't
        // finished rather than merely slow. Each new extent gets its own
        // count, so this runs every time the view moves, not just the first
        // time screenshot mode is opened.
        clearInterval(tick);
        setDetailLeft(SETTLE_SECONDS);
        tick = setInterval(() => {
          setDetailLeft((n) => (n === null ? null : Math.max(0, n - 1)));
        }, 1000);
        const floor = new Promise<void>((done) =>
          setTimeout(done, SETTLE_SECONDS * 1000)
        );

        try {
          const next = await renderDetailView(map);
          // Hold the full settle time even when the render beat it, so names
          // and casings have landed before anyone takes the picture.
          await floor;
          if (dropped) {
            URL.revokeObjectURL(next.url);
            return;
          }
          setDetail((url) => {
            if (url) URL.revokeObjectURL(url);
            return next.url;
          });
        } catch {
          if (!dropped) setDetailFailed(true);
        } finally {
          clearInterval(tick);
          if (!dropped) {
            setDetailBusy(false);
            setDetailLeft(null);
          }
        }
      }, 250);
    };

    const onMove = () => {
      // The still is for the old extent now, so drop it rather than leave a
      // picture of somewhere else sitting under the crosshairs.
      setDetail((url) => {
        if (url) URL.revokeObjectURL(url);
        return null;
      });
      build();
    };

    build();
    map.on("moveend", onMove);
    return () => {
      dropped = true;
      clearTimeout(timer);
      clearInterval(tick);
      map.off("moveend", onMove);
    };
  }, [clean]);

  // X or Enter leaves screenshot mode — there is almost no UI left to click.
  useEffect(() => {
    if (!clean) return;
    function onKey(e: KeyboardEvent) {
      // Escape used to leave screenshot mode, and it was the wrong key to
      // choose. Safari takes Escape for itself to leave full screen, so one
      // press dropped the browser out of full screen and left the window at
      // half size mid-drawing. The browser gets Escape either way -- a page
      // cannot take it back -- so screenshot mode uses its own keys instead.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
      if (e.key === "x" || e.key === "X" || e.key === "Enter") {
        e.preventDefault();
        setClean(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clean]);

  // Close the dropdown on an outside click.
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  // Distinct devices other than the one most recently used — a quiet signal
  // that the login has been used somewhere else.
  const unseenDevices = (() => {
    const ids = new Set(signIns.map((s) => s.id));
    return Math.max(0, ids.size - 1);
  })();

  const currentLayer = LAYERS.find((l) => l.id === layerId)!;
  attributionRef.current = currentLayer.attribution;

  /* -------------------------------- render ------------------------------- */

  return (
    <div className={clean ? "map-shell is-clean" : "map-shell"}>
      <header className="topbar">
        <Brand />

        <div className="searchbox" ref={boxRef}>
          <span className="search-icon" aria-hidden>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => hits.length > 0 && setOpen(true)}
            onKeyDown={onKeyDown}
            placeholder="Search an address, street or postcode…"
            aria-label="Search for a location"
            autoComplete="off"
          />

          {open && (
            <div className="results" role="listbox">
              {hits.length === 0 ? (
                <div className="result-empty">
                  {searching ? "Searching…" : "No matches found."}
                </div>
              ) : (
                hits.map((hit, i) => (
                  <button
                    key={hit.id}
                    className="result"
                    data-active={i === active}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => goTo(hit)}
                    type="button"
                  >
                    <div className="result-main">
                      {hit.label}
                      {hit.source === "postcode" && (
                        <span className="result-tag">Postcode</span>
                      )}
                    </div>
                    {hit.sub && <div className="result-sub">{hit.sub}</div>}
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        <div className="spacer" />

        <button
          className="linkbtn linkbtn-primary"
          type="button"
          onClick={onExportDxf}
          disabled={exportingDxf}
          title="Download CAD linework in British National Grid metres, ready to open at 1:1 in AutoCAD"
        >
          {exportingDxf ? "Building DXF…" : "Export DXF"}
        </button>

        <button
          className="linkbtn"
          type="button"
          onClick={() => setClean(true)}
          title="Hide everything for a clean screenshot (press X to come back)"
        >
          Screenshot mode
        </button>

        <button
          className="linkbtn"
          type="button"
          onClick={onCapture}
          disabled={capturing}
          title="Download a PNG of this view, with scale bar and grid reference burned in"
        >
          {capturing ? "Exporting…" : "Export PNG"}
        </button>

        {account &&
          (signIns.length > 0 ? (
            <button
              type="button"
              className={unseenDevices > 0 ? "whoami whoami-alert" : "whoami"}
              onClick={() => setShowSecurity((v) => !v)}
              title="Signed in as — click for recent sign-ins"
            >
              {account}
              {unseenDevices > 0 && <span className="whoami-dot">{unseenDevices}</span>}
            </button>
          ) : (
            <span className="whoami">{account}</span>
          ))}

        <form action="/auth/signout" method="post">
          <button className="linkbtn" type="submit">
            Sign out
          </button>
        </form>
      </header>

      <div className="map-area">
        <div id="map" ref={containerRef} />

        {clean && detail && (
          /* Covers the live map exactly: same centre, same extent, drawn from
             the zoom OS actually serve topography at. */
          // eslint-disable-next-line @next/next/no-img-element
          <img className="detail-still" src={detail} alt="" draggable={false} />
        )}

        {clean && detailBusy && (
          <div className="detail-busy">
            {detailLeft !== null && detailLeft > 0
              ? `${detailLeft}`
              : "Finishing"}
            <span>
              {detailLeft !== null && detailLeft > 0
                ? "Loading full detail. Do not screenshot yet."
                : "Do not screenshot yet."}
            </span>
          </div>
        )}

        {clean && detailFailed && (
          <div className="detail-busy detail-busy--failed">
            Full detail could not load. Move the map to try again.
          </div>
        )}

        <div className="side-panel">
          {/*
            One panel instead of four floating boxes.
            The controls were spread across the map, which meant the thing a
            drawer reaches for most — line weight and colour — was the hardest
            to find, and every box covered mapping. Collapsing is remembered,
            so whoever prefers the map uncluttered only says so once.
          */}
          <div className="panel">
            <button
              type="button"
              className="panel-head"
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen((v) => !v)}
            >
              <span>Map options</span>
              <span className="panel-caret" data-open={panelOpen}>›</span>
            </button>

            {panelOpen && (
              <div className="panel-body">
                <div className="panel-group">
                  <div className="layers-title">Line weight</div>
                  <div className="scale-row">
                    {([
                      ["light", "Fine"],
                      ["medium", "Medium"],
                      ["dark", "Bold"],
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className="scale-btn"
                        data-active={value === ink}
                        onClick={() => setInk(value)}
                        title={
                          value === "light"
                            ? "Thinnest linework — matches an issued plot"
                            : value === "medium"
                              ? "A step heavier, easier to work over on screen"
                              : "Heaviest — clearest when the drawing is busy"
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="panel-group">
                  <div className="layers-title">Colour</div>
                  <div className="scale-row">
                    {([
                      ["mono", "Line only"],
                      ["building-fill", "Buildings"],
                      ["colour", "Full colour"],
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className="scale-btn"
                        data-active={value === theme}
                        onClick={() => setTheme(value)}
                        title={
                          value === "mono"
                            ? "Grey linework on white — clearest under TM symbols"
                            : value === "building-fill"
                              ? "Buildings filled, everything else left white"
                              : "Full Ordnance Survey cartographic colour"
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="panel-group">
                  <div className="layers-title">Scale</div>
                  <div className="scale-row">
                    {SCALES.map((sc) => (
                      <button
                        key={sc}
                        type="button"
                        className="scale-btn"
                        data-active={Math.abs(readout.zoom - zoomForScale(sc, readout.lat)) < 0.05}
                        onClick={() => applyScale(sc)}
                      >
                        1:{sc}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {clean && (
          <button className="exit-clean" type="button" onClick={() => setClean(false)}>
            Exit screenshot mode · press X
          </button>
        )}


        {showSecurity && (
          <div className="security-panel">
            <div className="security-head">
              <strong>Recent sign-ins</strong>
              <button type="button" onClick={() => setShowSecurity(false)}>×</button>
            </div>
            {signIns.length === 0 ? (
              <p className="security-empty">No history recorded yet.</p>
            ) : (
              <ul>
                {signIns.slice(0, 10).map((s, i) => (
                  <li key={`${s.id}-${s.at}-${i}`} data-new={s.isNew}>
                    <span className="security-device">
                      {s.label}
                      {s.isNew && <em> new device</em>}
                    </span>
                    <span className="security-when">
                      {new Date(s.at).toLocaleString("en-GB", {
                        day: "2-digit", month: "short",
                        hour: "2-digit", minute: "2-digit",
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="security-note">
              Every export carries this account's address. If a device here
              isn't yours, change the password.
            </p>
          </div>
        )}

        {note && <div className="toast">{note}</div>}

        {!osConfigured && (
          <div className="banner msg msg-warn">
            No OS Data Hub key set — showing OpenStreetMap. Add{" "}
            <code>OS_API_KEY</code> to switch on Ordnance Survey mapping.
          </div>
        )}

        <div className="readout">
          <div className="chip">
            <b>Lat</b> {readout.lat.toFixed(5)} &nbsp; <b>Lon</b>{" "}
            {readout.lon.toFixed(5)}
          </div>
          <div className="chip">
            <b>NGR</b> {gridRef(readout.lat, readout.lon, 5) ?? "outside GB"}
          </div>
          <div className="chip">
            <b>Scale</b> 1:
            {Math.round(metresPerPixel(readout.lat, readout.zoom) / (0.0254 / 96))}
          </div>
        </div>

        {/* OS API Service Terms clause 6.3 requires the copyright
            acknowledgement and a prominent link to their Errors and Omissions
            tool wherever their data is used. Both stay visible in screenshot
            mode so the acknowledgement lands inside the captured image. */}
        <div className="attrib">
          {currentLayer.attribution}
          {currentLayer.id.startsWith("ngd") || currentLayer.id !== "osm" ? (
            <>
              {" · "}
              <a
                href="https://osdatahub.os.uk/errorsAndOmissions/reporting"
                target="_blank"
                rel="noopener noreferrer"
              >
                Report a map error
              </a>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
