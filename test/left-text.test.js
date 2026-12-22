const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const { Guard } = require("../app/controls/guard");
const { cost } = require("../app/controls/cost");

const size = { width: 720, height: 450 };
const bounds = { x: 0, y: 0, width: 1440, height: 900 };
const pictures = new Map();

function nativeImage(bitmap, { width, height }) {
  return {
    isEmpty: () => !bitmap.length,
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap,
    crop(r) {
      assert(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0);
      assert(r.x + r.width <= width && r.y + r.height <= height);
      const out = Buffer.alloc(r.width * r.height * 4);
      for (let y = 0; y < r.height; y++) {
        const from = ((r.y + y) * width + r.x) * 4;
        bitmap.copy(out, y * r.width * 4, from, from + r.width * 4);
      }
      return nativeImage(out, r);
    },
  };
}

function loadReview() {
  const filename = require.resolve("../app/controls/review");
  const load = createRequire(filename);
  const electron = {
    nativeImage: {
      createFromDataURL: (url) => nativeImage(pictures.get(url), size),
    },
  };
  const module = { exports: {} };
  compileFunction(
    readFileSync(filename, "utf8"),
    ["require", "module", "__dirname"],
    { filename },
  )(
    (name) =>
      name === "electron"
        ? electron
        : name === "../visibility"
          ? { everywhere() {}, onTop() {} }
          : load(name),
    module,
    "",
  );
  return module.exports;
}

const { patchMatches, leftText } = loadReview();

const box = (x, y, width, height) => ({ x, y, width, height });
const toArea = (r) => ({
  x: (r.x * 1000) / bounds.width,
  y: (r.y * 1000) / bounds.height,
  w: (r.width * 1000) / bounds.width,
  h: (r.height * 1000) / bounds.height,
});

function makePicture(bg, rects = []) {
  const key = JSON.stringify({ bg, rects });
  if (!pictures.has(key)) {
    const bitmap = Buffer.alloc(size.width * size.height * 4, bg);
    for (const [x, y, w, h, shade] of rects) {
      for (let py = y; py < y + h; py++) {
        if (py < 0 || py >= size.height) continue;
        const start = Math.max(0, x);
        const end = Math.min(size.width, x + w);
        if (start < end)
          bitmap.fill(
            shade,
            (py * size.width + start) * 4,
            (py * size.width + end) * 4,
          );
      }
    }
    pictures.set(key, bitmap);
  }
  return key;
}

function makeDesk({ field, bg = 240, rects = [] }) {
  const browser = box(0, 30, 1200, 860);
  let current = makePicture(bg, rects);
  const guard = new Guard({
    bounds: () => bounds,
    access: {
      close() {},
      run: async () => null,
      focus: async () => ({ window: "browser", frame: browser, field }),
    },
    read: async () => current,
    patchMatches,
    leftText,
    approve: async () => true,
    showLabel() {},
    delay: async () => {},
    reviewMode: () => "matters",
    front: () => ({ id: "com.google.Chrome" }),
    clicks: () => 0,
    strokes: () => 0,
  });
  return {
    guard,
    setPicture(nextRects) {
      current = makePicture(bg, nextRects);
      return current;
    },
    async look() {
      guard.saw(current);
      await guard.observe(current);
      await guard.observation.focus;
      return current;
    },
  };
}

// Field is 600x40 screen units -> 300x20 px in the 720x450 bitmap at (100, 100)..(400, 120).
const field = { id: "input", ...box(200, 200, 600, 40) };
const area = toArea(field);

test("animation alone inside a focused field does not pass as successful typing", async () => {
  const desk = makeDesk({ field });
  const before = await desk.look();
  const type = { action: "type", text: "hello world", effect: "none" };
  const enter = { action: "press", text: "enter", effect: "none" };

  await desk.guard.before(type, async () => {});

  // 1 px x 24 px animated bar inside the field, well below patchMatches limit.
  const after = desk.setPicture([[110, 118, 24, 1, 20]]);
  assert.equal(patchMatches(before, after, type, area), true);
  assert.equal(leftText(before, after, area, type.text), false);

  await desk.guard.after(type, enter, { settle: true });
  assert.equal(desk.guard.unverified, true);
  assert.equal(cost(enter, { app: { id: "com.google.Chrome" } }), null);
  await assert.rejects(
    desk.guard.before(enter, async () => {}),
    /Waiting/,
  );
});

test("loading bar at top, middle, or bottom edge does not count as typed", async () => {
  for (const [label, rect] of [
    ["top edge", [110, 100, 24, 1, 20]],
    ["middle", [110, 110, 24, 1, 20]],
    ["bottom edge", [110, 119, 24, 1, 20]],
    ["inside bottom", [110, 118, 24, 1, 20]],
  ]) {
    const desk = makeDesk({ field });
    const before = await desk.look();
    const type = { action: "type", text: "hello world", effect: "none" };
    await desk.guard.before(type, async () => {});
    const after = desk.setPicture([rect]);
    assert.equal(patchMatches(before, after, type, area), true, label);
    assert.equal(leftText(before, after, area, type.text), false, label);
    await desk.guard.after(type, null, { settle: true });
    assert.equal(desk.guard.unverified, true, label);
  }
});

test("focus border around the field does not count as typed", async () => {
  const desk = makeDesk({ field });
  const before = await desk.look();
  const type = { action: "type", text: "hello world", effect: "none" };
  await desk.guard.before(type, async () => {});
  // Top and bottom 1 px border segments along the exact outer edge of the field
  // (30 + 30 = 60 px < 78 px patchMatches limit).
  const after = desk.setPicture([
    [100, 100, 30, 1, 20],
    [100, 119, 30, 1, 20],
  ]);
  assert.equal(patchMatches(before, after, type, area), true);
  assert.equal(leftText(before, after, area, type.text), false);
  await desk.guard.after(type, null, { settle: true });
  assert.equal(desk.guard.unverified, true);
});

test("real text near the field edges still counts as typed", async () => {
  for (const [label, rect] of [
    ["near top edge", [102, 101, 24, 3, 20]],
    ["near bottom edge", [102, 116, 24, 3, 20]],
    ["near left edge", [101, 107, 16, 4, 20]],
    ["near right edge", [383, 107, 16, 4, 20]],
  ]) {
    const desk = makeDesk({ field });
    await desk.look();
    const type = { action: "type", text: "hello", effect: "none" };
    await desk.guard.before(type, async () => {});
    desk.setPicture([rect]);
    await desk.guard.after(type, null, { settle: true });
    assert.equal(desk.guard.unverified, false, label);
  }
});

test("real short and long text still count as typed", async () => {
  for (const [text, rect] of [
    ["5", [106, 106, 6, 6, 20]],
    ["ok", [106, 106, 12, 6, 20]],
    ["See you at 5 tomorrow", [106, 106, 60, 2, 20]],
  ]) {
    const desk = makeDesk({ field });
    await desk.look();
    const type = { action: "type", text, effect: "none" };
    await desk.guard.before(type, async () => {});
    desk.setPicture([rect]);
    await desk.guard.after(type, null, { settle: true });
    assert.equal(desk.guard.unverified, false, text);
  }
});

test("dark mode rejects 1 px animation and accepts real text", async () => {
  const animDesk = makeDesk({ field, bg: 25 });
  await animDesk.look();
  const type = { action: "type", text: "hello world", effect: "none" };
  await animDesk.guard.before(type, async () => {});
  animDesk.setPicture([[110, 110, 24, 1, 230]]);
  await animDesk.guard.after(type, null, { settle: true });
  assert.equal(animDesk.guard.unverified, true);

  const textDesk = makeDesk({ field, bg: 25 });
  await textDesk.look();
  await textDesk.guard.before(type, async () => {});
  textDesk.setPicture([[106, 106, 18, 4, 230]]);
  await textDesk.guard.after(type, null, { settle: true });
  assert.equal(textDesk.guard.unverified, false);
});
