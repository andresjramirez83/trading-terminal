// From frontend, run node --experimental-strip-types --test tests/vela-line-angles.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { lineAngleLayer, lineLabelEvents, setLineLabels } from "../src/components/chart/vela/VelaLineAngles.ts";

// The logical axis is in bars. Every bar maps to ten screen pixels initially.
function chart() {
  const draws = [];
  const host = {};
  const ctx = {
    canvas: { width: 800, height: 500 },
    save() {}, restore() {}, scale() {}, stroke() {}, fill() {}, beginPath() {}, roundRect() {},
    clearRect() { draws.length = 0; },
    measureText(text) { return {width: text.length * 6}; },
    fillText(text, x, y) { draws.push({text, x, y}); },
  };
  const layer = lineAngleLayer.create();
  layer.mount({closest: () => host, getContext: () => ctx});
  const events = lineLabelEvents(host);
  const render = (zoom = 10, barInterval = 300000) => layer.render({
    coords: {
      barInterval, width: 800, dpr: 1,
      timeToLogical: time => time,
      timeToX: time => time * zoom,
      priceToY: price => 500 - price,
    },
    scale: {}, bounds: {top: 0, height: 500},
  });
  render();
  return {events, render, draws, mode: name => setLineLabels(host, name),
          labels: () => draws.map(x => x.text), destroy: () => layer.destroy()};
}

function line(x1, p1, x2, p2, type = "trendline") {
  return { paneId: "price", type, visible: true, style: {lineColor: "#33bdff"},
    anchors: [{time: x1, price: p1}, {time: x2, price: p2}] };
}

test("previews the actual mouse angle, including nonstandard inclinations, then clears on cancel", () => {
  const c = chart();
  for (const angle of [45, 35, 10, 0, -17.9, -18.1, -63.4]) {
    c.events.preview({doc: line(12, 250, 22, 250 + Math.tan(angle * Math.PI / 180) * 100)});
    assert.deepEqual(c.labels(), [angle.toFixed(1) + "°"]);
  }
  c.events.preview({doc: null});
  assert.deepEqual(c.labels(), []);
});

test("history, restore, edits, cancellation and deletion do not change the source drawing", () => {
  const c = chart();
  const original = line(12, 250, 22, 150);
  const before = JSON.stringify(original);
  c.events.update([original]);
  c.events.preview({doc: line(12, 250, 22, 350)});
  assert.deepEqual(c.labels(), ["-45.0°", "45.0°"]);
  c.events.preview({doc: null});
  assert.deepEqual(c.labels(), ["-45.0°"]);
  c.events.update([line(12, 250, 22, 250)]);
  assert.deepEqual(c.labels(), ["0.0°"]);
  c.events.update([]);
  assert.deepEqual(c.labels(), []);
  assert.equal(JSON.stringify(original), before);
});

test("zoom changes screen angle, not signed dollars/bar. Reversing endpoints preserves both", () => {
  const c = chart();
  c.mode("both");
  c.events.update([line(10, 200, 20, 100)]);
  assert.deepEqual(c.labels(), ["-45.0° · −$10.00/bar"]);
  c.render(20);
  assert.deepEqual(c.labels(), ["-26.6° · −$10.00/bar"]);
  c.events.update([line(20, 100, 10, 200)]);
  assert.deepEqual(c.labels(), ["-26.6° · −$10.00/bar"]);
  c.events.update([line(10, 0.215, 20, 0.204)]);
  assert.match(c.labels()[0], /−\$0\.00110\/bar$/);
  c.mode("off");
  assert.deepEqual(c.labels(), []);
  c.mode("angle");
  assert.equal(c.labels()[0], "0.0°");
});

test("skips orders, built-in Trend Angle, studies, hidden lines and other panes", () => {
  const c = chart(), a = line(12, 250, 22, 350);
  c.events.update([{...a, visible: false}, {...a, type: "adaline.orders.target"}, {...a, type: "trendangle"},
    {...a, type: "adaline.studies.v1"}, {...a, paneId: "volume"}, {...a, showOn: ["60"]}]);
  assert.deepEqual(c.labels(), []);
  c.render(10, 3600000);
  assert.deepEqual(c.labels(), ["45.0°"]);
});

test("horizontal, vertical and incomplete geometry stay finite", () => {
  const c = chart();
  c.events.update([line(15, 230, 15, 300), line(11, 230, 11, 230), line(4, 180, 8, 180),
    {...line(15, 230, 20, 180), anchors: []}, line(NaN, 180, 15, 200)]);
  assert.deepEqual(c.labels(), ["90.0°", "0.0°"]);
  c.events.update(["vline","hline","hray"].map(type => ({...line(10, 240, 20, 140, type),
    anchors: [{time:10, price:240}]})));
  assert.deepEqual(c.labels(), ["90.0°", "0.0°", "0.0°"]);
});

test("clips extensions and keeps visible labels inside the price pane", () => {
  const c = chart(), outside = line(-20, 100, -10, 111);
  c.events.update([outside, {...outside, type: "ray"}, {...outside, type: "extendedline"},
    {...outside, style:{extendRight:true}}, line(5, 502, 15, 502), line(36, 499, 46, 499, "arrow")]);
  assert.deepEqual(c.labels(), ["6.3°","6.3°","6.3°","0.0°"]);
  assert.ok(c.draws.every(({x,y}) => x > 0 && x < 800 && y >= 10 && y <= 490));
});

test("viewports stay independent and teardown leaves no live preview", () => {
  const a = chart(), b = chart();
  a.events.preview({doc:line(12, 250, 22, 350)});
  b.events.update([line(12, 250, 22, 150)]);
  a.events.clear();
  a.destroy();
  a.events.preview({doc:line(10, 150, 20, 250)});
  assert.deepEqual(a.labels(), []);
  assert.deepEqual(b.labels(), ["-45.0°"]);
});
