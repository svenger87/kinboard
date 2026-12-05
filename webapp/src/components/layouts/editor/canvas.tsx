"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type Ref } from "react";
import ReactGridLayout, { type EventCallback, type Layout as GridLayout } from "react-grid-layout";
import { getCompactor, setTransform, type PositionStrategy } from "react-grid-layout/core";
import "react-grid-layout/css/styles.css";
import { GRID, boxRect, textPx, type Grid } from "@/lib/layouts/grid";
import { minOf } from "@/lib/layouts/place";
import { homeTextPx, type SurfaceAt } from "@/lib/layouts/home-size";
import { checkItems, type Box } from "@/lib/layouts/arrange";
import { guidesFor, snapDrop, type Guides } from "@/lib/layouts/guides";
import type { HomeLayoutItem, HomeWidgetKey, LayoutItem, SaverWidgetKey, Surface } from "@/lib/layouts/types";
import { SAVER_WIDGET_COMPONENTS } from "@/components/layouts/saver-widgets";
import { HOME_WIDGET_COMPONENTS } from "@/components/layouts/home-widgets";
import { GridOverlay, type GridDisplay } from "./grid-overlay";
import { GuideLines } from "./guide-lines";
import { HomeWidgetPlaceholder } from "./home-placeholder";

/** A placed box of either surface. */
type Item = LayoutItem<string>;

/**
 * One box's content: the screensaver's widget, or Home's through
 * HOME_WIDGET_COMPONENTS, and for a Home widget without a component in a
 * box yet a labelled placeholder of the same size.
 */
function BoxContent({ surface, item, box, label }: { surface: Surface; item: Item; box: { width: number; height: number }; label: string }) {
  if (surface === "home") {
    const Widget = HOME_WIDGET_COMPONENTS[item.widget as HomeWidgetKey];
    return Widget ? <Widget item={item as HomeLayoutItem} box={box} editing /> : <HomeWidgetPlaceholder label={label} widget={item.widget} />;
  }
  const Widget = SAVER_WIDGET_COMPONENTS[item.widget as SaverWidgetKey];
  return <Widget item={item as LayoutItem} box={box} editing />;
}

/** No compaction, and a move or resize onto another widget is refused rather than pushing it. */
const COMPACTOR = getCompactor(null, false, true);
/** A frame smaller than this many screen pixels is a click on the empty canvas. */
const FRAME_MIN_PX = 4;
/**
 * The resize corner's size on screen, whatever the canvas scale: at most
 * HANDLE_PX, else a third of the box's shorter side as drawn, so a small box
 * keeps a middle to grab and move it by; not under HANDLE_MIN_PX, to stay
 * something a pointer can hit, but never over 40% of that side, which would
 * reach the middle (a 4x4 box draws 16px on a laptop-sized canvas).
 */
const HANDLE_PX = 22;
const HANDLE_MIN_PX = 6;
/**
 * The resize corner of a selected box on a touch screen, in screen pixels: a
 * fingertip's target. Up to 40% of the box's shorter side inside it, as the
 * corner above; the rest reaches out past the box's corner, so a small box
 * keeps its middle to be moved by.
 */
const TOUCH_PX = 44;

/** The resize corner of a box drawn `width` x `height` screen pixels, in screen pixels. */
function handlePx(width: number, height: number): number {
  const side = Math.min(width, height);
  return Math.min(HANDLE_PX, Math.max(HANDLE_MIN_PX, side / 3), side * 0.4);
}

/** The touch corner (TOUCH_PX) of a box drawn `width` x `height` screen pixels: its part inside the box and how far it reaches out. */
function touchHandlePx(width: number, height: number): { inside: number; reach: number } {
  const inside = Math.max(handlePx(width, height), Math.min(TOUCH_PX, Math.min(width, height) * 0.4));
  return { inside, reach: Math.max(0, TOUCH_PX - inside) };
}

/** Whether the screen has a touch pointer: then a tap selects, and the selected box's corner is a finger's target. */
function useTouch() {
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    setTouch(window.matchMedia?.("(any-pointer: coarse)").matches ?? false);
  }, []);
  return [touch, setTouch] as const;
}
/** Room kept under the canvas, above the navigation bar, so it fits the window without scrolling. */
const BOTTOM_ROOM = 16;
/**
 * Each grid item spans whole steps, a box plus half a gap on every side, so
 * columns are exactly a step wide with no margin; the box is drawn inset by
 * half a gap, which leaves a full gap between neighbours.
 */
const INSET = GRID.GAP / 2;

/**
 * The library's own scaled strategy (createScaledStrategy) places a dragged
 * widget from its position in the window, not in the grid, so on a canvas
 * that is not at the window's top left a drag lands rows off. Without
 * calcDragPosition the grid item measures against its offset parent and
 * divides by `scale`, which is right.
 */
function scaledStrategy(scale: number): PositionStrategy {
  return { type: "transform", scale, calcStyle: setTransform };
}

/** The canvas scale that fits a screen into the space beside the palette and above the window's bottom. */
function useFitScale(width: number, height: number) {
  const ref = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      const nav = navRef.current?.offsetHeight ?? 0;
      const availW = el.clientWidth;
      const availH = Math.max(320, window.innerHeight - top - nav - BOTTOM_ROOM);
      setScale(Math.min(1, availW / width, availH / height));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [width, height]);
  return { ref, navRef, scale };
}

/** A rectangle in the screen's own pixels. */
interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const boxOf = (l: Box): Box => ({ x: l.x, y: l.y, w: l.w, h: l.h });
const sameBox = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

const intersects = (a: Rect, b: Rect) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/**
 * The target screen at its own CSS size, scaled down to fit, with the
 * layout's widgets drawn by the real screensaver components on the grid,
 * over the grid itself (dots, lines or nothing; `display`). Editable: drag
 * to move, the corner to resize, both in whole steps and never onto another
 * widget or below the widget's minimum. Not editable: a preview, nothing moves.
 *
 * Selecting: a click picks one box, Shift+click adds or takes one away, and
 * a frame dragged from the empty canvas selects the boxes it touches (with
 * Shift, adds them). A drag moves only the box under the pointer; one that
 * is part of a selection keeps the selection.
 *
 * Guides: while a box is dragged or resized, a line shows wherever its edges
 * or centre line up with another box's or the screen's centre. Dropped
 * within a step of such a line, the box is moved onto it (a resize brings
 * only the edges that moved; a drag back to where it began changes nothing), unless that would put it on another box or off the
 * screen; the snap is part of the one change the drop makes. With Alt
 * (Option) held at the drop, the box stays where it was let go.
 */
export function EditorCanvas({
  surface = "screensaver",
  grid,
  items,
  editable,
  display,
  selectedIds,
  label,
  onSelect,
  onCommit,
}: {
  /** Which face of the layout: Home draws on the app's own background, the screensaver on its dark one. */
  surface?: Surface;
  grid: Grid;
  items: Item[];
  editable: boolean;
  display: GridDisplay;
  selectedIds: string[];
  /** A box's name, for its accessible label (and a Home placeholder's title). */
  label: (item: Item) => string;
  onSelect: (ids: string[]) => void;
  onCommit: (items: Item[]) => void;
}) {
  const { ref, navRef, scale } = useFitScale(grid.width, grid.height);
  const strategy = useMemo(() => scaledStrategy(scale || 1), [scale]);
  // Home's minimums are the ones for this grid's area, at each box's text size.
  const at = useMemo<SurfaceAt>(() => (surface === "home" ? { surface: "home", width: grid.width, height: grid.height } : surface), [surface, grid.width, grid.height]);
  const mins = useMemo(() => new Map(items.map((i) => [i.id, minOf(i, at)])), [items, at]);
  /** A box smaller than its widget's minimum here (a layout saved for other minimums): marked, and the inspector offers to fit it. */
  const below = (i: Item) => {
    const m = mins.get(i.id);
    return !!m && (i.w < m.w || i.h < m.h);
  };

  const layout = useMemo<GridLayout>(
    () =>
      items.map((i) => {
        const min = mins.get(i.id) ?? { w: 1, h: 1 };
        // A box already under its minimum keeps its size as the floor, so the
        // grid does not jump it on the first touch; it can only grow.
        return { i: i.id, x: i.x, y: i.y, w: i.w, h: i.h, minW: Math.min(min.w, i.w), minH: Math.min(min.h, i.h) };
      }),
    [items, mins],
  );

  const toItems = useCallback(
    (next: GridLayout): Item[] => {
      const byId = new Map(next.map((l) => [l.i, l]));
      return items.map((i) => {
        const l = byId.get(i.id);
        return l && (l.x !== i.x || l.y !== i.y || l.w !== i.w || l.h !== i.h) ? { ...i, x: l.x, y: l.y, w: l.w, h: l.h } : i;
      });
    },
    [items],
  );

  // The box being dragged or resized, where it would land, and the lines it is on; null when none.
  const [guided, setGuided] = useState<{ box: Box; guides: Guides } | null>(null);

  const showGuides: EventCallback = (next, _old, item) => {
    if (!item) return;
    const box = boxOf(item);
    const others = next.filter((l) => l.i !== item.i).map(boxOf);
    const guides = guidesFor(box, others, grid.columns, grid.rows);
    setGuided((prev) =>
      prev && sameBox(prev.box, box) && prev.guides.x.join() === guides.x.join() && prev.guides.y.join() === guides.y.join() ? prev : { box, guides },
    );
  };

  // Whether Alt (Option) is held: kept from the keyboard as well, in case a stop event carries no modifiers.
  const altHeld = useRef(false);
  useEffect(() => {
    const track = (e: KeyboardEvent) => (altHeld.current = e.altKey);
    const clear = () => (altHeld.current = false);
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", track);
      window.removeEventListener("keyup", track);
      window.removeEventListener("blur", clear);
    };
  }, []);

  /**
   * The drop: the moved box snapped (`snap`) when that is allowed, else as it
   * was let go; one change. With Alt held the box is left where it was let go.
   */
  const drop = (next: GridLayout, item: { i: string } | null, event: Event, snap: (box: Box, others: Box[]) => Box) => {
    setGuided(null);
    const alt = ("altKey" in event && (event as MouseEvent).altKey) || altHeld.current;
    const dropped = !alt && item && next.find((l) => l.i === item.i);
    if (dropped) {
      const box = boxOf(dropped);
      const snapped = snap(box, next.filter((l) => l.i !== dropped.i).map(boxOf));
      if (!sameBox(snapped, box)) {
        const result = checkItems(toItems(next.map((l) => (l.i === dropped.i ? { ...l, ...snapped } : l))), [dropped.i], grid.rows, at, items);
        if (result.ok) return onCommit(result.items);
      }
    }
    onCommit(toItems(next));
  };

  const dragStop: EventCallback = (next, before, item, _placeholder, event) =>
    drop(next, item, event, (box, others) => (before ? snapDrop(boxOf(before), box, others, grid.columns, grid.rows, "move") : box));
  const resizeStop: EventCallback = (next, before, item, _placeholder, event) =>
    drop(next, item, event, (box, others) => (before ? snapDrop(boxOf(before), box, others, grid.columns, grid.rows, "resize") : box));

  // A box pressed with Shift, or while part of a selection of several: the
  // selection stays for a drag, and on a click that did not move Shift adds
  // or takes the box away, a plain click makes it the only one selected.
  const pressed = useRef<{ id: string; x: number; y: number; shift: boolean } | null>(null);
  // Focus that follows a press is the press's; only focus from the keyboard selects.
  const pointerFocus = useRef(false);
  // The frame being dragged, in the screen's own pixels; null when none.
  const [frame, setFrame] = useState<Rect | null>(null);
  const screenRef = useRef<HTMLDivElement>(null);

  const [touch, setTouch] = useTouch();

  const pressBox = (e: ReactMouseEvent, id: string) => {
    if (!editable || e.button !== 0) return;
    pointerFocus.current = true;
    window.setTimeout(() => (pointerFocus.current = false));
    pressed.current = null;
    if (e.shiftKey || (selectedIds.includes(id) && selectedIds.length > 1)) pressed.current = { id, x: e.clientX, y: e.clientY, shift: e.shiftKey };
    else onSelect([id]);
  };

  const clickBox = (e: ReactMouseEvent, id: string) => {
    const p = pressed.current;
    pressed.current = null;
    if (!p || p.id !== id || Math.hypot(e.clientX - p.x, e.clientY - p.y) >= FRAME_MIN_PX) return;
    if (!p.shift) onSelect([id]);
    else onSelect(selectedIds.includes(id) ? selectedIds.filter((s) => s !== id) : [...selectedIds, id]);
  };

  /** A press on the empty canvas: a frame, or on letting go without one, a click that clears the selection. */
  const pressCanvas = (e: ReactMouseEvent) => {
    if ((e.target as HTMLElement).closest("[data-editor-item]")) return;
    if (!editable || e.button !== 0 || !screenRef.current) {
      onSelect([]);
      return;
    }
    e.preventDefault();
    const origin = screenRef.current.getBoundingClientRect();
    const k = scale || 1;
    const start = { x: e.clientX, y: e.clientY };
    const add = e.shiftKey;
    const base = selectedIds;
    const rectTo = (x: number, y: number): Rect => ({
      left: (Math.min(start.x, x) - origin.left) / k,
      top: (Math.min(start.y, y) - origin.top) / k,
      width: Math.abs(x - start.x) / k,
      height: Math.abs(y - start.y) / k,
    });
    const big = (x: number, y: number) => Math.abs(x - start.x) >= FRAME_MIN_PX || Math.abs(y - start.y) >= FRAME_MIN_PX;
    const move = (ev: MouseEvent) => setFrame(big(ev.clientX, ev.clientY) ? rectTo(ev.clientX, ev.clientY) : null);
    const stop = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("blur", stop);
      setFrame(null);
    };
    // The window losing focus (another app, a dialog) drops the frame: its mouseup may never come here.
    const up = (ev: MouseEvent) => {
      stop();
      if (!big(ev.clientX, ev.clientY)) {
        if (!add) onSelect([]);
        return;
      }
      const r = rectTo(ev.clientX, ev.clientY);
      const hits = items.filter((i) => intersects(r, boxRect(i, grid))).map((i) => i.id);
      onSelect(add ? [...base, ...hits.filter((id) => !base.includes(id))] : hits);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", stop);
  };

  // Each item sets --kb-handle (its corner's size, in the screen's own pixels); the corner reads it.
  const zoom = scale || 1;
  const fontSize = (i: Item) => (surface === "home" ? homeTextPx : textPx)(i.text, grid.width, grid.height);

  return (
    <div ref={ref} className="relative w-full min-w-0">
      {/* The navigation bar's height, which the canvas stays above. */}
      <div ref={navRef} aria-hidden="true" className="invisible absolute left-0 top-0 w-px" style={{ height: "var(--nav-spacing)" }} />
      {scale > 0 && (
        <div
          data-testid="editor-canvas"
          data-editor-canvas
          data-scale={scale}
          data-width={grid.width}
          data-height={grid.height}
          data-surface={surface}
          data-touch={touch || undefined}
          className="relative mx-auto overflow-hidden rounded-xl elev-lg ring-1 ring-border"
          style={{ width: grid.width * scale, height: grid.height * scale }}
        >
          <div
            ref={screenRef}
            className={`kb-editor-screen absolute left-0 top-0 ${surface === "home" ? "bg-background text-foreground" : "text-white"}`}
            style={{
              width: grid.width,
              height: grid.height,
              transform: `scale(${scale})`,
              transformOrigin: "0 0",
              background: surface === "home" ? undefined : "linear-gradient(160deg, #23272f 0%, #12151a 100%)",
            }}
            onMouseDown={pressCanvas}
            // A pen or a finger: the corners grow to a finger's size (the first touch tells, where the media query does not).
            onPointerDownCapture={(e) => {
              if (e.pointerType !== "mouse" && !touch) setTouch(true);
            }}
          >
            <style>{`
              .kb-editor-screen .react-grid-item.react-grid-placeholder { background: hsl(var(--primary)); background-clip: content-box; padding: ${INSET}px; opacity: 0.35; border-radius: ${12 + INSET}px; }
              .kb-editor-screen .react-grid-item > .react-resizable-handle::after { display: none; }
              .kb-editor-screen .react-grid-item > .react-resizable-handle { opacity: 0; }
              .kb-editor-screen .react-grid-item:hover > .react-resizable-handle,
              .kb-editor-screen .react-grid-item[data-selected="true"] > .react-resizable-handle { opacity: 1; }
              [data-touch] > .kb-editor-screen .react-grid-item[data-selected="true"] { z-index: 2; }
              [data-touch] > .kb-editor-screen .react-grid-item[data-selected="true"] > .react-resizable-handle { --kb-handle-now: var(--kb-handle-touch); }
              [data-touch] > .kb-editor-screen .react-grid-item[data-selected="true"] > .react-resizable-handle::before {
                content: ""; position: absolute; left: 0; top: 0;
                right: calc(-1 * var(--kb-handle-reach)); bottom: calc(-1 * var(--kb-handle-reach));
              }
            `}</style>
            <GridOverlay grid={grid} display={display} scale={scale} />
            <ReactGridLayout
              width={grid.width}
              layout={layout}
              gridConfig={{
                cols: grid.columns,
                rowHeight: grid.step,
                margin: [0, 0],
                containerPadding: [grid.offsetX - INSET, grid.offsetY - INSET],
                maxRows: grid.rows,
              }}
              compactor={COMPACTOR}
              positionStrategy={strategy}
              autoSize={false}
              style={{ height: grid.height }}
              dragConfig={{ enabled: editable, bounded: true }}
              resizeConfig={{
                enabled: editable,
                handles: ["se"],
                handleComponent: (axis, handleRef) => (
                  <span
                    ref={handleRef as Ref<HTMLSpanElement>}
                    className={`react-resizable-handle react-resizable-handle-${axis} pointer-events-auto absolute cursor-se-resize`}
                    // No panning or zooming under a finger on the corner: the drag is the resize.
                    style={{ width: "var(--kb-handle-now, var(--kb-handle))", height: "var(--kb-handle-now, var(--kb-handle))", right: INSET, bottom: INSET, touchAction: "none" }}
                  >
                    <span
                      className="absolute rounded-br-md border-b-white border-r-white"
                      style={{ right: "20%", bottom: "20%", width: "50%", height: "50%", borderRightWidth: "var(--kb-handle-line)", borderBottomWidth: "var(--kb-handle-line)", borderStyle: "solid", borderLeftWidth: 0, borderTopWidth: 0 }}
                    />
                  </span>
                ),
              }}
              onDrag={showGuides}
              onResize={showGuides}
              onDragStop={dragStop}
              onResizeStop={resizeStop}
            >
              {items.map((item) => {
                const rect = boxRect(item, grid);
                const box = { width: Math.round(rect.width), height: Math.round(rect.height) };
                const selected = selectedIds.includes(item.id);
                const handle = handlePx(rect.width * zoom, rect.height * zoom);
                const touchHandle = touchHandlePx(rect.width * zoom, rect.height * zoom);
                return (
                  <div
                    key={item.id}
                    data-editor-item={item.widget}
                    data-item-id={item.id}
                    data-box={`${item.x},${item.y},${item.w},${item.h}`}
                    data-text={item.text}
                    data-selected={selected}
                    data-below-minimum={below(item) || undefined}
                    role="button"
                    tabIndex={editable ? 0 : -1}
                    aria-label={label(item)}
                    aria-pressed={selected}
                    onFocus={() => {
                      if (editable && !pointerFocus.current && !selectedIds.includes(item.id)) onSelect([item.id]);
                    }}
                    className="pointer-events-none outline-none"
                    style={{
                      fontSize: fontSize(item),
                      ["--kb-em" as string]: `${fontSize(item)}px`,
                      // Home's title rows are text M for the screen in every box (home-widgets/frame.tsx).
                      ["--kb-head-em" as string]: `${surface === "home" ? homeTextPx("M", grid.width, grid.height) : fontSize(item)}px`,
                      ["--kb-handle" as string]: `${handle / zoom}px`,
                      ["--kb-handle-touch" as string]: `${touchHandle.inside / zoom}px`,
                      ["--kb-handle-reach" as string]: `${touchHandle.reach / zoom}px`,
                      // The corner's mark: 3px on screen, thinner on a small corner.
                      ["--kb-handle-line" as string]: `${Math.min(3, handle / 7) / zoom}px`,
                    }}
                  >
                    {/* The box as drawn: the item less half a gap all round. Only it takes the pointer, so the gap between two boxes grabs neither. */}
                    <div
                      data-editor-box
                      // Here, not on the item: the library's drag handler replaces the item's own onMouseDown.
                      onMouseDown={(e) => pressBox(e, item.id)}
                      onClick={(e) => clickBox(e, item.id)}
                      // A finger or a pen: the library cancels the touch to drag, and with it the mouse events a tap would send, so the press and the tap are the pointer's.
                      onPointerDown={(e: ReactPointerEvent) => e.pointerType !== "mouse" && pressBox(e, item.id)}
                      onPointerUp={(e: ReactPointerEvent) => e.pointerType !== "mouse" && clickBox(e, item.id)}
                      className={`pointer-events-auto absolute rounded-xl ${editable ? "cursor-grab active:cursor-grabbing" : ""}`}
                      style={{
                        inset: INSET,
                        // A drag on the box moves it; the page does not pan under it.
                        touchAction: editable ? "none" : undefined,
                        boxShadow: selected
                          ? `0 0 0 ${3 / (scale || 1)}px hsl(var(--primary))`
                          : below(item)
                            ? `0 0 0 ${2 / (scale || 1)}px hsl(var(--destructive))`
                            : editable
                            ? `0 0 0 ${1 / (scale || 1)}px ${surface === "home" ? "hsl(var(--border))" : "rgba(255,255,255,0.25)"}`
                            : undefined,
                      }}
                    >
                      <div className="pointer-events-none size-full overflow-hidden">
                        <BoxContent surface={surface} item={item} box={box} label={label(item)} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </ReactGridLayout>
            {guided && <GuideLines grid={grid} box={guided.box} guides={guided.guides} scale={scale} />}
            {frame && (
              <div
                data-testid="editor-frame"
                aria-hidden="true"
                className="pointer-events-none absolute z-20 rounded-sm"
                style={{
                  ...frame,
                  border: `${1 / (scale || 1)}px solid hsl(var(--primary))`,
                  background: "hsl(var(--primary) / 0.15)",
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
