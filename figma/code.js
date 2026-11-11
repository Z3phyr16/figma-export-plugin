// Read-only: this plugin never changes the design. It collects the selected frames and hands
// them to ui.html, which saves them as one JSON file.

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
      result.images[paint.imageHash] = figma.base64Encode(bytes);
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
      data.previewPng = figma.base64Encode(await node.exportAsync({ format: "PNG" }));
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
    figma.ui.postMessage({ type: "done", result });
  } catch (error) {
    figma.ui.postMessage({ type: "error", message: String(error) });
  }
};
