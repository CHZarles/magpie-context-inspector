import { eventLabels } from "./trajectory.js";

export function deriveTimeline(events, mode) {
  const spans = [];
  const turns = [];
  for (const event of events) {
    const { id, kind, startedAt, durationMs } = event;
    const start = mode === "sequence" ? spans.length : startedAt;
    if (!Number.isFinite(start)) continue;
    if (kind === "turn") { turns.push({ start, label: event.text }); continue; }
    const end = start + (mode === "sequence" ? 1 : mode === "time" ? 0 : Math.max(0, durationMs ?? 0));
    const lane = kind === "tool" ? 2 : ["request", "assistant", "compaction"].includes(kind) ? 1 : 0;
    spans.push({ id, kind, lane, start, end, event });
  }
  if (!spans.length) return { start: 0, end: 1, spans, turns: [] };
  if (mode === "duration") {
    let coveredUntil = null;
    let removedIdle = 0;
    const points = [...spans, ...turns].sort((left, right) => left.start - right.start || (left.end ?? left.start) - (right.end ?? right.start));
    for (const point of points) {
      const { start, end = start } = point;
      if (coveredUntil !== null && start > coveredUntil) removedIdle += start - coveredUntil;
      coveredUntil = Math.max(coveredUntil ?? end, end);
      point.start -= removedIdle;
      if (point.end != null) point.end -= removedIdle;
    }
  }
  let start = Infinity;
  let end = -Infinity;
  for (const span of spans) { start = Math.min(start, span.start); end = Math.max(end, span.end); }
  return { start, end: Math.max(start + 1, end), spans, turns };
}

export function focusIndexes(spans, range) {
  return range ? new Set(spans.filter((span) => span.start <= range.end && span.end >= range.start).map((span) => span.id)) : null;
}

export function setupOverview(track, tooltip, select, onRange) {
  let model = deriveTimeline([], "sequence");
  let viewport = model;
  let range = null;
  let drag = null;
  let hoverTimer;
  let selected = null;
  let signature;
  const marks = document.createElement("div");
  const selection = document.createElement("div");
  selection.className = "overview-selection hidden";
  track.replaceChildren(marks, selection);

  const fraction = (pixel) => Math.min(1, Math.max(0, (pixel - track.getBoundingClientRect().left) / Math.max(1, track.clientWidth)));
  const domainAt = (pixel) => viewport.start + fraction(pixel) * (viewport.end - viewport.start);
  const percent = (value) => (value - viewport.start) / (viewport.end - viewport.start) * 100;
  function zoom(start, width) {
    const edge = Math.max(model.start, Math.min(model.end - width, start));
    viewport = { start: edge, end: edge + width };
    render();
  }
  function drawRange(next) {
    selection.classList.toggle("hidden", !next);
    if (!next) return;
    selection.style.left = `${percent(next.start)}%`;
    selection.style.width = `max(2px, ${percent(next.end) - percent(next.start)}%)`;
  }
  function tooltipFor(event, mark) {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      const time = Number.isFinite(event.startedAt) ? new Date(event.startedAt).toLocaleTimeString(undefined, { hour12: false, fractionalSecondDigits: 3 }) : "时间未知";
      const duration = event.durationMs == null ? "" : ` · ${event.durationMs.toLocaleString()} ms`;
      tooltip.textContent = `${eventLabels[event.kind]} · #${event.requestNumber} · ${time}${duration} · ${event.text.slice(0, 140)}`;
      tooltip.classList.remove("hidden");
      const bounds = mark.getBoundingClientRect();
      tooltip.style.left = `${Math.max(4, Math.min(bounds.left, innerWidth - tooltip.offsetWidth - 4))}px`;
      tooltip.style.top = `${bounds.bottom + 5}px`;
    }, 500);
  }
  function clearTooltip() {
    clearTimeout(hoverTimer);
    tooltip.classList.add("hidden");
  }
  function render() {
    clearTooltip();
    const fragment = document.createDocumentFragment();
    for (const turn of model.turns) {
      if (turn.start < viewport.start || turn.start > viewport.end) continue;
      const line = document.createElement("span");
      line.className = "overview-turn";
      line.style.left = `${percent(turn.start)}%`;
      line.title = turn.label.slice(0, 140);
      fragment.append(line);
    }
    for (const span of model.spans) {
      if (span.start > viewport.end || span.end < viewport.start) continue;
      const button = document.createElement("button");
      const left = Math.max(0, Math.min(100, percent(span.start)));
      const width = Math.min(100, percent(span.end)) - left;
      button.className = `overview-mark tag-${span.kind}${span.event.isError || span.event.call?.result?.isError ? " timeline-error" : ""}`;
      button.dataset.event = span.id;
      button.style.cssText = `--lane:${span.lane};left:min(calc(100% - 3px),${left}%);width:max(3px,${width}%);`;
      button.setAttribute("aria-label", `${eventLabels[span.kind]} · 请求 #${span.event.requestNumber} · ${span.event.text.slice(0, 80)}`);
      button.setAttribute("aria-pressed", String(span.id === selected));
      button.onpointerenter = () => tooltipFor(span.event, button);
      button.onpointerleave = clearTooltip;
      fragment.append(button);
    }
    marks.replaceChildren(fragment);
    drawRange(range);
  }
  track.onclick = (event) => {
    const id = event.target.closest("[data-event]")?.dataset.event;
    if (id) select(id);
  };
  track.addEventListener("wheel", (event) => {
    if (!model.spans.length || !event.deltaY) return;
    event.preventDefault();
    const width = viewport.end - viewport.start;
    const fullWidth = model.end - model.start;
    const next = Math.max(Math.min(1, fullWidth), Math.min(fullWidth, width * Math.exp(Math.sign(event.deltaY) * .22)));
    zoom(domainAt(event.clientX) - fraction(event.clientX) * next, next);
  }, { passive: false });
  track.oncontextmenu = (event) => event.preventDefault();
  track.onpointerdown = (event) => {
    if (![0, 2].includes(event.button) || !model.spans.length) return;
    drag = { id: event.pointerId, button: event.button, pixel: event.clientX, value: domainAt(event.clientX), start: viewport.start, width: viewport.end - viewport.start, moved: false };
    clearTooltip();
  };
  track.onpointermove = (event) => {
    if (!drag || drag.id !== event.pointerId || (!drag.moved && Math.abs(event.clientX - drag.pixel) < 4)) return;
    if (!drag.moved) track.setPointerCapture(event.pointerId);
    drag.moved = true;
    if (drag.button === 2) zoom(drag.start + (drag.pixel - event.clientX) / Math.max(1, track.clientWidth) * drag.width, drag.width);
    else drawRange(dragRange(event));
  };
  const dragRange = (event) => {
    const current = domainAt(event.clientX);
    return { start: Math.min(drag.value, current), end: Math.max(drag.value, current) };
  };
  track.onpointerup = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.button === 2 && !drag.moved) clear();
    if (drag.button === 0 && drag.moved) {
      range = dragRange(event);
      drawRange(range);
      onRange(focusIndexes(model.spans, range));
    }
    drag = null;
  };
  track.onpointercancel = () => { drag = null; drawRange(range); };

  function clear() {
    if (!range) return;
    range = null;
    drawRange(null);
    onRange(null);
  }

  return {
    clear,
    update(events, mode, reset) {
      const next = deriveTimeline(events, mode);
      const key = JSON.stringify([mode, next.spans.map(({ id, start, end, event }) => [id, start, end, event.startedAt, event.durationMs, event.requestNumber, event.text.slice(0, 140), event.isError, event.call?.result?.isError]), next.turns]);
      if (!reset && key === signature) return;
      signature = key;
      const full = reset || (viewport.start === model.start && viewport.end === model.end);
      const width = viewport.end - viewport.start;
      model = next;
      if (reset) range = null;
      if (full || width >= model.end - model.start) { viewport = model; render(); }
      else zoom(viewport.start, width);
      onRange(focusIndexes(model.spans, range));
    },
    select(id) {
      selected = id;
      marks.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
      if (id) marks.querySelector(`[data-event="${CSS.escape(id)}"]`)?.setAttribute("aria-pressed", "true");
    },
  };
}
