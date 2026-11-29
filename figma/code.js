// Read-only: this plugin never changes the design. It collects the selected frames and hands
// them to ui.html, which saves them as a ZIP of small JSON, image and SVG files.

const FIELDS = [
  // Size and position
  "x", "y", "width", "height", "rotation", "constraints",
  // Auto layout
  "layoutMode", "layoutWrap", "layoutAlign", "layoutGrow", "layoutPositioning",
  "layoutSizingHorizontal", "layoutSizingVertical",
  "primaryAxisAlignItems", "counterAxisAlignItems", "primaryAxisSizingMode", "counterAxisSizingMode",
  "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing", "counterAxisSpacing",
  "minWidth", "maxWidth", "minHeight", "maxHeight", "clipsContent",
  // Appearance
  "visible", "opacity", "blendMode", "fills", "strokes", "strokeWeight", "strokeAlign", "dashPattern",
  "cornerRadius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius",
  "effects", "fillStyleId", "strokeStyleId", "effectStyleId", "textStyleId", "boundVariables",
  // Text
  "characters", "fontName", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
  "textAlignHorizontal", "textAlignVertical", "textCase", "textDecoration", "textAutoResize",
  // Components
  "variantProperties", "componentProperties",
  // FigJam: shapes, connectors, stickies, code blocks, tables
  "shapeType", "authorName", "authorVisible", "isWideWidth",
  "connectorStart", "connectorEnd", "connectorLineType", "connectorStartStrokeCap", "connectorEndStrokeCap",
  "code", "codeLanguage", "numRows", "numColumns",
];

const SHAPE_TYPES = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "POLYGON", "HIGHLIGHT"];
const CONTAINER_TYPES = ["FRAME", "GROUP", "COMPONENT", "INSTANCE", "SECTION"];
const TEXT_SEGMENT_FIELDS = [
  "fontName", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "fills", "textCase", "textDecoration",
];
// FigJam stickies, shapes with text, connector labels and table cells keep their text in a
// `text` sublayer instead of being TEXT nodes
const TEXT_SUBLAYER_FIELDS = [
  "characters", "fontName", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
  "textCase", "textDecoration", "fills",
];

// Makes a value JSON-safe. Figma marks properties that differ across a text run with a symbol.
function clean(value) {
  if (typeof value === "symbol") return "mixed";
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clean);
  const result = {};
  for (const key of Object.keys(value)) result[key] = clean(value[key]);
  return result;
}

function hasImageFill(node) {
  return Array.isArray(node.fills) && node.fills.some((fill) => fill.type === "IMAGE");
}

// Icons and logos: a shape, or a container holding nothing but shapes
function isVectorOnly(node) {
  if (hasImageFill(node)) return false;
  if (SHAPE_TYPES.includes(node.type)) return true;
  return (
    CONTAINER_TYPES.includes(node.type) &&
    Array.isArray(node.children) &&
    node.children.length > 0 &&
    node.children.every(isVectorOnly)
  );
}

// ---------------------------------------------------------------------------------------------
// Compact output. Everything from here to createExport only changes how the export is written,
// so that it costs fewer tokens to read. It is the same in both plugins.

// A node field that is missing from the export has this value
const NODE_DEFAULTS = {
  visible: true, opacity: 1, blendMode: "PASS_THROUGH", rotation: 0,
  constraints: { horizontal: "MIN", vertical: "MIN" },
  layoutMode: "NONE", layoutWrap: "NO_WRAP", layoutAlign: "INHERIT", layoutGrow: 0, layoutPositioning: "AUTO",
  layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED",
  primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN",
  primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "FIXED",
  itemSpacing: 0, clipsContent: false, strokeWeight: 1, strokeAlign: "INSIDE", cornerRadius: 0,
  textAlignHorizontal: "LEFT", textAlignVertical: "TOP", textAutoResize: "NONE",
  textCase: "ORIGINAL", textDecoration: "NONE", authorVisible: false, isWideWidth: false,
};
// These have no effect on a node without auto layout
const AUTO_LAYOUT_FIELDS = [
  "layoutWrap", "primaryAxisAlignItems", "counterAxisAlignItems", "primaryAxisSizingMode",
  "counterAxisSizingMode", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "itemSpacing", "counterAxisSpacing",
];
const PADDING_FIELDS = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"];
const CORNER_FIELDS = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"];
const STYLE_ID_FIELDS = ["fillStyleId", "strokeStyleId", "effectStyleId", "textStyleId"];
// Values of these fields that repeat inside a frame are written once, in "shared"
const SHARED_FIELDS = ["fills", "strokes", "effects", "font", "constraints"];

const NOTES = [
  "Read this file first, then only the frame files you need. tokens.json holds local styles and variables.",
  "A missing node field has the value in 'defaults'. Missing fills, strokes, effects or characters mean none. Missing padding is 0, and missing minimum or maximum sizes are unset.",
  "pos is [x, y]. size is [width, height]. padding is [top, right, bottom, left]. cornerRadius as a list is [topLeft, topRight, bottomRight, bottomLeft].",
  "Colors are #RRGGBB or #RRGGBBAA. In paints and effects, a missing visible is true, opacity is 1 and blendMode is NORMAL. A paint written as a color string is a solid paint with those values.",
  "font: a missing weight is 400, lineHeight is AUTO and letterSpacing is 0. Numbers are pixels, strings ending in % are percentages.",
  "When a text has textSegments, its full text is the segments' characters joined, and its text styling is in the segments.",
  "A string like $1 in fills, strokes, effects, font or constraints refers to 'shared' at the top of that frame file.",
  "Style ID fields and {var: ...} hold names listed in tokens.json. Raw IDs there belong to styles or variables that are not local to the file.",
  "A node with an svg field is drawn entirely by that file, so its layers are not listed. Image paints and svg fields hold paths inside this export.",
];

function isColor(value) {
  return (
    typeof value.r === "number" && typeof value.g === "number" && typeof value.b === "number" &&
    Object.keys(value).every((key) => ["r", "g", "b", "a"].includes(key))
  );
}

function toHex(color) {
  const channels = [color.r, color.g, color.b];
  if (typeof color.a === "number" && color.a < 1) channels.push(color.a);
  const hex = channels.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0"));
  return "#" + hex.join("").toUpperCase();
}

function isEmpty(value) {
  if (value === null || value === undefined || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

// Shortens colors, long decimals and variable references anywhere inside a value
function compactValue(value, names) {
  if (typeof value === "number") return Math.round(value * 10000) / 10000;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => compactValue(item, names));
  if (isColor(value)) return toHex(value);
  if (value.type === "VARIABLE_ALIAS") return { var: names.get(value.id) || value.id };
  const result = {};
  for (const key of Object.keys(value)) {
    if (key === "boundVariables" && isEmpty(value[key])) continue;
    result[key] = compactValue(value[key], names);
  }
  return result;
}

function compactPaint(paint, context) {
  const result = compactValue(paint, context.names);
  if (result.visible === true) delete result.visible;
  if (result.opacity === 1) delete result.opacity;
  if (result.blendMode === "NORMAL") delete result.blendMode;
  const path = context.imagePaths.get(result.imageHash);
  if (path) {
    delete result.imageHash;
    result.image = path;
  }
  const isPlainColor = result.type === "SOLID" && result.color && Object.keys(result).length === 2;
  return isPlainColor ? result.color : result;
}

function compactEffect(effect, context) {
  const result = compactValue(effect, context.names);
  if (result.visible === true) delete result.visible;
  if (result.blendMode === "NORMAL") delete result.blendMode;
  if (result.showShadowBehindNode === false) delete result.showShadowBehindNode;
  return result;
}

// Line height and letter spacing: a number is pixels, "150%" is a percentage
function compactMeasure(measure) {
  if (typeof measure !== "object" || measure === null) return measure;
  if (measure.unit === "AUTO") return undefined;
  const value = compactValue(measure.value);
  return measure.unit === "PERCENT" ? value + "%" : value;
}

function groupFont(target) {
  const font = {};
  if (typeof target.fontName === "string") font.family = target.fontName;
  else Object.assign(font, target.fontName);
  if (target.fontSize !== undefined) font.size = target.fontSize;
  if (target.fontWeight !== undefined && target.fontWeight !== 400) font.weight = target.fontWeight;
  const lineHeight = compactMeasure(target.lineHeight);
  if (lineHeight !== undefined) font.lineHeight = lineHeight;
  const letterSpacing = compactMeasure(target.letterSpacing);
  if (letterSpacing !== undefined && letterSpacing !== 0 && letterSpacing !== "0%") {
    font.letterSpacing = letterSpacing;
  }
  for (const key of ["fontName", "fontSize", "fontWeight", "lineHeight", "letterSpacing"]) delete target[key];
  if (!isEmpty(font)) target.font = font;
}

// A single segment repeats the text's own styling. Several segments replace it.
function mergeTextSegments(target) {
  const segments = target.textSegments;
  if (!Array.isArray(segments)) return;
  if (segments.length > 1) {
    delete target.characters;
    for (const field of TEXT_SEGMENT_FIELDS) delete target[field];
    for (const segment of segments) {
      delete segment.start;
      delete segment.end;
    }
    return;
  }
  if (segments.length === 1) {
    for (const field of TEXT_SEGMENT_FIELDS) {
      if (field in segments[0]) target[field] = segments[0][field];
    }
  }
  delete target.textSegments;
}

function groupNodeFields(node) {
  if (!node.layoutMode || node.layoutMode === "NONE") {
    for (const field of AUTO_LAYOUT_FIELDS) delete node[field];
  }
  if (node.layoutWrap !== "WRAP" && node.layoutMode !== "GRID") delete node.counterAxisSpacing;
  if (Array.isArray(node.strokes) && node.strokes.length === 0) {
    delete node.strokeWeight;
    delete node.strokeAlign;
    delete node.dashPattern;
  }
  if ("x" in node && "y" in node) {
    node.pos = [node.x, node.y];
    delete node.x;
    delete node.y;
  }
  if ("width" in node && "height" in node) {
    node.size = [node.width, node.height];
    delete node.width;
    delete node.height;
  }
  if (PADDING_FIELDS.some((field) => node[field])) {
    node.padding = PADDING_FIELDS.map((field) => node[field] || 0);
  }
  for (const field of PADDING_FIELDS) delete node[field];
  if (CORNER_FIELDS.every((field) => field in node)) {
    const corners = CORNER_FIELDS.map((field) => node[field]);
    node.cornerRadius = corners.every((radius) => radius === corners[0]) ? corners[0] : corners;
    for (const field of CORNER_FIELDS) delete node[field];
  }
}

// Used for nodes, text sublayers, text segments, table cells and text styles
function compactFields(target, context) {
  groupFont(target);
  for (const key of Object.keys(target)) {
    // Identity and text are kept as they are, and nested objects are compacted on their own
    if (["id", "name", "type", "characters", "children", "cells", "text", "textSegments"].includes(key)) continue;
    const value = target[key];
    if ((key === "fills" || key === "strokes") && Array.isArray(value)) {
      target[key] = value.map((paint) => compactPaint(paint, context));
    } else if (key === "effects" && Array.isArray(value)) {
      target[key] = value.map((effect) => compactEffect(effect, context));
    } else if (STYLE_ID_FIELDS.includes(key)) {
      target[key] = context.names.get(value) || value;
    } else {
      target[key] = compactValue(value, context.names);
    }
    const isDefault =
      key in NODE_DEFAULTS && JSON.stringify(target[key]) === JSON.stringify(NODE_DEFAULTS[key]);
    if (isDefault || isEmpty(target[key])) delete target[key];
  }
  if (target.characters === "") delete target.characters;
}

function compactText(text, context) {
  mergeTextSegments(text);
  compactFields(text, context);
  for (const segment of text.textSegments || []) compactFields(segment, context);
}

function compactNode(node, context) {
  if (node.svg) node.svg = context.svgPaths.get(node.svg);
  groupNodeFields(node);
  compactText(node, context);
  if (node.text) compactText(node.text, context);
  for (const row of node.cells || []) {
    for (const cell of row) {
      compactFields(cell, context);
      compactText(cell.text, context);
    }
  }
  for (const child of node.children || []) compactNode(child, context);
  if (node.children && node.children.length === 0) delete node.children;
}

// Every object in a frame that can hold a shared value
function styleHolders(node, found) {
  const texts = [node];
  if (node.text) texts.push(node.text);
  for (const row of node.cells || []) {
    for (const cell of row) texts.push(cell, cell.text);
  }
  for (const text of texts) {
    found.push(text);
    for (const segment of text.textSegments || []) found.push(segment);
  }
  for (const child of node.children || []) styleHolders(child, found);
  return found;
}

function shareRepeatedValues(frame) {
  const uses = new Map();
  for (const holder of styleHolders(frame, [])) {
    for (const field of SHARED_FIELDS) {
      if (typeof holder[field] !== "object") continue;
      const json = JSON.stringify(holder[field]);
      // A reference would save next to nothing on a very small value
      if (json.length <= 20) continue;
      if (!uses.has(json)) uses.set(json, []);
      uses.get(json).push({ holder, field });
    }
  }
  const shared = {};
  let count = 0;
  for (const places of uses.values()) {
    if (places.length < 2) continue;
    count += 1;
    const key = "$" + count;
    shared[key] = places[0].holder[places[0].field];
    for (const place of places) place.holder[place.field] = key;
  }
  return shared;
}

// One node or table row per line, so that parts of a file can be searched and read
function formatTree(node, depth) {
  const indent = " ".repeat(depth);
  const own = Object.assign({}, node);
  delete own.children;
  delete own.cells;
  let json = JSON.stringify(own).slice(0, -1);
  if (node.cells) {
    const rows = node.cells.map((row) => indent + " " + JSON.stringify(row));
    json += ',"cells":[\n' + rows.join(",\n") + "\n" + indent + "]";
  }
  if (node.children) {
    const children = node.children.map((child) => formatTree(child, depth + 1));
    json += ',"children":[\n' + children.join(",\n") + "\n" + indent + "]";
  }
  return indent + json + "}";
}

// An object with one list item per line
function formatLists(object) {
  const entries = Object.keys(object).map((key) => {
    const value = object[key];
    const json =
      Array.isArray(value) && value.length > 0
        ? "[\n" + value.map((item) => JSON.stringify(item)).join(",\n") + "\n]"
        : JSON.stringify(value);
    return JSON.stringify(key) + ":" + json;
  });
  return "{\n" + entries.join(",\n") + "\n}";
}

// Maps long style and variable IDs to their names, numbering any duplicate names
function nameIds(items, names) {
  const used = new Set();
  for (const item of items) {
    let name = item.name;
    for (let i = 2; used.has(name); i += 1) name = item.name + " (" + i + ")";
    used.add(name);
    names.set(item.id, name);
  }
}

// All local styles and variables are kept, whether or not the selection uses them
function compactTokens(result, context) {
  const styles = result.styles;
  const variables = result.variables;
  const named = (item) => Object.assign({}, item, { name: context.names.get(item.id) });
  const tokens = {};
  if (styles.paint) {
    tokens.paintStyles = styles.paint.map((style) =>
      Object.assign(named(style), { paints: style.paints.map((paint) => compactPaint(paint, context)) }),
    );
    tokens.textStyles = styles.text.map((style) => {
      const copy = named(style);
      compactFields(copy, context);
      return copy;
    });
    tokens.effectStyles = styles.effect.map((style) =>
      Object.assign(named(style), { effects: style.effects.map((effect) => compactEffect(effect, context)) }),
    );
  }
  if (variables.variables) {
    tokens.collections = variables.collections.map((item) => compactValue(named(item), context.names));
    tokens.variables = variables.variables.map((item) => {
      const copy = compactValue(named(item), context.names);
      copy.collectionId = context.names.get(copy.collectionId) || copy.collectionId;
      return copy;
    });
  }
  return tokens;
}

function slug(name) {
  const text = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
  return text || "item";
}

function imageExtension(bytes) {
  if (bytes[0] === 0x89) return "png";
  if (bytes[0] === 0xff) return "jpg";
  if (bytes[0] === 0x47) return "gif";
  return "bin";
}

// Turns the collected data into the files of the export. It changes the frames in place.
function buildFiles(result) {
  const files = [];
  const context = { names: new Map(), imagePaths: new Map(), svgPaths: new Map() };
  const { styles, variables } = result;
  for (const list of [styles.paint, styles.text, styles.effect, variables.collections, variables.variables]) {
    nameIds(list || [], context.names);
  }

  for (const hash of Object.keys(result.images)) {
    const content = result.images[hash];
    const path = "images/" + hash + "." + imageExtension(content);
    context.imagePaths.set(hash, path);
    files.push({ path, content });
  }
  Object.keys(result.svgs).forEach((id, index) => {
    const path = "svg/" + (index + 1) + "-" + slug(result.svgs[id].name) + ".svg";
    context.svgPaths.set(id, path);
    files.push({ path, content: result.svgs[id].svg });
  });

  const frames = result.frames.map((frame, index) => {
    const base = index + 1 + "-" + slug(frame.name);
    const summary = { id: frame.id, name: frame.name, type: frame.type };
    if ("width" in frame) summary.size = compactValue([frame.width, frame.height]);
    summary.file = "frames/" + base + ".json";
    if (frame.previewPng) {
      summary.preview = "previews/" + base + ".png";
      files.push({ path: summary.preview, content: frame.previewPng });
      delete frame.previewPng;
    }
    compactNode(frame, context);
    const shared = JSON.stringify(shareRepeatedValues(frame));
    const content = '{"shared":' + shared + ',\n"frame":\n' + formatTree(frame, 0) + "\n}";
    files.push({ path: summary.file, content });
    return summary;
  });

  files.push({ path: "tokens.json", content: formatLists(compactTokens(result, context)) });
  const index = {
    notes: NOTES,
    defaults: NODE_DEFAULTS,
    exportedAt: result.exportedAt,
    file: result.file,
    editorType: result.editorType,
    frames,
    warnings: result.warnings,
  };
  files.push({ path: "index.json", content: formatLists(index) });
  return files;
}

function createExport() {
  const result = {
    exportedAt: new Date().toISOString(),
    file: figma.root.name,
    editorType: figma.editorType,
    frames: [],
    images: {},
    svgs: {},
    styles: {},
    variables: {},
    warnings: [],
  };
  const svgIds = new Map();

  function warn(node, step, error) {
    result.warnings.push(`${node.name} (${node.id}): ${step} failed: ${error}`);
  }

  async function addImages(paints) {
    if (!Array.isArray(paints)) return;
    for (const paint of paints) {
      if (paint.type !== "IMAGE" || !paint.imageHash || result.images[paint.imageHash]) continue;
      const bytes = await figma.getImageByHash(paint.imageHash).getBytesAsync();
      result.images[paint.imageHash] = bytes;
    }
  }

  async function addSvg(node) {
    const svg = await node.exportAsync({ format: "SVG_STRING" });
    // The same icon used many times is only stored once
    if (!svgIds.has(svg)) {
      const id = `svg-${svgIds.size + 1}`;
      svgIds.set(svg, id);
      result.svgs[id] = { name: node.name, svg };
    }
    return svgIds.get(svg);
  }

  function readTextSublayer(owner, sublayer) {
    const data = {};
    for (const field of TEXT_SUBLAYER_FIELDS) {
      if (!(field in sublayer)) continue;
      try {
        data[field] = clean(sublayer[field]);
      } catch (error) {
        warn(owner, `reading text ${field}`, error);
      }
    }
    if (typeof sublayer.getStyledTextSegments === "function") {
      try {
        data.textSegments = clean(sublayer.getStyledTextSegments(TEXT_SEGMENT_FIELDS));
      } catch (error) {
        warn(owner, "text styles", error);
      }
    }
    return data;
  }

  function readTable(node) {
    const rows = [];
    for (let row = 0; row < node.numRows; row += 1) {
      const cells = [];
      for (let column = 0; column < node.numColumns; column += 1) {
        const cell = node.cellAt(row, column);
        cells.push({
          fills: clean(cell.fills),
          width: cell.width,
          height: cell.height,
          text: readTextSublayer(node, cell.text),
        });
      }
      rows.push(cells);
    }
    return rows;
  }

  async function readNode(node) {
    const data = { id: node.id, name: node.name, type: node.type };
    for (const field of FIELDS) {
      if (!(field in node)) continue;
      try {
        data[field] = clean(node[field]);
      } catch (error) {
        warn(node, `reading ${field}`, error);
      }
    }

    try {
      await addImages(node.fills);
      await addImages(node.strokes);
    } catch (error) {
      warn(node, "image export", error);
    }

    if (node.type === "TEXT") {
      try {
        data.textSegments = clean(node.getStyledTextSegments(TEXT_SEGMENT_FIELDS));
      } catch (error) {
        warn(node, "text styles", error);
      }
    }

    if (node.type !== "TEXT" && node.text && typeof node.text === "object") {
      data.text = readTextSublayer(node, node.text);
    }

    if (node.type === "TABLE") {
      try {
        data.cells = readTable(node);
      } catch (error) {
        warn(node, "table cells", error);
      }
    }

    if (node.type === "INSTANCE") {
      try {
        const main = await node.getMainComponentAsync();
        if (main) data.mainComponent = { id: main.id, name: main.name };
      } catch (error) {
        warn(node, "component lookup", error);
      }
    }

    if (isVectorOnly(node)) {
      try {
        data.svg = await addSvg(node);
        return data;
      } catch (error) {
        warn(node, "SVG export", error);
      }
    }

    if ("children" in node) {
      data.children = [];
      for (const child of node.children) data.children.push(await readNode(child));
    }
    return data;
  }

  async function readFrame(node) {
    const data = await readNode(node);
    try {
      data.previewPng = await node.exportAsync({ format: "PNG" });
    } catch (error) {
      warn(node, "preview", error);
    }
    result.frames.push(data);
  }

  // FigJam boards may not support every style or variable call, so a failure here is a
  // warning rather than a failed export
  async function readDesignTokens() {
    try {
      await readStyles();
    } catch (error) {
      result.warnings.push(`Reading styles failed: ${error}`);
    }
    try {
      await readVariables();
    } catch (error) {
      result.warnings.push(`Reading variables failed: ${error}`);
    }
  }

  async function readStyles() {
    const paint = await figma.getLocalPaintStylesAsync();
    const text = await figma.getLocalTextStylesAsync();
    const effect = await figma.getLocalEffectStylesAsync();
    result.styles = {
      paint: paint.map((s) => clean({ id: s.id, name: s.name, paints: s.paints })),
      text: text.map((s) =>
        clean({
          id: s.id,
          name: s.name,
          fontName: s.fontName,
          fontSize: s.fontSize,
          lineHeight: s.lineHeight,
          letterSpacing: s.letterSpacing,
          textCase: s.textCase,
        }),
      ),
      effect: effect.map((s) => clean({ id: s.id, name: s.name, effects: s.effects })),
    };
  }

  async function readVariables() {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const variables = await figma.variables.getLocalVariablesAsync();
    result.variables = {
      collections: collections.map((c) => clean({ id: c.id, name: c.name, modes: c.modes })),
      variables: variables.map((v) =>
        clean({
          id: v.id,
          name: v.name,
          collectionId: v.variableCollectionId,
          type: v.resolvedType,
          valuesByMode: v.valuesByMode,
        }),
      ),
    };
  }

  return { result, readFrame, readDesignTokens };
}

function sendSelection() {
  figma.ui.postMessage({
    type: "selection",
    names: figma.currentPage.selection.map((node) => node.name),
    editorType: figma.editorType,
  });
}

figma.showUI(__html__, { width: 340, height: 300, themeColors: true });
figma.on("selectionchange", sendSelection);
sendSelection();

figma.ui.onmessage = async (message) => {
  if (message.type !== "export") return;

  const selection = [...figma.currentPage.selection];
  if (selection.length === 0) {
    const what = figma.editorType === "figjam" ? "item on the board" : "frame";
    figma.ui.postMessage({ type: "error", message: `Select at least one ${what} first.` });
    return;
  }

  try {
    const { result, readFrame, readDesignTokens } = createExport();
    for (let i = 0; i < selection.length; i += 1) {
      figma.ui.postMessage({
        type: "progress",
        message: `Reading ${i + 1} of ${selection.length}: ${selection[i].name}`,
      });
      await readFrame(selection[i]);
    }
    figma.ui.postMessage({ type: "progress", message: "Reading styles and variables" });
    await readDesignTokens();
    figma.ui.postMessage({
      type: "done",
      files: buildFiles(result),
      frameCount: result.frames.length,
      warningCount: result.warnings.length,
    });
  } catch (error) {
    figma.ui.postMessage({ type: "error", message: String(error) });
  }
};
