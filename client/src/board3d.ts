import {
  AmbientLight,
  BoxGeometry,
  CircleGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  ExtrudeGeometry,
  Fog,
  LatheGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Path,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  RingGeometry,
  Scene,
  Shape,
  ShapeGeometry,
  SRGBColorSpace,
  TextureLoader,
  type Texture,
  Vector2,
  WebGLRenderer,
  type BufferGeometry,
} from "three";
import { SQUARES } from "./display.js";
import type { BoardView } from "./display.js";
import type { BoardMarks, BoardRenderer, BoardRenderSource, BoardTarget } from "./renderer.js";
import type { EnvironmentDefinition } from "./environment.js";
import { planBoardAnimation, type BoardAnimation, type BoardSnapshot } from "./animation.js";

interface PieceGeometrySet {
  pawn: BufferGeometry;
  rook: BufferGeometry;
  bishop: BufferGeometry;
  queen: BufferGeometry;
  king: BufferGeometry;
  knight: BufferGeometry;
}

interface MarkerGeometries {
  selected: BufferGeometry;
  last: BufferGeometry;
  check: BufferGeometry;
  quiet: BufferGeometry;
  capture: BufferGeometry;
  focus: BufferGeometry;
}

interface MarkerMaterials {
  selected: MeshBasicMaterial;
  last: MeshBasicMaterial;
  check: MeshBasicMaterial;
  quiet: MeshBasicMaterial;
  capture: MeshBasicMaterial;
  focus: MeshBasicMaterial;
}

const DEFAULT_POLAR = 0.78;
const DEFAULT_DISTANCE = 12.3;
const MIN_POLAR = 0.35;
const MAX_POLAR = 1.15;
const MIN_DISTANCE = 9;
const MAX_DISTANCE = 17;
const DRAG_THRESHOLD = 5;
const ANIMATION_MS = 260;

/** A WebGL board layered over the existing DOM squares and labels. */
export class Board3D implements BoardRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly dom: BoardView;
  private readonly onSquare: (name: string) => void;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly renderer: WebGLRenderer;
  private readonly raycaster = new Raycaster();
  private readonly tiles: Mesh[] = [];
  private readonly pickables: Mesh[] = [];
  private readonly pieces = new Map<string, Mesh>();
  private readonly geometries: PieceGeometrySet;
  private readonly tileGeometry: BoxGeometry;
  private readonly tileMaterials = new Map<string, MeshStandardMaterial>();
  private readonly boardGeometry: BoxGeometry;
  private readonly boardMaterial: MeshStandardMaterial;
  private readonly materials = new Map<string, MeshStandardMaterial>();
  private readonly markerGeometries: MarkerGeometries;
  private readonly markerMaterials: MarkerMaterials;
  private readonly markerMaps: Map<string, Mesh>[];
  private readonly selectedMarkers = new Map<string, Mesh>();
  private readonly lastMarkers = new Map<string, Mesh>();
  private readonly checkMarkers = new Map<string, Mesh>();
  private readonly quietMarkers = new Map<string, Mesh>();
  private readonly captureMarkers = new Map<string, Mesh>();
  private readonly focusMarkers = new Map<string, Mesh>();
  private environment: EnvironmentDefinition;
  private backgroundTexture: Texture | null = null;
  private backgroundUrl: string | null = null;
  private backgroundRequest = 0;
  private flipped = false;
  private board: BoardSnapshot = {};
  private previousBoard: BoardSnapshot | null = null;
  private animation: BoardAnimation | null = null;
  private animationFrame = 0;
  private animationStarted = 0;
  private reducedMotion = false;
  private targets: BoardTarget[] = [];
  private marks: BoardMarks = { selected: null, lastMove: null, checkSquare: null };
  private showDots = false;
  private lit: Set<string> | null = null;
  private focusName: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private focusObserver: MutationObserver | null = null;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private baseAzimuth = 0;
  private orbitAzimuth = 0;
  private orbitPolar = DEFAULT_POLAR;
  private orbitDistance = DEFAULT_DISTANCE;
  private pointer: { id: number; x: number; y: number; lastX: number; lastY: number } | null = null;
  private dragged = false;
  private renderFrame = 0;
  private ambientFrame = 0;
  private ambient = false;
  private ambientAllowed = false;
  private contextLost = false;
  private disposed = false;
  private readonly onContextLost: (message: string) => void;

  constructor(
    canvas: HTMLCanvasElement,
    dom: BoardView,
    environment: EnvironmentDefinition,
    onSquare: (name: string) => void,
    onContextLost: (message: string) => void,
  ) {
    this.canvas = canvas;
    this.dom = dom;
    this.environment = environment;
    this.onSquare = onSquare;
    this.onContextLost = onContextLost;
    this.camera = new PerspectiveCamera(42, 1, 0.1, 100);
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = "srgb";
    this.geometries = makePieceGeometries();
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.markerGeometries = makeMarkerGeometries();
    this.markerMaterials = makeMarkerMaterials(environment);
    this.markerMaps = [
      this.selectedMarkers,
      this.lastMarkers,
      this.checkMarkers,
      this.quietMarkers,
      this.captureMarkers,
      this.focusMarkers,
    ];
    this.tileGeometry = new BoxGeometry(0.96, 0.08, 0.96);
    this.boardGeometry = new BoxGeometry(8.35, 0.28, 8.35);
    this.boardMaterial = new MeshStandardMaterial({ roughness: 0.72 });
    this.buildScene();
    this.setEnvironment(environment);
    this.resize();
    this.canvas.style.touchAction = "none";
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    document.addEventListener("visibilitychange", this.handleVisibility);
    const board = document.getElementById("board");
    if (board) {
      this.focusObserver = new MutationObserver(() => this.syncFocus());
      this.focusObserver.observe(board, { attributes: true, attributeFilter: ["data-focus"], subtree: true });
      this.syncFocus();
    }
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(canvas.parentElement ?? canvas);
    }
  }

  setEnvironment(environment: EnvironmentDefinition): void {
    // Rebuilding materials must not leave an old-board pawn in the meshes while
    // an animation is still running. An environment change is an explicit visual
    // reset, so finish the move on the new board instead of animating stale meshes.
    if (this.animation !== null) {
      this.cancelAnimation();
      this.previousBoard = null;
    }
    this.environment = environment;
    document.body.dataset.environment = environment.id;
    this.scene.background = this.backgroundTexture ?? new Color(environment.background);
    this.scene.fog = this.backgroundTexture === null ? new Fog(environment.fog, 12, 28) : null;
    this.boardMaterial.color.set(environment.ground);
    this.markerMaterials.selected.color.set(environment.accent);
    this.markerMaterials.focus.color.set(environment.id === "model" ? "#141e28" : "#ffffff");
    for (const [key, material] of this.materials) {
      material.color.set(key.endsWith("-white") ? environment.whitePiece : environment.blackPiece);
    }
    this.paintTiles();
    this.paintPieces();
    this.paintMarkers();
    this.requestRender();
  }

  /** Load the scene selected by the current table name. */
  setBackgroundUrl(url: string | null): void {
    if (url === this.backgroundUrl) return;
    this.backgroundUrl = url;
    this.loadBackground();
  }

  private loadBackground(): void {
    const request = ++this.backgroundRequest;
    this.backgroundTexture?.dispose();
    this.backgroundTexture = null;
    this.scene.background = new Color(this.environment.background);
    this.scene.fog = new Fog(this.environment.fog, 12, 28);
    if (this.backgroundUrl === null) {
      this.requestRender();
      return;
    }
    new TextureLoader().load(this.backgroundUrl, (texture) => {
      if (this.disposed || request !== this.backgroundRequest) {
        texture.dispose();
        return;
      }
      texture.colorSpace = SRGBColorSpace;
      this.backgroundTexture = texture;
      this.scene.background = texture;
      this.scene.fog = null;
      this.requestRender();
    }, undefined, () => {
      if (request === this.backgroundRequest) {
        this.scene.background = new Color(this.environment.background);
        this.scene.fog = new Fog(this.environment.fog, 12, 28);
        this.requestRender();
      }
    });
  }

  setFlipped(flipped: boolean): void {
    if (this.flipped === flipped) return;
    this.flipped = flipped;
    this.dom.setFlipped(flipped);
    this.baseAzimuth = flipped ? Math.PI : 0;
    this.resetOrbit();
  }

  isFlipped(): boolean {
    return this.flipped;
  }

  elementOf(name: string): HTMLElement | null {
    return this.dom.elementOf(name);
  }

  setAmbient(enabled: boolean): void {
    this.ambientAllowed = enabled;
    this.setAmbientInternal(enabled);
  }

  setIdle(idle: boolean): void {
    this.ambientAllowed = idle;
    this.setAmbientInternal(idle);
  }

  render(
    board: Record<string, string | null>,
    targets: BoardTarget[],
    marks: BoardMarks,
    showDots: boolean,
    lit: Set<string> | null,
    source: BoardRenderSource = "snap",
  ): void {
    this.resize();
    this.dom.render(board, targets, marks, showDots, lit);
    const nextBoard = { ...board };
    const oldBoard = this.board;
    const nextLit = lit === null ? null : new Set(lit);
    const unchanged = sameBoard(oldBoard, nextBoard)
      && sameLastMove(this.marks.lastMove, marks.lastMove)
      && sameLit(this.lit, nextLit);
    // A result/intermission event can repaint the same position immediately
    // after game.move. Keep the in-flight move; explicit snap() calls for
    // scrubs, snapshots and session changes have already cancelled it.
    if (unchanged && this.animation !== null) {
      this.targets = targets;
      this.marks = marks;
      this.showDots = showDots;
      this.lit = nextLit;
      this.paintTiles();
      this.paintMarkers();
      this.requestRender();
      return;
    }
    const plan = source !== "live" || this.previousBoard === null || this.reducedMotion || this.lit !== null || lit !== null
      ? null
      : planBoardAnimation(oldBoard, nextBoard, marks.lastMove);
    this.previousBoard = { ...oldBoard };
    this.board = nextBoard;
    this.targets = targets;
    this.marks = marks;
    this.showDots = showDots;
    this.lit = nextLit;
    this.cancelAnimation();
    this.paintTiles();
    if (plan === null || this.reducedMotion) {
      this.paintPieces();
    } else {
      this.startAnimation(plan, oldBoard);
    }
    this.paintMarkers();
    this.requestRender();
    this.setAmbientInternal(this.ambientAllowed && plan === null && !this.reducedMotion);
  }

  resetCamera(): void {
    this.resetOrbit();
  }

  layout(): void {
    this.resize();
  }

  snap(): void {
    this.cancelAnimation();
    this.previousBoard = null;
    this.paintPieces();
    this.requestRender();
    this.setAmbientInternal(this.ambientAllowed && !this.reducedMotion);
  }

  dispose(): void {
    this.cancelAnimation();
    this.disposed = true;
    this.backgroundRequest += 1;
    cancelAnimationFrame(this.renderFrame);
    cancelAnimationFrame(this.ambientFrame);
    this.renderFrame = 0;
    this.ambientFrame = 0;
    document.removeEventListener("visibilitychange", this.handleVisibility);
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
    this.resizeObserver?.disconnect();
    this.focusObserver?.disconnect();
    this.resizeObserver = null;
    this.focusObserver = null;
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.removeEventListener("wheel", this.handleWheel);
    for (const geometry of Object.values(this.geometries)) geometry.dispose();
    for (const geometry of Object.values(this.markerGeometries)) geometry.dispose();
    for (const material of Object.values(this.markerMaterials)) material.dispose();
    for (const material of this.materials.values()) material.dispose();
    for (const material of this.tileMaterials.values()) material.dispose();
    this.tileGeometry.dispose();
    this.boardGeometry.dispose();
    this.boardMaterial.dispose();
    this.backgroundTexture?.dispose();
    this.scene.clear();
    this.renderer.dispose();
  }

  private buildScene(): void {
    const board = new Mesh(this.boardGeometry, this.boardMaterial);
    board.position.y = -0.18;
    this.scene.add(board);
    for (const name of SQUARES) {
      const { x, z } = squarePosition(name);
      const material = new MeshStandardMaterial({ roughness: 0.8 });
      this.tileMaterials.set(name, material);
      const tile = new Mesh(this.tileGeometry, material);
      tile.position.set(x, 0.02, z);
      tile.userData.square = name;
      this.tiles.push(tile);
      this.pickables.push(tile);
      this.scene.add(tile);
    }
    this.scene.add(new AmbientLight(0xffffff, 1.5));
    const key = new DirectionalLight(0xffffff, 3.2);
    key.position.set(-4, 10, 6);
    this.scene.add(key);
    this.positionCamera();
  }

  private paintTiles(): void {
    for (const tile of this.tiles) {
      const name = tile.userData.square as string;
      const material = this.tileMaterials.get(name);
      if (!material) continue;
      const dark = ("abcdefgh".indexOf(name[0]) + Number(name[1])) % 2 === 1;
      material.color.set(dark ? this.environment.dark : this.environment.light);
      if (this.lit !== null && !this.lit.has(name)) {
        material.color.multiplyScalar(0.32);
      }
    }
  }

  private startAnimation(plan: BoardAnimation | null, oldBoard: BoardSnapshot): void {
    this.cancelAnimation();
    if (plan === null || this.reducedMotion) {
      this.paintPieces();
      this.requestRender();
      return;
    }
    this.animation = plan;
    this.animationStarted = performance.now();
    this.ambient = false;
    cancelAnimationFrame(this.ambientFrame);
    this.ambientFrame = 0;
    this.paintPieces(oldBoard, 0);
    const tick = (now: number): void => {
      if (this.animation !== plan) return;
      if (document.hidden || this.disposed) {
        this.animationFrame = 0;
        return;
      }
      const progress = Math.min(1, (now - this.animationStarted) / ANIMATION_MS);
      if (progress >= 1) {
        const plan = this.animation;
        this.animation = null;
        this.animationFrame = 0;
        this.paintPieces();
        this.applyPromotion(plan);
        this.requestRender();
        this.setAmbientInternal(this.ambientAllowed);
        return;
      }
      this.paintAnimationFrame(oldBoard, progress);
      this.requestRender();
      this.animationFrame = requestAnimationFrame(tick);
    };
    this.animationFrame = requestAnimationFrame(tick);
  }

  private cancelAnimation(): void {
    if (this.animationFrame !== 0) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    this.animation = null;
  }

  private paintAnimationFrame(oldBoard: BoardSnapshot, progress: number): void {
    for (const piece of this.pieces.values()) {
      piece.visible = true;
      piece.position.y = 0.1;
    }
    const eased = 1 - Math.pow(1 - progress, 3);
    for (const move of this.animation?.moves ?? []) {
      const piece = this.pieces.get(move.from);
      if (!piece) continue;
      const from = squarePosition(move.from);
      const to = squarePosition(move.to);
      piece.position.set(from.x + (to.x - from.x) * eased, 0.1, from.z + (to.z - from.z) * eased);
    }
    for (const name of this.animation?.captured ?? []) {
      const piece = this.pieces.get(name);
      if (piece) piece.visible = progress < 0.65;
    }
  }

  private paintPieces(oldBoard: BoardSnapshot | null = null, progress = 1): void {
    for (const piece of this.pieces.values()) this.scene.remove(piece);
    this.pieces.clear();
    this.pickables.length = 0;
    this.pickables.push(...this.tiles);
    const source = oldBoard ?? this.board;
    for (const name of SQUARES) {
      if (this.lit !== null && !this.lit.has(name)) continue;
      const wire = source[name];
      if (!wire || wire === "blank") continue;
      const [kind, color] = wire.split("-") as [keyof PieceGeometrySet, "white" | "black"];
      const geometry = this.geometries[kind];
      if (!geometry) continue;
      const key = `${kind}-${color}`;
      let material = this.materials.get(key);
      if (!material) {
        material = new MeshStandardMaterial({
          color: color === "white" ? this.environment.whitePiece : this.environment.blackPiece,
          roughness: 0.42,
          metalness: 0.08,
        });
        this.materials.set(key, material);
      }
      const piece = new Mesh(geometry, material);
      const { x, z } = squarePosition(name);
      piece.position.set(x, 0.1, z);
      piece.userData.square = name;
      piece.userData.piece = true;
      this.pieces.set(name, piece);
      this.pickables.push(piece);
      this.scene.add(piece);
    }
    if (this.animation === null || progress >= 1) return;
    const eased = 1 - Math.pow(1 - progress, 3);
    for (const move of this.animation.moves) {
      const moving = this.pieces.get(move.from);
      if (!moving) continue;
      const from = squarePosition(move.from);
      const to = squarePosition(move.to);
      moving.position.set(from.x + (to.x - from.x) * eased, 0.1, from.z + (to.z - from.z) * eased);
    }
    for (const name of this.animation.captured) {
      const captured = this.pieces.get(name);
      if (captured) captured.visible = progress < 0.65;
    }
  }

  private applyPromotion(plan: BoardAnimation | null = this.animation): void {
    if (plan === null) return;
    for (const move of plan.moves) {
      if (move.promotionTo === undefined) continue;
      // paintPieces() has already built the destination with the promoted
      // wire name. Use that mesh (not the empty origin square) when applying
      // the promotion geometry/material.
      const promoted = this.pieces.get(move.to) ?? this.pieces.get(move.from);
      if (!promoted) continue;
      const [kind, color] = move.promotionTo.split("-") as [keyof PieceGeometrySet, "white" | "black"];
      promoted.geometry = this.geometries[kind];
      promoted.material = this.material(color === "white" ? `${kind}-white` : `${kind}-black`);
    }
  }

  private material(key: string): MeshStandardMaterial {
    let material = this.materials.get(key);
    if (!material) {
      const color = key.endsWith("-white") ? this.environment.whitePiece : this.environment.blackPiece;
      material = new MeshStandardMaterial({ color, roughness: 0.42, metalness: 0.08 });
      this.materials.set(key, material);
    }
    return material;
  }

  private paintMarkers(): void {
    for (const map of this.markerMaps) {
      for (const marker of map.values()) marker.visible = false;
    }
    if (this.marks.selected !== null) {
      this.ensureMarker(this.selectedMarkers, this.marks.selected, this.markerGeometries.selected, this.markerMaterials.selected);
    }
    if (this.marks.lastMove !== null) {
      for (const name of [this.marks.lastMove.from, this.marks.lastMove.to]) {
        this.ensureMarker(this.lastMarkers, name, this.markerGeometries.last, this.markerMaterials.last);
      }
    }
    if (this.marks.checkSquare !== null) {
      this.ensureMarker(this.checkMarkers, this.marks.checkSquare, this.markerGeometries.check, this.markerMaterials.check);
    }
    if (this.showDots) {
      for (const target of this.targets) {
        const capture = target.captures === true;
        this.ensureMarker(
          capture ? this.captureMarkers : this.quietMarkers,
          target.to,
          capture ? this.markerGeometries.capture : this.markerGeometries.quiet,
          capture ? this.markerMaterials.capture : this.markerMaterials.quiet,
        );
      }
    }
    this.paintFocus();
  }

  private ensureMarker(
    map: Map<string, Mesh>,
    name: string,
    geometry: BufferGeometry,
    material: MeshBasicMaterial,
  ): void {
    let marker = map.get(name);
    if (!marker) {
      marker = new Mesh(geometry, material);
      marker.renderOrder = 20;
      marker.frustumCulled = false;
      map.set(name, marker);
      this.scene.add(marker);
    }
    const { x, z } = squarePosition(name);
    marker.position.set(x, 0.085, z);
    marker.visible = true;
  }

  private paintFocus(): void {
    for (const marker of this.focusMarkers.values()) marker.visible = false;
    if (this.focusName !== null) {
      this.ensureMarker(this.focusMarkers, this.focusName, this.markerGeometries.focus, this.markerMaterials.focus);
    }
  }

  private syncFocus(): void {
    const board = document.getElementById("board");
    const focused = board?.querySelector<HTMLElement>("[data-focus]");
    const name = focused?.id ?? null;
    const next = name !== null && SQUARES.includes(name) ? name : null;
    if (next === this.focusName) return;
    this.focusName = next;
    this.paintFocus();
    this.requestRender();
  }

  private resetOrbit(): void {
    this.orbitAzimuth = this.baseAzimuth;
    this.orbitPolar = DEFAULT_POLAR;
    this.orbitDistance = DEFAULT_DISTANCE;
    this.positionCamera();
  }

  private positionCamera(): void {
    const distance = this.orbitDistance * Math.max(1, 1 / Math.max(this.camera.aspect, 0.1));
    const horizontal = distance * Math.sin(this.orbitPolar);
    this.camera.position.set(
      horizontal * Math.sin(this.orbitAzimuth),
      distance * Math.cos(this.orbitPolar),
      horizontal * Math.cos(this.orbitAzimuth),
    );
    this.camera.lookAt(0, 0, 0);
    this.requestRender();
  }

  private resize(): void {
    const parent = this.canvas.parentElement;
    const width = Math.max(1, this.canvas.clientWidth || parent?.clientWidth || window.innerWidth);
    const height = Math.max(1, this.canvas.clientHeight || parent?.clientHeight || window.innerHeight);
    if (width === this.viewportWidth && height === this.viewportHeight) {
      return;
    }
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.positionCamera();
    this.requestRender();
  }

  private requestRender(): void {
    if (this.disposed || this.contextLost || document.hidden || this.renderFrame !== 0) return;
    this.renderFrame = requestAnimationFrame(() => {
      this.renderFrame = 0;
      if (!this.disposed && !this.contextLost && !document.hidden) {
        this.renderer.render(this.scene, this.camera);
      }
    });
  }

  private setAmbientInternal(enabled: boolean): void {
    if (this.ambient === enabled) return;
    this.ambient = enabled;
    cancelAnimationFrame(this.ambientFrame);
    this.ambientFrame = 0;
    if (!enabled || document.hidden || this.disposed) {
      this.ambient = false;
      return;
    }
    const tick = (now: number): void => {
      if (!this.ambient || document.hidden || this.disposed) return;
      const distance = this.orbitDistance * Math.max(1, 1 / Math.max(this.camera.aspect, 0.1));
      const horizontal = (distance * Math.sin(this.orbitPolar)) + Math.sin(now / 5000) * 0.12;
      this.camera.position.x = horizontal * Math.sin(this.orbitAzimuth);
      this.camera.position.y = distance * Math.cos(this.orbitPolar);
      this.camera.position.z = horizontal * Math.cos(this.orbitAzimuth);
      this.camera.lookAt(0, 0, 0);
      this.renderer.render(this.scene, this.camera);
      this.ambientFrame = requestAnimationFrame(tick);
    };
    this.ambientFrame = requestAnimationFrame(tick);
  }

  private readonly handleVisibility = (): void => {
    if (document.hidden) {
      cancelAnimationFrame(this.ambientFrame);
      this.ambientFrame = 0;
      cancelAnimationFrame(this.renderFrame);
      this.renderFrame = 0;
      return;
    }
    if (this.ambientAllowed) {
      this.ambient = false;
      this.setAmbientInternal(true);
    }
    if (this.animation !== null) {
      const plan = this.animation;
      const oldBoard = this.previousBoard ?? this.board;
      this.startAnimation(plan, oldBoard);
    }
    this.resize();
    this.requestRender();
  };

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.ambientFrame);
    cancelAnimationFrame(this.renderFrame);
    this.ambientFrame = 0;
    this.renderFrame = 0;
    this.onContextLost("3D graphics paused; using the 2D board.");
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.resize();
    this.requestRender();
  };

  private pickSquare(event: PointerEvent): string | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const pointer = new Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    for (const hit of hits) {
      if (hit.object.userData.piece === true) {
        // A moving mesh still carries its origin in userData. The intersection
        // point is the visual truth: return the square nearest the hit point.
        let nearest = SQUARES[0];
        let best = Infinity;
        for (const name of SQUARES) {
          const position = squarePosition(name);
          const dx = hit.point.x - position.x;
          const dz = hit.point.z - position.z;
          const distance = dx * dx + dz * dz;
          if (distance < best) {
            best = distance;
            nearest = name;
          }
        }
        return nearest;
      }
      const name = hit.object.userData.square;
      if (typeof name === "string") return name;
    }
    return null;
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY };
    this.dragged = false;
    this.canvas.setPointerCapture(event.pointerId);
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    const pointer = this.pointer;
    if (pointer === null || pointer.id !== event.pointerId) return;
    if (Math.abs(event.clientX - pointer.x) + Math.abs(event.clientY - pointer.y) > DRAG_THRESHOLD) {
      this.dragged = true;
    }
    if (this.dragged) {
      const dx = event.clientX - pointer.lastX;
      const dy = event.clientY - pointer.lastY;
      const offset = this.orbitAzimuth - this.baseAzimuth + dx * 0.008;
      this.orbitAzimuth = this.baseAzimuth + Math.max(-0.65, Math.min(0.65, offset));
      this.orbitPolar = Math.max(MIN_POLAR, Math.min(MAX_POLAR, this.orbitPolar + dy * 0.006));
      this.positionCamera();
    }
    pointer.lastX = event.clientX;
    pointer.lastY = event.clientY;
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    const pointer = this.pointer;
    if (pointer === null || pointer.id !== event.pointerId) return;
    this.pointer = null;
    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    if (this.dragged) return;
    const name = this.pickSquare(event);
    if (name === null) return;
    this.dom.elementOf(name)?.focus({ preventScroll: true });
    this.onSquare(name);
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (this.pointer?.id === event.pointerId) this.pointer = null;
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.orbitDistance = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, this.orbitDistance + event.deltaY * 0.01));
    this.positionCamera();
  };
}

function sameBoard(a: BoardSnapshot, b: BoardSnapshot): boolean {
  return SQUARES.every((name) => a[name] === b[name]);
}

function sameLastMove(a: BoardMarks["lastMove"], b: BoardMarks["lastMove"]): boolean {
  return a === null || b === null ? a === b : a.from === b.from && a.to === b.to;
}

function sameLit(a: Set<string> | null, b: Set<string> | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.size !== b.size) return false;
  for (const name of a) {
    if (!b.has(name)) return false;
  }
  return true;
}

function squarePosition(name: string): { x: number; z: number } {
  const file = "abcdefgh".indexOf(name[0]);
  const rank = Number(name[1]);
  return { x: file - 3.5, z: 3.5 - (rank - 1) };
}

function flatGeometry(geometry: BufferGeometry, rotation = 0): BufferGeometry {
  if (rotation !== 0) geometry.rotateZ(rotation);
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

function squareOutline(inner: number, outer: number): BufferGeometry {
  const shape = new Shape();
  shape.moveTo(-outer, -outer);
  shape.lineTo(outer, -outer);
  shape.lineTo(outer, outer);
  shape.lineTo(-outer, outer);
  shape.closePath();
  const hole = new Path();
  hole.moveTo(-inner, -inner);
  hole.lineTo(-inner, inner);
  hole.lineTo(inner, inner);
  hole.lineTo(inner, -inner);
  hole.closePath();
  shape.holes.push(hole);
  return flatGeometry(new ShapeGeometry(shape));
}

function crossGeometry(): BufferGeometry {
  const shape = new Shape();
  shape.moveTo(-0.36, -0.08);
  shape.lineTo(-0.08, -0.08);
  shape.lineTo(-0.08, -0.36);
  shape.lineTo(0.08, -0.36);
  shape.lineTo(0.08, -0.08);
  shape.lineTo(0.36, -0.08);
  shape.lineTo(0.36, 0.08);
  shape.lineTo(0.08, 0.08);
  shape.lineTo(0.08, 0.36);
  shape.lineTo(-0.08, 0.36);
  shape.lineTo(-0.08, 0.08);
  shape.lineTo(-0.36, 0.08);
  shape.closePath();
  return flatGeometry(new ShapeGeometry(shape));
}

function makeMarkerGeometries(): MarkerGeometries {
  return {
    selected: flatGeometry(new PlaneGeometry(0.82, 0.82)),
    last: squareOutline(0.32, 0.43),
    check: crossGeometry(),
    quiet: flatGeometry(new CircleGeometry(0.12, 24)),
    capture: flatGeometry(new RingGeometry(0.28, 0.36, 32)),
    focus: flatGeometry(new RingGeometry(0.37, 0.45, 4), Math.PI / 4),
  };
}

function makeMarkerMaterials(environment: EnvironmentDefinition): MarkerMaterials {
  const material = (color: string, opacity: number): MeshBasicMaterial => new MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: DoubleSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  return {
    selected: material(environment.accent, 0.32),
    last: material("#f6c453", 0.9),
    check: material("#ef5350", 0.95),
    quiet: material("#70d66f", 0.85),
    capture: material("#ffb84d", 0.9),
    focus: material(environment.id === "model" ? "#141e28" : "#ffffff", 1),
  };
}

function makePieceGeometries(): PieceGeometrySet {
  const profiles: Record<Exclude<keyof PieceGeometrySet, "knight">, [number, number][]> = {
    pawn: [[0, 0], [0.34, 0], [0.34, 0.12], [0.25, 0.2], [0.19, 0.55], [0.29, 0.66], [0.29, 0.76], [0.18, 0.8], [0, 0.8]],
    rook: [[0, 0], [0.38, 0], [0.38, 0.14], [0.28, 0.22], [0.25, 0.85], [0.36, 0.9], [0.36, 1.08], [0.25, 1.08], [0.25, 0.96], [0, 0.96]],
    bishop: [[0, 0], [0.35, 0], [0.35, 0.12], [0.24, 0.22], [0.2, 0.62], [0.28, 0.76], [0.23, 0.9], [0.12, 1.08], [0, 1.2]],
    queen: [[0, 0], [0.4, 0], [0.4, 0.14], [0.29, 0.24], [0.24, 0.85], [0.34, 1.02], [0.3, 1.18], [0.18, 1.3], [0, 1.3]],
    king: [[0, 0], [0.4, 0], [0.4, 0.14], [0.29, 0.24], [0.24, 0.9], [0.34, 1.04], [0.3, 1.2], [0.14, 1.34], [0.14, 1.5], [0, 1.5]],
  };
  const geometries = {} as PieceGeometrySet;
  for (const [kind, points] of Object.entries(profiles)) {
    geometries[kind as Exclude<keyof PieceGeometrySet, "knight">] = new LatheGeometry(
      points.map(([x, y]) => new Vector2(x, y)),
      32,
    );
  }
  const shape = new Shape();
  shape.moveTo(-0.3, 0);
  shape.lineTo(0.3, 0);
  shape.lineTo(0.25, 0.35);
  shape.lineTo(0.38, 0.65);
  shape.lineTo(0.28, 1.02);
  shape.lineTo(0.05, 1.18);
  shape.lineTo(-0.22, 1.05);
  shape.lineTo(-0.34, 0.76);
  shape.lineTo(-0.24, 0.48);
  shape.closePath();
  geometries.knight = new ExtrudeGeometry(shape, { depth: 0.22, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.04, bevelSegments: 2 });
  geometries.knight.translate(0, 0, -0.11);
  return geometries;
}
