// Runs each plugin against a fake `figma` object. Run with: node --test
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const zlib = require("node:zlib");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const MIXED = Symbol("mixed");
const solid = (r, g, b) => ({ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r, g, b }, boundVariables: {} });
const segment = (characters, style) => ({
  characters,
  start: 0,
  end: characters.length,
  fontName: { family: "Inter", style },
  fontSize: 16,
  fontWeight: style === "Bold" ? 700 : 400,
  lineHeight: { unit: "AUTO" },
  letterSpacing: { unit: "PERCENT", value: 0 },
  fills: [solid(0, 0, 0)],
  textCase: "ORIGINAL",
  textDecoration: "NONE",
});

function textNode(id, segments) {
  const mixed = segments.length > 1;
  return {
    id,
    name: "Title",
    type: "TEXT",
    characters: segments.map((s) => s.characters).join(""),
    fontName: mixed ? MIXED : segments[0].fontName,
    fontSize: 16,
    fills: [solid(0, 0, 0)],
    textStyleId: "S:long-id,1:1",
    getStyledTextSegments: () => segments,
  };
}

function frameNode(children) {
  return {
    id: "1:1",
    name: "Home / Main",
    type: "FRAME",
    x: 0,
    y: 10.123456,
    width: 375,
    height: 812,
    rotation: 0,
    visible: true,
    opacity: 0.5,
    layoutMode: "VERTICAL",
    itemSpacing: 8,
    paddingTop: 16,
    paddingRight: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    topLeftRadius: 8,
    topRightRadius: 8,
    bottomRightRadius: 0,
    bottomLeftRadius: 0,
    strokes: [],
    strokeWeight: 1,
    effects: [],
    fills: [
      { ...solid(1, 1, 1), boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1" } } },
      { type: "IMAGE", visible: true, imageHash: "abc", scaleMode: "FILL" },
    ],
    children,
    exportAsync: async () => PNG,
  };
}

async function runExport(plugin, selection) {
  let done;
  const figma = {
    editorType: "figma",
    root: { name: "File" },
    currentPage: { selection },
    showUI() {},
    on() {},
    ui: {
      postMessage(message) {
        if (message.type === "error") throw new Error(message.message);
        if (message.type === "done") done = message;
      },
    },
    getImageByHash: () => ({ getBytesAsync: async () => PNG }),
    getLocalPaintStylesAsync: async () => [{ id: "S:paint", name: "Brand", paints: [solid(1, 0, 0)] }],
    getLocalTextStylesAsync: async () => [
      { id: "S:long-id,1:1", name: "Heading", fontName: { family: "Inter", style: "Bold" }, fontSize: 24 },
    ],
    getLocalEffectStylesAsync: async () => [],
    variables: {
      getLocalVariableCollectionsAsync: async () => [{ id: "C:1", name: "Theme", modes: [] }],
      getLocalVariablesAsync: async () => [
        {
          id: "VariableID:1",
          name: "surface",
          variableCollectionId: "C:1",
          resolvedType: "COLOR",
          valuesByMode: { "1:0": { r: 1, g: 1, b: 1, a: 0.5 } },
        },
      ],
    },
  };
  vm.runInNewContext(read(`${plugin}/code.js`), { figma, __html__: "" });
  await figma.ui.onmessage({ type: "export" });
  const files = new Map(done.files.map((file) => [file.path, file.content]));
  const json = (name) => JSON.parse(files.get(name));
  return { done, files, json };
}

for (const plugin of ["figma", "figjam"]) {
  test(`${plugin}: writes separate, parseable files`, async () => {
    const { done, files, json } = await runExport(plugin, [frameNode([])]);
    assert.equal(done.frameCount, 1);
    assert.equal(done.warningCount, 0);
    assert.deepEqual([...files.keys()].sort(), [
      "frames/1-home-main.json",
      "images/abc.png",
      "index.json",
      "previews/1-home-main.png",
      "tokens.json",
    ]);
    assert.equal(json("index.json").frames[0].preview, "previews/1-home-main.png");
    assert.equal(files.get("previews/1-home-main.png"), PNG);
  });

  test(`${plugin}: drops defaults and shortens values`, async () => {
    const { json } = await runExport(plugin, [frameNode([])]);
    assert.deepEqual(json("frames/1-home-main.json").frame, {
      id: "1:1",
      name: "Home / Main",
      type: "FRAME",
      opacity: 0.5,
      layoutMode: "VERTICAL",
      itemSpacing: 8,
      cornerRadius: [8, 8, 0, 0],
      fills: [
        { type: "SOLID", color: "#FFFFFF", boundVariables: { color: { var: "surface" } } },
        { type: "IMAGE", scaleMode: "FILL", image: "images/abc.png" },
      ],
      pos: [0, 10.1235],
      size: [375, 812],
      padding: [16, 0, 0, 0],
    });
  });

  test(`${plugin}: keeps styled text without repeating it`, async () => {
    const children = [
      textNode("2:1", [segment("Hello", "Regular")]),
      textNode("2:2", [segment("Big ", "Bold"), segment("news", "Regular")]),
      textNode("2:3", [segment("Again", "Regular")]),
    ];
    const { json } = await runExport(plugin, [frameNode(children)]);
    const { shared, frame } = json("frames/1-home-main.json");
    const [single, styled, again] = frame.children;

    assert.equal(single.characters, "Hello");
    assert.equal(single.textSegments, undefined);
    assert.equal(single.textStyleId, "Heading");
    assert.equal(single.font, again.font);
    assert.deepEqual(shared[single.font], { family: "Inter", style: "Regular", size: 16 });

    assert.equal(styled.characters, undefined);
    assert.equal(styled.font, undefined);
    assert.equal(styled.textSegments.map((s) => s.characters).join(""), "Big news");
    const bold = styled.textSegments[0].font;
    assert.deepEqual(shared[bold] || bold, { family: "Inter", style: "Bold", size: 16, weight: 700 });
  });

  test(`${plugin}: names styles and variables in tokens.json`, async () => {
    const { json } = await runExport(plugin, [frameNode([])]);
    const tokens = json("tokens.json");
    assert.deepEqual(tokens.paintStyles, [{ id: "S:paint", name: "Brand", paints: ["#FF0000"] }]);
    assert.equal(tokens.variables[0].collectionId, "Theme");
    assert.equal(tokens.variables[0].valuesByMode["1:0"], "#FFFFFF80");
  });

  test(`${plugin}: stores a repeated icon once and puts one node per line`, async () => {
    const icon = (id) => ({ id, name: "Arrow", type: "VECTOR", exportAsync: async () => "<svg/>" });
    const { files, json } = await runExport(plugin, [frameNode([icon("3:1"), icon("3:2")])]);
    const children = json("frames/1-home-main.json").frame.children;
    assert.deepEqual(children.map((child) => child.svg), ["svg/1-arrow.svg", "svg/1-arrow.svg"]);
    assert.equal(files.get("svg/1-arrow.svg"), "<svg/>");
    const lines = files.get("frames/1-home-main.json").split("\n");
    assert.equal(lines.filter((line) => line.includes('"type":"VECTOR"')).length, 2);
  });

  test(`${plugin}: keeps table cells and their text`, async () => {
    const text = {
      characters: "Cell",
      fontName: { family: "Inter", style: "Regular" },
      fontSize: 16,
      getStyledTextSegments: () => [segment("Cell", "Regular")],
    };
    const table = { id: "4:1", name: "Table", type: "TABLE", numRows: 1, numColumns: 1, cellAt: () => ({ fills: [], text }) };
    const { json } = await runExport(plugin, [frameNode([table])]);
    const cell = json("frames/1-home-main.json").frame.children[0].cells[0][0];
    assert.equal(cell.text.characters, "Cell");
    assert.deepEqual(cell.text.fills, ["#000000"]);
  });

  test(`${plugin}: the ZIP holds every file with valid checksums`, async () => {
    const script = read(`${plugin}/ui.html`).match(/<script>([\s\S]*)<\/script>/)[1];
    const context = { document: { getElementById: () => ({}) }, window: {}, Blob, TextEncoder };
    vm.createContext(context);
    vm.runInContext(script, context);

    const files = [
      { path: "index.json", content: '{"name":"é"}' },
      { path: "images/a.png", content: PNG },
    ];
    const zip = Buffer.from(await context.createZip(files).arrayBuffer());

    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    assert.equal(zip.readUInt16LE(end + 10), files.length);
    let entry = zip.readUInt32LE(end + 16);
    for (const file of files) {
      assert.equal(zip.readUInt32LE(entry), 0x02014b50);
      const size = zip.readUInt32LE(entry + 24);
      const nameLength = zip.readUInt16LE(entry + 28);
      const local = zip.readUInt32LE(entry + 42);
      assert.equal(zip.toString("utf8", entry + 46, entry + 46 + nameLength), file.path);
      assert.equal(zip.readUInt32LE(local), 0x04034b50);
      const start = local + 30 + nameLength;
      const data = zip.subarray(start, start + size);
      assert.deepEqual(data, Buffer.from(file.content));
      assert.equal(zip.readUInt32LE(entry + 16), zlib.crc32(data));
      entry += 46 + nameLength;
    }
  });
}
