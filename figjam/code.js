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
  // FigJam
  "shapeType", "connectorStart", "connectorEnd", "connectorLineType",
  "connectorStartStrokeCap", "connectorEndStrokeCap", "code", "codeLanguage",
  "authorName", "authorVisible", "isWideWidth", "numRows", "numColumns",
];

const SHAPE_TYPES = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "POLYGON"];
const CONTAINER_TYPES = ["FRAME", "GROUP", "COMPONENT", "INSTANCE"];
const TEXT_SEGMENT_FIELDS = [
  "fontName", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "fills", "textCase", "textDecoration",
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

    // Stickies, shapes with text and connectors keep their label in a text sublayer
    if (node.type !== "TEXT" && node.text && typeof node.text === "object") {
      try {
        data.text = readTextSublayer(node.text);
      } catch (error) {
        warn(node, "label text", error);
      }
    }

    if (node.type === "TABLE") {
      try {
        data.cells = [];
        for (let row = 0; row < node.numRows; row += 1) {
          const cells = [];
          for (let column = 0; column < node.numColumns; column += 1) {
            const cell = node.cellAt(row, column);
            cells.push(clean({ fills: cell.fills, text: readTextSublayer(cell.text) }));
          }
          data.cells.push(cells);
        }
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

  function readTextSublayer(text) {
    return clean({
      characters: text.characters,
      fontName: text.fontName,
      fontSize: text.fontSize,
      textSegments: text.getStyledTextSegments(TEXT_SEGMENT_FIELDS),
    });
  }

  // FigJam files usually have no local styles or variables, so a failure here is only a warning
  async function readDesignTokens() {
    try {
      await readStylesAndVariables();
    } catch (error) {
      result.warnings.push(`Styles and variables: ${error}`);
    }
  }

  async function readStylesAndVariables() {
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
  });
}

figma.showUI(__html__, { width: 340, height: 300, themeColors: true });
figma.on("selectionchange", sendSelection);
sendSelection();

figma.ui.onmessage = async (message) => {
  if (message.type !== "export") return;

  const selection = [...figma.currentPage.selection];
  if (selection.length === 0) {
    figma.ui.postMessage({ type: "error", message: "Select at least one section, frame or object first." });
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
