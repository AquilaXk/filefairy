// Icon markup from Lucide (https://github.com/lucide-icons/lucide, ISC licence, with six icons derived
// from Feather under the MIT licence). The SVG files under third_party/lucide/icons are verbatim
// copies taken at commit 8e3f283; this module only reads their inner shapes at build time.
// See CREDITS.md for the licence texts.
const files = import.meta.glob('../../third_party/lucide/icons/*.svg', {
	query: '?raw',
	import: 'default',
	eager: true,
}) as Record<string, string>;

const shapes = new Map<string, string>();
for (const [path, svg] of Object.entries(files)) {
	const name = /([^/]+)\.svg$/.exec(path)?.[1];
	const inner = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(svg)?.[1];
	if (name && inner) shapes.set(name, inner.trim());
}

export type LucideName =
	| 'arrow-right-left'
	| 'blocks'
	| 'code-xml'
	| 'download'
	| 'file-text'
	| 'layers'
	| 'scale'
	| 'search'
	| 'server'
	| 'shield-check'
	| 'terminal'
	| 'upload'
	| 'x';

/** Inner SVG shapes of one icon; throws at build time when the icon was not copied. */
export function lucideShapes(name: LucideName): string {
	const inner = shapes.get(name);
	if (!inner) throw new Error(`Lucide icon "${name}" is not in third_party/lucide/icons`);
	return inner;
}
