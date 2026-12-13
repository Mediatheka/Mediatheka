import { parseInt10, type QueryDict } from "./python.ts";

// Django's list pagination (common/src/index_generic.py Pagination with ApiBaseView.get_document_list).

export const MAX_RESULTS = 10000;

/** The `paginate` object of list answers, in PaginationSerializer's field order. */
export type Paginate = {
	page_size: number;
	page_from: number;
	prev_pages: number[] | null;
	current_page: number;
	max_hits: boolean;
	params: string;
	last_page: number;
	next_pages: number[];
	total_hits: number;
};

/** DRF's ValidationError with a plain message: a 400 whose body is a one-element list. */
export class PageWindowError extends Error {
	readonly body: string[];

	constructor() {
		const message = `Page exceeds the ${MAX_RESULTS}-result window.`;
		super(message);
		this.body = [message];
	}
}

export type PageWindow = { offset: number; limit: number; finish(count: number): Paginate };

/**
 * Reads ?page= and returns the slice to load; finish() takes the row count and builds `paginate`.
 * Where Django answers 500 (a page Python's int() rejects, a negative page, a page size of 0) this throws.
 * Django's lists end at the result window; a list that must reach every row asks for no window (not in Django).
 */
export function pageWindow(query: QueryDict, pageSize: number, { unbounded = false } = {}): PageWindow {
	const window = unbounded ? Number.POSITIVE_INFINITY : MAX_RESULTS;
	const raw = query.get("page") ?? "0";
	const page = parseInt10(raw);
	if (page === null) throw new Error(`invalid literal for int() with base 10: ${JSON.stringify(raw)}`);
	if (page < 0) throw new Error("negative page: prev_pages is unbound in Django");
	if (pageSize === 0) throw new Error("page size 0 divides by zero in Django");

	let pageFrom = 0;
	let prevPages: number[] | null = null;
	if (page > 1) {
		if (!Number.isSafeInteger(page * pageSize)) throw new PageWindowError();
		pageFrom = (page - 1) * pageSize;
		prevPages = [];
		for (let i = page - 1; i > page - 6; i -= 1) if (i > 1) prevPages.push(i);
		prevPages.reverse();
	}
	if (pageFrom >= window) throw new PageWindowError();

	const limit = Math.min(pageSize, window - pageFrom);
	const params = query.without("page").urlencode();
	return {
		offset: pageFrom,
		limit,
		finish(count) {
			// get_document_list counts at most the result window.
			const total = Math.min(count, window);
			const maxPages = Math.ceil(total / pageSize);
			const nextPages: number[] = [];
			for (let i = page + 1; i < page + 6; i += 1) if (i > 1 && i < maxPages) nextPages.push(i);
			return {
				page_size: limit,
				page_from: pageFrom,
				prev_pages: prevPages,
				current_page: page,
				max_hits: total >= window,
				params,
				// Django stores False here; the serializer's IntegerField writes it as 0.
				last_page: page < maxPages && maxPages > 1 ? maxPages : 0,
				next_pages: nextPages,
				total_hits: total,
			};
		},
	};
}
