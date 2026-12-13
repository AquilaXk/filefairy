/**
 * Bounds of the Sketch (.sk) and sK1 (.sk1) reader. A drawing is text, so every bound is on a count or a byte total the text can
 * inflate: the size once decompressed, the records, the nesting, the path nodes, the embedded pictures.
 */

/** Largest drawing, in bytes, once a gzip or bzip2 wrapper is removed (the largest real file measured is 214 KB). */
export const MAX_SKETCH_BYTES = 32 * 1024 * 1024;
/** Most bytes a compressed drawing may inflate to for each byte it holds (real text drawings compress about 7 to 1). */
export const MAX_SKETCH_INFLATE_RATIO = 250;
/** The inflate cap of a small compressed file: the ratio alone would cap a 100-byte file at 25 KB. */
export const MIN_SKETCH_INFLATE_BYTES = 4 * 1024 * 1024;
/** Longest line, in bytes: a picture is one run of base64 lines, so only a hostile file has a line this long. */
export const MAX_SKETCH_LINE_BYTES = 8 * 1024 * 1024;
/** Records (lines that parse) of one drawing. */
export const MAX_SKETCH_RECORDS = 2_000_000;
/** Nested groups, masks, blends and compound objects. */
export const MAX_SKETCH_DEPTH = 256;
/** Path nodes of one drawing, the nodes of rectangles and ellipses included. */
export const MAX_SKETCH_NODES = 1_000_000;
/** Objects (paths, texts, pictures) of one drawing. */
export const MAX_SKETCH_OBJECTS = 400_000;
/** Pages of an sK1 drawing. */
export const MAX_SKETCH_PAGES = 256;
/** Bytes of all embedded pictures, once the base64 text is decoded. */
export const MAX_SKETCH_IMAGE_BYTES = 48 * 1024 * 1024;
/** Pixels of all embedded pictures together. */
export const MAX_SKETCH_IMAGE_PIXELS = 64 * 1024 * 1024;
/** Characters of all texts of one drawing. */
export const MAX_SKETCH_TEXT_CHARS = 2_000_000;
/** Stops of one gradient. */
export const MAX_SKETCH_GRADIENT_STOPS = 256;
/** Items of one tuple or list literal (a dash list, a gradient, an arrow). */
export const MAX_SKETCH_LITERAL_ITEMS = 100_000;
/** Nesting of tuples and lists inside one record. */
export const MAX_SKETCH_LITERAL_DEPTH = 8;
/** Longest identifier of a record name. */
export const MAX_SKETCH_NAME_CHARS = 100;
/** Coordinates and lengths beyond this are not a drawing: the object is dropped. */
export const MAX_SKETCH_COORDINATE = 1e9;
/** Largest page side, in points, that the drawing is drawn on. */
export const MAX_SKETCH_PAGE_SIDE = 200_000;
/** Hatch lines of one shape: a finer hatching is drawn as its foreground colour. */
export const MAX_SKETCH_HATCH_LINES = 4_000;
/** Wedges and hatch lines of all cone and hatch fills of a drawing together: past it the fills are drawn as their first colour. */
export const MAX_SKETCH_FILL_PIECES = 100_000;
/** Density, in pixels per inch, for a conical gradient rasterized as a picture for metafile targets. */
export const SKETCH_CONICAL_RASTER_DPI = 150;
/** Longest pixel side of one rasterized conical gradient picture; larger shapes keep their aspect ratio within this side. */
export const MAX_SKETCH_CONICAL_SIDE = 512;
/** Total pixels of all rasterized conical gradient pictures in one drawing; past it remaining cones draw as their first colour. */
export const MAX_SKETCH_CONICAL_PIXELS = 4 * 1024 * 1024;
