// Counts and format lists come from the repository's generated registry stats
// (`npm run docs:generate` at the repo root), so the site never carries a
// hand-typed number. Vite bundles the JSON at build time.
import stats from '../../../docs/generated/registry-stats.json';

export const SERVICE_URL = 'https://convert.aquilaxk.site';
export const API_DOCS_URL = `${SERVICE_URL}/api-docs`;
export const API_QUICKSTART_URL = `${API_DOCS_URL}/quickstart`;

/** Build a localized live-service URL (`/ko` prefix for Korean, root for English). */
export function serviceUrl(locale?: string, path = ''): string {
	const cleanPath = path ? (path.startsWith('/') ? path : `/${path}`) : '';
	return locale === 'ko' ? `${SERVICE_URL}/ko${cleanPath}` : `${SERVICE_URL}${cleanPath}`;
}

/** Build a localized live API reference URL. */
export function apiDocsUrl(locale?: string, slug = ''): string {
	const suffix = slug ? `/${slug.replace(/^\/+/, '')}` : '';
	return serviceUrl(locale, `/api-docs${suffix}`);
}

export interface Category {
	id: string;
	label: string;
	count: number;
	formats: string[];
}

/** Korean category names as the app's own `messages/ko.json` spells them, keyed by registry id. */
const KO_LABELS: Record<string, string> = {
	image: '이미지',
	document: '문서',
	archive: '압축 파일',
	video: '동영상',
	audio: '오디오',
	subtitle: '자막',
	ebook: '전자책',
	spreadsheet: '스프레드시트',
	presentation: '프레젠테이션',
	data: '데이터·표',
	vector: '벡터',
	font: '글꼴',
	cad: 'CAD·3D',
};

export const formatCount: number = stats.formatCount;
export const pairCount: number = stats.pairCount;
export const categoryCount: number = stats.categoryCount;

export function getCategories(locale?: string): Category[] {
	return stats.categories.map((category) => ({
		id: category.id,
		label: locale === 'ko' ? (KO_LABELS[category.id] ?? category.label) : category.label,
		count: category.count,
		formats: category.extensions.map((ext) => ext.toUpperCase()),
	}));
}

/** Thousands separator as written in the READMEs: 2,858. */
export const group = (n: number): string => n.toLocaleString('en-US');
