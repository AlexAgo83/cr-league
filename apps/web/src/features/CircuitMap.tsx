import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type Ref, type RefObject } from "react";
import { useT } from "../i18n/index.js";
import type { CSSProperties } from "react";
import type { DecisionDeltaKey, TeamLivery, TrackSpeedProfile, Weather } from "@cr-league/shared";
import type { TranslationKey } from "../i18n/index.js";
import { circuitDistanceLabel, type CityCircuit } from "../app/circuits.js";
import { useCircuitRoutesStatus } from "../app/circuitRoutes/index.js";
import { useMapInfoExpanded } from "../app/viewPreferences.js";
import { applyTrackSpeedProfile } from "./replay/replayMath.js";
import { DEFAULT_CAR_ASSET, carAssetForId, carRenderGeometryForId, type CarAsset } from "./carAssets.js";
import { safeHex } from "./LiveryPlate.js";
import { CountryBadge, VisualIcon } from "./VisualIcon.js";
import { subscribeFps } from "../app/fpsMeter.js";

export type MapCar = {
  id: string;
  label: string;
  player: boolean;
  delay: number;
  duration: number;
  progress?: number;
  livery?: TeamLivery;
  positionDelta?: number;
  positionDeltaKey?: number;
  emote?: string;
  emoteKey?: number;
  braking?: boolean;
  repeatCount?: number | "indefinite";
};

const CHEVRON_UP = "m6 15 6-6 6 6";
const CHEVRON_DOWN = "m6 9 6 6 6-6";

/**
 * Every one of these sits directly above what it folds, so the chevron points at that content:
 * down when it is hidden, up when it is showing. The panel's own anchoring is not what a reader
 * sees — only the list under the arrow is.
 */
export function MapStatsToggle({
  className = "map-plan-stats-toggle",
  collapseKey = "action_collapse_stats",
  expandKey = "action_expand_stats",
  expanded,
  onToggle
}: {
  className?: string;
  /** Two of these can share a map, so each says what it folds rather than all saying "stats". */
  collapseKey?: TranslationKey;
  expandKey?: TranslationKey;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
}) {
  const tt = useT();
  const label = tt(expanded ? collapseKey : expandKey);
  return (
    <button
      className={className}
      type="button"
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={() => onToggle(!expanded)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d={expanded ? CHEVRON_UP : CHEVRON_DOWN} />
      </svg>
    </button>
  );
}

export type MapTraitStats = {
  grip: number;
  overtaking: number;
  energy: number;
};

export type MapTraitImpact = { label: string; value: number };
export type MapTraitImpacts = Partial<Record<DecisionDeltaKey, MapTraitImpact[]>>;

const VIEW_WIDTH = 1000;
const VIEW_HEIGHT = 560;
const SAFE_AREA = {
  top: 115,
  right: 110,
  bottom: 80,
  left: 125
};
const TILE_SIZE = 256;
const FOCUS_ZOOM = 2.55;
const TRAFFIC_FOCUS_ZOOM = 3.45;
const CLOSE_FOCUS_ZOOM = FOCUS_ZOOM * 2;
const TRAFFIC_ENTER_DISTANCE = 44;
const TRAFFIC_EXIT_DISTANCE = 60;
const CLOSE_ENTER_DISTANCE = 2;
const CLOSE_EXIT_DISTANCE = 6;
const DRIFT_LOOKAHEAD = 0.012;
const HEADING_LOOKAHEAD = 0.006;
const DRIFT_GAIN = 1.35;
const MAX_DRIFT_ANGLE = 30;
const TIRE_MARK_MIN_DRIFT = 1.4;
const TIRE_MARK_LIFETIME = 1_450;
const TIRE_MARK_SAMPLE_DISTANCE = 0.45;
const TIRE_MARK_SEGMENTS = 18;
const TIRE_MARK_RESET_DISTANCE = 80;
const ROUTE_FIT_PADDING = 58;
/** The stage a desktop panel gives the map, and the width above which a stage counts as desktop. */
const PANEL_STAGE_HEIGHT = 650;
const WIDE_STAGE_WIDTH = 900;
const ROUTE_STROKES = {
  glow: 22,
  asphalt: 12,
  edge: 2.5,
  accent: 4
};
type CameraZoomMode = "normal" | "traffic" | "close";
type RoutePoint = { x: number; y: number };
type RoutePose = RoutePoint & { angle: number };
type RouteSegment = {
  from: RoutePoint;
  to: RoutePoint;
  length: number;
  angle: number;
  startDistance: number;
  endDistance: number;
};
type RouteGeometry = { segments: RouteSegment[]; total: number };
type TireMarkPoint = RoutePoint & { at: number };
type TireMarks = { left: TireMarkPoint[]; right: TireMarkPoint[] };
export type CircuitRouteAnalysis = {
  startLine: { x1: number; y1: number; x2: number; y2: number };
  startProgress: number;
  pitStop: RoutePose;
};

const routeGeometryCache = new WeakMap<RoutePoint[], RouteGeometry>();
let routeGeometryBuildCount = 0;

function projectLatLng(point: { lat: number; lng: number }, zoom: number) {
  const scale = TILE_SIZE * 2 ** zoom;
  const sin = Math.sin((point.lat * Math.PI) / 180);

  return {
    x: ((point.lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale
  };
}

function circuitScene(circuit: CityCircuit) {
  // Highest integer zoom where the route fits the padded viewbox.
  let zoom = 16;
  let projected = circuit.route.map((point) => projectLatLng(point, zoom));
  let bounds = boundsOf(projected);
  const safeWidth = VIEW_WIDTH - SAFE_AREA.left - SAFE_AREA.right;
  const safeHeight = VIEW_HEIGHT - SAFE_AREA.top - SAFE_AREA.bottom;

  while (zoom > 10 && (bounds.maxX - bounds.minX > safeWidth || bounds.maxY - bounds.minY > safeHeight)) {
    zoom -= 1;
    projected = circuit.route.map((point) => projectLatLng(point, zoom));
    bounds = boundsOf(projected);
  }

  const center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
  const safeCenter = {
    x: SAFE_AREA.left + safeWidth / 2,
    y: SAFE_AREA.top + safeHeight / 2
  };
  const originX = center.x - safeCenter.x;
  const originY = center.y - safeCenter.y;
  const points = projected.map((point) => ({ x: point.x - originX, y: point.y - originY }));

  const tiles = [];
  for (let x = Math.floor(originX / TILE_SIZE); x * TILE_SIZE < originX + VIEW_WIDTH; x += 1) {
    for (let y = Math.floor(originY / TILE_SIZE); y * TILE_SIZE < originY + VIEW_HEIGHT; y += 1) {
      tiles.push({ x, y, left: x * TILE_SIZE - originX, top: y * TILE_SIZE - originY });
    }
  }

  return {
    zoom,
    tiles,
    points,
    d: routePath(points)
  };
}

export function poseOnRoute(points: RoutePoint[], progress: number) {
  const point = pointOnRoute(points, progress);
  if (!point) return { x: VIEW_WIDTH / 2, y: VIEW_HEIGHT / 2, angle: 0 };
  const before = pointOnRoute(points, progress - HEADING_LOOKAHEAD);
  const after = pointOnRoute(points, progress + HEADING_LOOKAHEAD);
  const angle =
    before && after && Math.hypot(after.x - before.x, after.y - before.y) > 0.1
      ? Math.atan2(after.y - before.y, after.x - before.x) * 180 / Math.PI
      : point.angle;
  return { ...point, angle };
}

function pointOnRoute(points: RoutePoint[], progress: number): RoutePose {
  if (!points.length) return { x: VIEW_WIDTH / 2, y: VIEW_HEIGHT / 2, angle: 0 };
  const { segments, total } = getRouteGeometry(points);
  const distance = (((progress % 1) + 1) % 1) * (total || 1);
  // Segments carry cumulative distances, so the one holding this distance is a bisection away.
  // Walking them was O(n) per lookup on routes of up to 577 points, called dozens of times a frame.
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (segments[mid]!.endDistance < distance) low = mid + 1;
    else high = mid;
  }
  const segment = segments[low];
  if (!segment) return { ...points[0]!, angle: 0 };
  const ratio = segment.length ? (distance - segment.startDistance) / segment.length : 0;
  return {
    x: segment.from.x + (segment.to.x - segment.from.x) * ratio,
    y: segment.from.y + (segment.to.y - segment.from.y) * ratio,
    angle: segment.angle * 180 / Math.PI
  };
}

function routeLength(points: RoutePoint[]) {
  return getRouteGeometry(points).total;
}

export function routeSegments(points: RoutePoint[]): RouteSegment[] {
  return getRouteGeometry(points).segments;
}

function getRouteGeometry(points: RoutePoint[]): RouteGeometry {
  const cached = routeGeometryCache.get(points);
  if (cached) return cached;
  routeGeometryBuildCount += 1;
  const segments = buildRouteSegments(points);
  const geometry = { segments, total: segments.at(-1)?.endDistance ?? 0 };
  routeGeometryCache.set(points, geometry);
  return geometry;
}

function buildRouteSegments(points: RoutePoint[]): RouteSegment[] {
  let startDistance = 0;
  return points.slice(1).map((point, index) => {
    const from = points[index]!;
    const length = Math.hypot(point.x - from.x, point.y - from.y);
    const segment = {
      from,
      to: point,
      length,
      angle: Math.atan2(point.y - from.y, point.x - from.x),
      startDistance,
      endDistance: startDistance + length
    };
    startDistance += length;
    return segment;
  });
}

export function __resetRouteGeometryStatsForTest() {
  routeGeometryBuildCount = 0;
}

export function __routeGeometryBuildCountForTest() {
  return routeGeometryBuildCount;
}

function routeLineAt(pose: RoutePose) {
  const angle = (pose.angle * Math.PI) / 180 + Math.PI / 2;
  const halfLength = 10;
  const dx = Math.cos(angle) * halfLength;
  const dy = Math.sin(angle) * halfLength;

  return {
    x1: pose.x - dx,
    y1: pose.y - dy,
    x2: pose.x + dx,
    y2: pose.y + dy
  };
}

export function analyzeCircuitRoute(points: RoutePoint[], circuit: Pick<CityCircuit, "startProgress" | "pitLaneProgress">): CircuitRouteAnalysis {
  const lineProgress = circuit.startProgress;
  const pitProgress = progressFromStart(circuit.pitLaneProgress, circuit.startProgress);
  return {
    startLine: routeLineAt(poseOnRoute(points, lineProgress)),
    startProgress: lineProgress,
    pitStop: poseOnRoute(points, pitProgress)
  };
}

export function circuitDisplayLength(circuit: CityCircuit) {
  return routeLength(circuitScene(circuit).points);
}

export function circuitRouteAnalysis(circuit: CityCircuit) {
  return analyzeCircuitRoute(circuitScene(circuit).points, circuit);
}

export function angleDelta(from: number, to: number) {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

function progressFromStart(progress: number, startProgress: number) {
  return (((progress + startProgress) % 1) + 1) % 1;
}

export function driftAngle(points: Array<{ x: number; y: number }>, progress: number) {
  const before = poseOnRoute(points, progress - DRIFT_LOOKAHEAD).angle;
  const after = poseOnRoute(points, progress + DRIFT_LOOKAHEAD).angle;
  return Math.max(-MAX_DRIFT_ANGLE, Math.min(MAX_DRIFT_ANGLE, angleDelta(before, after) * DRIFT_GAIN));
}

function boundsOf(points: Array<{ x: number; y: number }>) {
  return {
    minX: Math.min(...points.map((p) => p.x)),
    maxX: Math.max(...points.map((p) => p.x)),
    minY: Math.min(...points.map((p) => p.y)),
    maxY: Math.max(...points.map((p) => p.y))
  };
}

function routePath(points: Array<{ x: number; y: number }>) {
  return points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
}

export function routeFitTransform(points: RoutePoint[]) {
  const bounds = boundsOf(points);
  const width = bounds.maxX - bounds.minX || 1;
  const height = bounds.maxY - bounds.minY || 1;
  const scale = Math.min((VIEW_WIDTH - ROUTE_FIT_PADDING * 2) / width, (VIEW_HEIGHT - ROUTE_FIT_PADDING * 2) / height);
  const x = VIEW_WIDTH / 2 - ((bounds.minX + bounds.maxX) / 2) * scale;
  const y = VIEW_HEIGHT / 2 - ((bounds.minY + bounds.maxY) / 2) * scale;
  return { x, y, scale, value: `translate(${x} ${y}) scale(${scale})` };
}

/**
 * Circuit route polylines load lazily. Until the cache fills, circuit.route is empty — rendering the
 * inner map (which positions cars on the route) would divide by an empty polyline, so gate on it.
 *
 * The placeholder keeps the stage rather than replacing the whole map with a blank div: on a
 * full-page map screen the overlay carries the panels too — the race-day bar, the plan, the
 * standings, the buttons that move the Grand Prix on. Dropping it left the Stand empty but for the
 * header if that one chunk ever failed to arrive.
 */
export function CircuitMap(props: Parameters<typeof CircuitMapInner>[0]) {
  const status = useCircuitRoutesStatus();
  if (props.circuit.route.length === 0) {
    const { className, framed = true, weather, overlay } = props;
    return (
      <section className={mapSectionClassName(className, framed, weather)}>
        <div className="circuit-map-stage">
          {status === "failed" ? <MapRoutesUnavailable /> : null}
          {overlay}
        </div>
      </section>
    );
  }
  return <CircuitMapInner {...props} />;
}

/**
 * A failed chunk cannot be re-imported — the browser records the specifier as errored — so a reload
 * is genuinely the only way back. Saying so beats a map that is silently, permanently blank.
 */
function MapRoutesUnavailable() {
  const tt = useT();
  return (
    <p className="map-routes-unavailable" role="status">
      <span>{tt("map_routes_unavailable")}</span>
      <button type="button" className="map-plan-edit-button" onClick={() => window.location.reload()}>
        {tt("action_reload")}
      </button>
    </p>
  );
}

function mapSectionClassName(className: string | undefined, framed: boolean, weather: Weather | undefined) {
  return `${framed ? "circuit-map" : "circuit-map circuit-map-unframed"}${className ? ` ${className}` : ""}${weather ? ` circuit-weather-${weather}` : ""}`;
}

function CircuitMapInner({
  circuit,
  cars = [],
  svgRef,
  overlay,
  camera,
  carProgressRef,
  className,
  showHeading = true,
  framed = true,
  showTraits = true,
  weather,
  onCarClick,
  reduceMotion = prefersReducedMotion(),
  tireTrails = true
}: {
  circuit: CityCircuit;
  cars?: MapCar[];
  svgRef?: Ref<SVGSVGElement>;
  overlay?: React.ReactNode;
  camera?: {
    enabled: boolean;
    car: MapCar | undefined;
    timeRef?: React.RefObject<number>;
    zoom?: number;
  };
  carProgressRef?: RefObject<Record<string, number>>;
  className?: string;
  showHeading?: boolean;
  framed?: boolean;
  showTraits?: boolean;
  weather?: Weather;
  onCarClick?: (car: MapCar) => void;
  reduceMotion?: boolean;
  tireTrails?: boolean;
}) {
  const tt = useT();
  const [mapInfoExpanded, setMapInfoExpanded] = useMapInfoExpanded();
  const { zoom, tiles, points, d } = useMemo(() => circuitScene(circuit), [circuit]);
  const cameraRef = useRef<SVGGElement>(null);
  const mapId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const routeRef = useRef<SVGPathElement>(null);
  const carsRef = useRef(cars);
  const pointsRef = useRef(points);
  const clockRef = useRef(0);
  const zoomRef = useRef(FOCUS_ZOOM);
  const zoomModeRef = useRef<CameraZoomMode>("normal");
  const stageRef = useRef<HTMLDivElement>(null);
  const tireMarksRef = useRef(new Map<string, TireMarks>());
  // The car loop and the camera loop ask for the same poses every frame. poseOnRoute is pure in
  // (points, progress), so one memo serves both without any frame ordering to get right.
  const poseMemo = useRef({ points: points as RoutePoint[], poses: new Map<string, RoutePose>() });
  const focusEnabled = Boolean(camera?.enabled && camera.car);
  const carScaleRef = useRef(1);
  const [carScale, setCarScale] = useState(1);
  carScaleRef.current = carScale;
  const markerScale = (focusEnabled ? 1 / FOCUS_ZOOM : 0.62) * carScale;
  const hasCars = cars.length > 0;
  // Same condition the animation loop below bails on: when it does not run, React owns positions.
  const animatesCars = hasCars && (!reduceMotion || Boolean(carProgressRef));
  const routeAnalysis = useMemo(() => analyzeCircuitRoute(points, circuit), [circuit, points]);
  const mapFit = useMemo(() => routeFitTransform(points), [points]);
  const activeMapFit = focusEnabled ? null : mapFit;
  const mapTransform = activeMapFit?.value;
  const routeDecorScale = Math.max(1, activeMapFit?.scale ?? 1);
  const routeDecorStyle = useMemo(() => ({
    "--route-glow-width": `${ROUTE_STROKES.glow / routeDecorScale}`,
    "--route-asphalt-width": `${ROUTE_STROKES.asphalt / routeDecorScale}`,
    "--route-edge-width": `${ROUTE_STROKES.edge / routeDecorScale}`,
    "--route-accent-width": `${ROUTE_STROKES.accent / routeDecorScale}`
  }) as CSSProperties, [routeDecorScale]);
  const renderPoints = points;
  const renderD = d;
  const displayWeather = weather ?? circuit.likelyWeather;
  const sortedCars = useMemo(() => [...cars].sort((a, b) => Number(a.player) - Number(b.player)), [cars]);
  const carDomKey = sortedCars.map((car) => car.id).join("|");
  // A small field can afford trails behind everyone, on any map: three cars leave three sets of
  // marks, which is what the chrono map has always looked like. A full grid keeps them for the cars
  // being watched.
  const smallField = cars.length > 0 && cars.length < 4;
  const showTrails = tireTrails || smallField;
  const trailCars = useMemo(
    () => (showTrails ? sortedCars.filter((car) => smallField || car.player || car.id === camera?.car?.id) : []),
    [camera?.car?.id, showTrails, smallField, sortedCars]
  );
  const trailCarDomKey = trailCars.map((car) => car.id).join("|");
  const trailCarIds = useMemo(() => new Set(trailCarDomKey.split("|").filter(Boolean)), [trailCarDomKey]);
  const tileLayer = useMemo(() => tiles.map((tile) => (
    <g key={`${tile.x}-${tile.y}`} className="circuit-map-tile-layer">
      <rect className="circuit-map-tile-placeholder" x={tile.left} y={tile.top} width={TILE_SIZE} height={TILE_SIZE} />
      <image
        className="circuit-map-tile"
        href={`https://basemaps.cartocdn.com/dark_nolabels/${zoom}/${tile.x}/${tile.y}.png?key=${import.meta.env.VITE_CARTO_KEY ?? ""}`}
        x={tile.left}
        y={tile.top}
        width={TILE_SIZE}
        height={TILE_SIZE}
      />
    </g>
  )), [tiles, zoom]);
  const routeLayer = useMemo(() => (
    <>
      <path ref={routeRef} className={hasCars ? "circuit-route-glow replay-muted-glow" : "circuit-route-glow"} d={renderD} />
      <path className={hasCars ? "circuit-route-asphalt replay-muted-asphalt" : "circuit-route-asphalt"} d={renderD} />
      <path className={hasCars ? "circuit-route-edge replay-muted-route" : "circuit-route-edge"} d={renderD} />
      <path className={hasCars ? "circuit-route-accent replay-muted-route" : "circuit-route-accent"} d={renderD} />
      <g className="circuit-pit-stop" transform={`translate(${routeAnalysis.pitStop.x} ${routeAnalysis.pitStop.y})`}>
        <circle r="9" />
        <text textAnchor="middle" dominantBaseline="central">
          P
        </text>
      </g>
      {hasCars ? (
        <line className="circuit-start-line" x1={routeAnalysis.startLine.x1} y1={routeAnalysis.startLine.y1} x2={routeAnalysis.startLine.x2} y2={routeAnalysis.startLine.y2} />
      ) : (
        <line className="circuit-start-line circuit-start-preview" x1={routeAnalysis.startLine.x1} y1={routeAnalysis.startLine.y1} x2={routeAnalysis.startLine.x2} y2={routeAnalysis.startLine.y2} />
      )}
    </>
  ), [hasCars, renderD, routeAnalysis]);
  carsRef.current = cars;
  pointsRef.current = renderPoints;
  const memoizedPose = useCallback((routePoints: RoutePoint[], progress: number) => {
    const memo = poseMemo.current;
    if (memo.points !== routePoints) {
      memo.points = routePoints;
      memo.poses.clear();
    }
    const key = progress.toFixed(6);
    const cached = memo.poses.get(key);
    if (cached) return cached;
    const pose = poseOnRoute(routePoints, progress);
    // Progress keys are floats, so the map would grow forever on a long replay.
    if (memo.poses.size > 512) memo.poses.clear();
    memo.poses.set(key, pose);
    return pose;
  }, []);
  const memoizedDrift = useCallback((routePoints: RoutePoint[], progress: number) => {
    const before = memoizedPose(routePoints, progress - DRIFT_LOOKAHEAD).angle;
    const after = memoizedPose(routePoints, progress + DRIFT_LOOKAHEAD).angle;
    return Math.max(-MAX_DRIFT_ANGLE, Math.min(MAX_DRIFT_ANGLE, angleDelta(before, after) * DRIFT_GAIN));
  }, [memoizedPose]);
  const handleCarClick = useCallback((event: MouseEvent<SVGSVGElement>) => {
    if (!onCarClick) return;
    const group = (event.target as Element).closest<SVGGElement>(".map-car[data-car-id]");
    const car = group?.dataset.carId ? carsRef.current.find((candidate) => candidate.id === group.dataset.carId) : undefined;
    if (car) onCarClick(car);
  }, [onCarClick]);

  // Cars are drawn in viewBox units, so a stage covering the whole page draws them about 40% bigger
  // than a panel does. Past the desktop panel size they scale back to the size they have there; a
  // phone-width stage is left alone, since that layout shipped that way.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const scale = rect.width >= WIDE_STAGE_WIDTH && rect.height > PANEL_STAGE_HEIGHT ? PANEL_STAGE_HEIGHT / rect.height : 1;
      setCarScale(Math.round(scale * 1000) / 1000);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const cameraGroup = cameraRef.current;
    if (!cameraGroup || !hasCars || (reduceMotion && !carProgressRef)) return;
    const lastTransforms = new Map<string, string>();
    const carNodes = Array.from(cameraGroup.querySelectorAll<SVGGElement>(".map-car"));
    const carGroups = new Map(carNodes.map((group) => [group.dataset.carId, group]));
    const carSprites = new Map(carNodes.map((group) => [group.dataset.carId, group.querySelector<SVGGElement>(".map-car-sprite")]));
    const rearLights = new Map(carNodes.map((group) => [group.dataset.carId, Array.from(group.querySelectorAll<SVGGElement>(".map-car-rear-light"))]));
    const trailSegments = new Map(Array.from(cameraGroup.querySelectorAll<SVGPathElement>(".map-car-trail")).map((path) => [`${path.dataset.carId}:${path.dataset.wheel}:${path.dataset.segment}`, path]));
    const tireMarks = tireMarksRef.current;
    const startedAt = performance.now();
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      const clock = (now - startedAt) / 1000;
      for (const car of carsRef.current) {
        const ambientProgress = ambientCarProgress(car, clock, circuit.laps, circuit.speedProfile);
        const progress = carProgressRef?.current[car.id] ?? car.progress ?? ambientProgress;
        if (progress === undefined) continue;
        const stagedProgress = progressFromStart(progress, routeAnalysis.startProgress);
        const pose = memoizedPose(pointsRef.current, stagedProgress);
        const drift = memoizedDrift(pointsRef.current, stagedProgress);
        const transform = `translate(${pose.x} ${pose.y})`;
        const group = carGroups.get(car.id);
        if (group && lastTransforms.get(car.id) !== transform) {
          group.setAttribute("transform", transform);
          lastTransforms.set(car.id, transform);
        }
        const bodyAngle = pose.angle + drift;
        carSprites.get(car.id)?.setAttribute("transform", `rotate(${bodyAngle})`);
        rearLights.get(car.id)?.forEach((light) => {
          light.setAttribute("class", (car.braking ?? brakingAtProgress(progress, circuit.speedProfile)) ? "map-car-rear-light braking" : "map-car-rear-light");
        });

        if (!trailCarIds.has(car.id)) continue;
        const geometry = carRenderGeometryForId(car.livery?.carAssetId);
        const scale = focusEnabled ? carScaleRef.current / zoomRef.current : markerScale;
        const radians = bodyAngle * Math.PI / 180;
        const wheelPoints = geometry.rearWheels.map(([x, y]) => ({
          x: pose.x + (x * Math.cos(radians) - y * Math.sin(radians)) * scale,
          y: pose.y + (x * Math.sin(radians) + y * Math.cos(radians)) * scale
        }));
        const marks = tireMarks.get(car.id) ?? { left: [], right: [] };
        tireMarks.set(car.id, marks);
        for (const [index, side] of (["left", "right"] as const).entries()) {
          marks[side] = marks[side].filter((point) => now - point.at <= TIRE_MARK_LIFETIME);
          const wheel = wheelPoints[index]!;
          const previous = marks[side].at(-1);
          const distance = previous ? Math.hypot(wheel.x - previous.x, wheel.y - previous.y) : 0;
          if (previous && distance > TIRE_MARK_RESET_DISTANCE) marks[side] = [];
          if (Math.abs(drift) >= TIRE_MARK_MIN_DRIFT && (!previous || distance >= TIRE_MARK_SAMPLE_DISTANCE)) {
            marks[side].push({ ...wheel, at: now });
          }
          const points = marks[side];
          const start = Math.max(0, points.length - TIRE_MARK_SEGMENTS - 1);
          for (let segmentIndex = 0; segmentIndex < TIRE_MARK_SEGMENTS; segmentIndex += 1) {
            const from = points[start + segmentIndex];
            const to = points[start + segmentIndex + 1];
            const segmentPath = trailSegments.get(`${car.id}:${side}:${segmentIndex}`);
            if (!from || !to) {
              segmentPath?.setAttribute("d", "");
              segmentPath?.setAttribute("opacity", "0");
              continue;
            }
            const age = now - (from.at + to.at) / 2;
            const opacity = Math.max(0, Math.min(1, (TIRE_MARK_LIFETIME - age) / TIRE_MARK_LIFETIME));
            segmentPath?.setAttribute("d", routePath([from, to]));
            segmentPath?.setAttribute("opacity", String(opacity * opacity));
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      tireMarks.clear();
    };
  }, [carDomKey, carProgressRef, circuit.laps, circuit.speedProfile, focusEnabled, hasCars, markerScale, memoizedDrift, memoizedPose, reduceMotion, routeAnalysis.startProgress, trailCarDomKey, trailCarIds]);

  useEffect(() => {
    const cameraGroup = cameraRef.current;
    const route = routeRef.current;
    const carId = camera?.car?.id;
    if (!cameraGroup || !route || !camera?.enabled || !carId || !route.getTotalLength) {
      cameraGroup?.removeAttribute("transform");
      zoomRef.current = FOCUS_ZOOM;
      zoomModeRef.current = "normal";
      return;
    }

    const length = route.getTotalLength();
    const markers = Array.from(cameraGroup.querySelectorAll<SVGGElement>(".map-car-marker"));
    const focusX = VIEW_WIDTH / 2;
    const focusY = VIEW_HEIGHT / 2;
    const startedAt = performance.now();
    let lastMarkerScale = Number.NaN;
    let frame = 0;
    const tick = () => {
      const car = carsRef.current.find((candidate) => candidate.id === carId);
      if (!car) return;
      clockRef.current = camera.timeRef?.current ?? (performance.now() - startedAt) / 1000;
      // Center on the same continuous progress the sprite is drawn from (carProgressRef, updated
      // every frame) rather than the React-stepped car.progress; otherwise the camera pans in
      // discrete jumps that the focus zoom magnifies into a micro-teleport while the sprite glides.
      const liveProgress = carProgressRef?.current[carId];
      const ambientProgress = ambientCarProgress(car, clockRef.current, circuit.laps, circuit.speedProfile);
      const usesTrace = liveProgress !== undefined || car.progress !== undefined;
      const progress = liveProgress ?? car.progress ?? ambientProgress;
      const stagedProgress = progressFromStart(progress, routeAnalysis.startProgress);
      const point = usesTrace ? memoizedPose(pointsRef.current, stagedProgress) : route.getPointAtLength(length * stagedProgress);
      let nearestCarDistance = Number.POSITIVE_INFINITY;
      // A small field is never apart: in a two-car duel the rival is permanently "in traffic", so
      // the adaptive zoom stopped dramatising anything and just pumped between 1.5x and 5x all race.
      if (!smallField) {
        for (const other of carsRef.current) {
          const otherProgress = carProgressRef?.current[other.id] ?? other.progress;
          if (other.id === car.id || otherProgress === undefined) continue;
          const otherPoint = memoizedPose(pointsRef.current, progressFromStart(otherProgress, routeAnalysis.startProgress));
          nearestCarDistance = Math.min(nearestCarDistance, Math.hypot(otherPoint.x - point.x, otherPoint.y - point.y));
        }
      }
      if (zoomModeRef.current === "close") {
        if (nearestCarDistance > CLOSE_EXIT_DISTANCE) zoomModeRef.current = nearestCarDistance < TRAFFIC_EXIT_DISTANCE ? "traffic" : "normal";
      } else if (zoomModeRef.current === "traffic") {
        if (nearestCarDistance < CLOSE_ENTER_DISTANCE) zoomModeRef.current = "close";
        else if (nearestCarDistance > TRAFFIC_EXIT_DISTANCE) zoomModeRef.current = "normal";
      } else if (nearestCarDistance < CLOSE_ENTER_DISTANCE) {
        zoomModeRef.current = "close";
      } else if (nearestCarDistance < TRAFFIC_ENTER_DISTANCE) {
        zoomModeRef.current = "traffic";
      }
      const baseZoom = camera.zoom ?? FOCUS_ZOOM;
      const targetZoom = zoomModeRef.current === "close" ? Math.max(CLOSE_FOCUS_ZOOM, baseZoom) : zoomModeRef.current === "traffic" ? Math.max(TRAFFIC_FOCUS_ZOOM, baseZoom) : baseZoom;
      zoomRef.current += (targetZoom - zoomRef.current) * 0.08;
      const markerScale = carScaleRef.current / zoomRef.current;
      if (Math.abs(markerScale - lastMarkerScale) >= 0.005) {
        markers.forEach((marker) => marker.setAttribute("transform", `scale(${markerScale})`));
        lastMarkerScale = markerScale;
      }
      cameraGroup.setAttribute("transform", `translate(${focusX} ${focusY}) scale(${zoomRef.current}) translate(${-point.x} ${-point.y})`);
      frame = requestAnimationFrame(tick);
    };
    tick();

    return () => {
      cancelAnimationFrame(frame);
      cameraGroup.removeAttribute("transform");
    };
  }, [camera?.enabled, camera?.car?.id, camera?.timeRef, camera?.zoom, carDomKey, carProgressRef, circuit.laps, circuit.speedProfile, memoizedPose, routeAnalysis.startProgress, smallField]);

  return (
    <section className={mapSectionClassName(className, framed, weather)} aria-label={tt("city_circuit_map")}>
      <div className="circuit-map-stage" ref={stageRef}>
        <svg ref={svgRef} viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true" onClick={onCarClick ? handleCarClick : undefined}>
          <g ref={cameraRef} className="circuit-camera">
            <g className="circuit-map-content" transform={mapTransform}>
              {tileLayer}
              <g className="circuit-route-layer" style={routeDecorStyle}>
                {routeLayer}
                <g className="map-car-trails">
                  {trailCars.flatMap((car) => (["left", "right"] as const).flatMap((wheel) => (
                    Array.from({ length: TIRE_MARK_SEGMENTS }, (_, segmentIndex) => (
                      <path key={`${car.id}-${wheel}-${segmentIndex}`} className="map-car-trail" data-car-id={car.id} data-wheel={wheel} data-segment={segmentIndex} vectorEffect="non-scaling-stroke" />
                    ))
                  )))}
                </g>
                <MapCarLayer
                  cars={sortedCars}
                  points={renderPoints}
                  startProgress={routeAnalysis.startProgress}
                  markerScale={markerScale}
                  mapId={mapId}
                  clickable={Boolean(onCarClick)}
                  imperative={animatesCars}
                />
              </g>
            </g>
          </g>
        </svg>
        {/* Rain sits on the screen, not in the world: it is a sibling of the map rather than a layer
            inside it, so it never pans, rotates or zooms with the camera. */}
        <div className="map-rain" aria-hidden="true">
          {/* The wind turns this wrapper; the curtain inside falls straight down its own axis, so the
              loop stays seamless whatever angle the wind is holding. */}
          <div className="map-rain-curtain" />
        </div>
        <MapFpsReadout />
        <small className="map-attribution">© OSM · CARTO</small>
        {showHeading || showTraits ? (
          <div className="map-info-stack">
            {showHeading ? (
              <div className={mapInfoExpanded ? "map-status" : "map-status readouts-collapsed"}>
                <span className="circuit-city">
                  <CountryBadge country={circuit.country} /> {circuit.city}
                </span>
                <strong>{tt(circuit.layoutKey)}</strong>
                <small className="map-laps-readout">
                  <VisualIcon name="laps" />
                  {circuit.laps} {tt("unit_laps")}
                </small>
                <small className="map-distance-readout">
                  <VisualIcon name="distance" />
                  {circuitDistanceLabel(circuit)}
                </small>
                <small className="map-weather-readout">
                  <VisualIcon name={displayWeather} />
                  <span>{tt(`weather_${displayWeather}` as TranslationKey)}</span>
                </small>
                <MapStatsToggle className="map-status-toggle" collapseKey="action_collapse_readouts" expandKey="action_expand_readouts" expanded={mapInfoExpanded} onToggle={setMapInfoExpanded} />
              </div>
            ) : null}
            {showTraits ? <MapTraitsPanel traits={circuit.traits} /> : null}
          </div>
        ) : null}
        {overlay}
      </div>
    </section>
  );
}

type MapCarLayerProps = {
  cars: MapCar[];
  points: RoutePoint[];
  startProgress: number;
  markerScale: number;
  mapId: string;
  clickable: boolean;
  /** True while the rAF loop writes every car transform, which makes React's own positions dead weight. */
  imperative: boolean;
};

/**
 * The replay republishes state 10 times a second, which re-rendered this whole layer — masks,
 * gradients and sprites for every car — for positions the animation loop had already written
 * straight to the DOM. It now only re-renders when something React actually owns changes:
 * position label, livery, overtake badge, emote.
 */
const MapCarLayer = memo(function MapCarLayer({ cars, points, startProgress, markerScale, mapId, clickable }: MapCarLayerProps) {
  return (
    <>
      {/* SVG z-order is document order: render the player's car last so it always sits on top. */}
      {cars.map((car) => {
        const staged = car.progress === undefined ? null : progressFromStart(car.progress, startProgress);
        const pose = staged === null ? null : poseOnRoute(points, staged);
        const drift = staged === null ? 0 : driftAngle(points, staged);
        const asset = carAssetForId(car.livery?.carAssetId);
        const carStyle = car.livery
          ? ({ "--car-primary": safeHex(car.livery.primary, "#38bdf8"), "--car-secondary": safeHex(car.livery.secondary, "#16c784") } as CSSProperties & Record<string, string>)
          : undefined;
        return (
          <g
            key={car.id}
            data-car-id={car.id}
            className={`${car.player ? "map-car player" : "map-car"}${clickable ? " focus-target" : ""}`}
            style={carStyle}
            transform={pose ? `translate(${pose.x} ${pose.y})` : undefined}
          >
            <g className="map-car-marker" transform={`scale(${markerScale})`}>
              <MapCarSprite asset={asset} braking={car.braking} maskId={`car-sprite-mask-${mapId}-${svgIdPart(car.id)}`} transform={pose ? `rotate(${pose.angle + drift})` : undefined} />
              <text textAnchor="middle" dominantBaseline="central">
                {car.label}
              </text>
              {car.positionDelta ? (
                <text
                  key={`${car.id}-${car.positionDeltaKey}`}
                  className={car.positionDelta > 0 ? "map-car-delta gain" : "map-car-delta loss"}
                  x="24"
                  y="-16"
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {car.positionDelta > 0 ? `+${car.positionDelta}` : car.positionDelta}
                </text>
              ) : null}
              {car.emote ? (
                <image
                  key={`${car.id}-emote-${car.emoteKey}`}
                  className="map-car-emote"
                  href={`/assets/crl/emotes/${car.emote}.webp`}
                  x="-22"
                  y="-62"
                  width="44"
                  height="44"
                />
              ) : null}
            </g>
          </g>
        );
      })}
    </>
  );
}, sameCarLayer);

function sameCarLayer(previous: MapCarLayerProps, next: MapCarLayerProps) {
  if (
    previous.points !== next.points ||
    previous.startProgress !== next.startProgress ||
    previous.markerScale !== next.markerScale ||
    previous.mapId !== next.mapId ||
    previous.clickable !== next.clickable ||
    previous.imperative !== next.imperative ||
    previous.cars.length !== next.cars.length
  ) return false;
  return previous.cars.every((car, index) => {
    const other = next.cars[index]!;
    return (
      car.id === other.id &&
      car.label === other.label &&
      car.player === other.player &&
      car.livery === other.livery &&
      car.positionDelta === other.positionDelta &&
      car.positionDeltaKey === other.positionDeltaKey &&
      car.emote === other.emote &&
      car.emoteKey === other.emoteKey &&
      // Progress and braking are written to the DOM every frame by the animation loop; when it is
      // not running, React owns them and a change has to re-render.
      (next.imperative || (car.progress === other.progress && car.braking === other.braking))
    );
  });
}

export function __ambientCarProgressForTest(car: Pick<MapCar, "delay" | "duration" | "repeatCount">, clock: number, laps: number, speedProfile: TrackSpeedProfile = []) {
  return ambientCarProgress(car, clock, laps, speedProfile);
}

function ambientCarProgress(car: Pick<MapCar, "delay" | "duration" | "repeatCount">, clock: number, laps: number, speedProfile: TrackSpeedProfile = []) {
  const elapsed = Math.max(0, clock - car.delay);
  const repeatLimit = typeof car.repeatCount === "number" ? car.repeatCount : laps;
  const lapProgress = car.repeatCount !== "indefinite" && clock >= car.delay + car.duration * repeatLimit ? 1 : (elapsed % Math.max(0.001, car.duration)) / Math.max(0.001, car.duration);
  return applyTrackSpeedProfile(lapProgress, speedProfile);
}

function brakingAtProgress(progress: number, speedProfile: TrackSpeedProfile = []) {
  const lapProgress = (((progress % 1) + 1) % 1);
  return speedProfile.some((span) => span.kind === "braking" && (span.startProgress <= span.endProgress
    ? lapProgress >= span.startProgress && lapProgress <= span.endProgress
    : lapProgress >= span.startProgress || lapProgress <= span.endProgress));
}

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function svgIdPart(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function MapCarSprite({ asset = DEFAULT_CAR_ASSET, braking = false, maskId, transform }: { asset?: CarAsset; braking?: boolean; maskId: string; transform?: string }) {
  const geometry = carRenderGeometryForId(asset.id);
  const { image, bounds } = geometry;

  return (
    <g className="map-car-sprite" transform={transform}>
      <defs>
        <mask id={maskId} className="map-car-tint-mask">
          <g transform={`rotate(${image.rotation})`}>
            <image href={asset.top} x={image.x} y={image.y} width={image.width} height={image.height} />
          </g>
        </mask>
        <linearGradient id={`${maskId}-livery`} x1={bounds.x} y1="0" x2={bounds.x + bounds.width} y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="18%" className="map-car-livery-start" />
          <stop offset="62%" className="map-car-livery-mid" />
          <stop offset="100%" className="map-car-livery-end" />
        </linearGradient>
        {geometry.frontLights.map(([x, y], index) => (
          <linearGradient key={index} id={`${maskId}-headlight-${index}`} x1={x} y1={y} x2={x + 28 * geometry.headlightBeam} y2={y} gradientUnits="userSpaceOnUse">
            <stop offset="0" className="map-car-headlight-start" />
            <stop offset="1" className="map-car-headlight-end" />
          </linearGradient>
        ))}
        {geometry.rearLights.map(([x, y], index) => (
          <linearGradient key={index} id={`${maskId}-rear-light-${index}`} x1={x} y1={y} x2={x - 7} y2={y} gradientUnits="userSpaceOnUse">
            <stop offset="0" className="map-car-rear-light-start" />
            <stop offset="1" className="map-car-rear-light-end" />
          </linearGradient>
        ))}
      </defs>
      <rect className="map-car-stroke" x={bounds.x} y={bounds.y} width={bounds.width} height={bounds.height} mask={`url(#${maskId})`} />
      <g transform={`rotate(${image.rotation})`}>
        <image className="map-car-detail" href={asset.top} x={image.x} y={image.y} width={image.width} height={image.height} />
      </g>
      <rect className="map-car-tint" x={bounds.x} y={bounds.y} width={bounds.width} height={bounds.height} mask={`url(#${maskId})`} fill={`url(#${maskId}-livery)`} />
      {/* The beam strength rides a custom property so each screen keeps its own base brightness. */}
      {geometry.frontLights.map(([x, y], index) => (
        <g key={index} className="map-car-headlight" style={{ "--beam": geometry.headlightBeam } as CSSProperties}>
          <path
            d={`M${x} ${y} L${x + 24 * geometry.headlightBeam} ${y - 5 * geometry.headlightBeam} L${x + 24 * geometry.headlightBeam} ${y + 5 * geometry.headlightBeam} Z`}
            fill={`url(#${maskId}-headlight-${index})`}
          />
          <circle cx={x} cy={y} r={1.2 * geometry.headlightBeam} />
        </g>
      ))}
      {geometry.rearLights.map(([x, y], index) => (
        <g key={index} className={braking ? "map-car-rear-light braking" : "map-car-rear-light"}>
          <path d={`M${x} ${y} L${x - 7} ${y - 1.7} L${x - 7} ${y + 1.7} Z`} fill={`url(#${maskId}-rear-light-${index})`} />
          <circle cx={x} cy={y} r="0.9" />
        </g>
      ))}
    </g>
  );
}

/** Every map shows it, in the same corner: written by ref, so the reading never re-renders a map. */
function MapFpsReadout() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => subscribeFps((fps) => {
    if (ref.current) ref.current.textContent = `${fps} FPS`;
  }), []);
  return <small ref={ref} className="map-fps-readout">— FPS</small>;
}

export function MapTraitsPanel({ traits, impacts = {} }: { traits: MapTraitStats; impacts?: MapTraitImpacts }) {
  const tt = useT();
  const engineRows: Array<{ key: DecisionDeltaKey; label: TranslationKey; hint: TranslationKey }> = [
    { key: "pace", label: "engine_stat_pace", hint: "engine_stat_pace_hint" },
    { key: "control", label: "engine_stat_control", hint: "engine_stat_control_hint" },
    { key: "reliability", label: "engine_stat_reliability", hint: "engine_stat_reliability_hint" },
    { key: "weatherReadiness", label: "engine_stat_weather", hint: "engine_stat_weather_hint" },
    { key: "aggression", label: "engine_stat_aggression", hint: "engine_stat_aggression_hint" }
  ];
  const circuitRows: Array<{ key: keyof MapTraitStats; label: TranslationKey; hint: TranslationKey }> = [
    { key: "grip", label: "circuit_grip", hint: "circuit_grip_hint" },
    { key: "overtaking", label: "circuit_overtaking", hint: "circuit_overtaking_hint" },
    { key: "energy", label: "circuit_energy", hint: "circuit_energy_hint" }
  ];
  const hasPlanImpacts = Object.values(impacts).some((items) => items?.length);
  const rows = hasPlanImpacts ? engineRows : circuitRows;

  return (
    <div className={hasPlanImpacts ? "map-traits-panel engine-stats" : "map-traits-panel"}>
      {rows.map((row) => {
        const rowImpacts: MapTraitImpact[] = hasPlanImpacts ? impacts[row.key as DecisionDeltaKey] ?? [] : [];
        const impactValue = rowImpacts.reduce((total, impact) => total + impact.value, 0);
        const impactLabel = impactValue > 0 ? `+${impactValue}` : impactValue < 0 ? `${impactValue}` : "±0";
        const value = hasPlanImpacts ? 50 + impactValue : traits[row.key as keyof MapTraitStats];
        return (
          <span key={row.key} className={`map-trait-${row.key}`} title={[tt(row.hint), ...rowImpacts.map((impact) => `${impact.value > 0 ? "+" : ""}${impact.value} ${impact.label}`)].join("\n")}>
            <i aria-hidden="true">
              {hasPlanImpacts ? tt(row.label).charAt(0) : <VisualIcon name={row.key as keyof MapTraitStats} />}
            </i>
            <strong className="map-trait-value" style={{ "--trait-value": `${value}%` } as CSSProperties & Record<string, string>}>
              <span>{value}</span>
            </strong>
            <span className="trait-label">{tt(row.label)}</span>
            {hasPlanImpacts ? <em className={impactValue > 0 ? "bonus" : impactValue < 0 ? "weakness" : "neutral"}>{impactLabel}</em> : null}
          </span>
        );
      })}
    </div>
  );
}
