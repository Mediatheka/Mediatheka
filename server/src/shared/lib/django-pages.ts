// Django's built-in error pages with DEBUG off, byte for byte: what Django answers before or instead of a view.

// django.views.defaults.page_not_found without a 404.html template.
export const NOT_FOUND_PAGE = `
<!doctype html>
<html lang="en">
<head>
  <title>Not Found</title>
</head>
<body>
  <h1>Not Found</h1><p>The requested resource was not found on this server.</p>
</body>
</html>
`;

/** Django's 404 answer for a path no URL pattern resolves, or a view that raised Http404. */
export function notFoundResponse(): Response {
	return new Response(NOT_FOUND_PAGE, { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// django/views/templates/csrf_403.html as django.views.csrf.csrf_failure renders it; only two reasons add text.
const CSRF_HEAD =
	'<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta http-equiv="content-type" content="text/html; charset=utf-8">\n  <meta name="robots" content="NONE,NOARCHIVE">\n  <title>403 Forbidden</title>\n  <style>\n    html * { padding:0; margin:0; }\n    body * { padding:10px 20px; }\n    body * * { padding:0; }\n    body { font-family: sans-serif; background:#eee; color:#000; }\n    body>div { border-bottom:1px solid #ddd; }\n    h1 { font-weight:normal; margin-bottom:.4em; }\n    h1 span { font-size:60%; color:#666; font-weight:normal; }\n    #info { background:#f6f6f6; }\n    #info ul { margin: 0.5em 4em; }\n    #info p, #summary p { padding-top:10px; }\n    #summary { background: #ffc; }\n    #explanation { background:#eee; border-bottom: 0px none; }\n  </style>\n</head>\n<body>\n<div id="summary">\n  <h1>Forbidden <span>(403)</span></h1>\n  <p>CSRF verification failed. Request aborted.</p>\n\n';
const CSRF_TAIL =
	'</div>\n\n<div id="explanation">\n  <p><small>More information is available with DEBUG=True.</small></p>\n</div>\n\n</body>\n</html>\n';
const CSRF_NO_REFERER =
	"  <p>You are seeing this message because this HTTPS site requires a “Referer header” to be sent by your web browser, but none was sent. This header is required for security reasons, to ensure that your browser is not being hijacked by third parties.</p>\n  <p>If you have configured your browser to disable “Referer” headers, please re-enable them, at least for this site, or for HTTPS connections, or for “same-origin” requests.</p>\n  <p>If you are using the &lt;meta name=&quot;referrer&quot; content=&quot;no-referrer&quot;&gt; tag or including the “Referrer-Policy: no-referrer” header, please remove them. The CSRF protection requires the “Referer” header to do strict referer checking. If you’re concerned about privacy, use alternatives like &lt;a rel=&quot;noreferrer&quot; …&gt; for links to third-party sites.</p>\n\n";
const CSRF_NO_COOKIE =
	"  <p>You are seeing this message because this site requires a CSRF cookie when submitting forms. This cookie is required for security reasons, to ensure that your browser is not being hijacked by third parties.</p>\n  <p>If you have configured your browser to disable cookies, please re-enable them, at least for this site, or for “same-origin” requests.</p>\n\n";

// REASON_NO_REFERER and REASON_NO_CSRF_COOKIE of django.middleware.csrf, as shared/middleware/csrf.ts words them.
const REASON_NO_REFERER = "Referer checking failed - no Referer.";
const REASON_NO_CSRF_COOKIE = "CSRF cookie not set.";

/** The page CsrfViewMiddleware answers with when a request fails its check for the given reason. */
export function csrfFailurePage(reason: string): string {
	const noReferer = reason === REASON_NO_REFERER ? CSRF_NO_REFERER : "";
	const noCookie = reason === REASON_NO_CSRF_COOKIE ? CSRF_NO_COOKIE : "";
	return `${CSRF_HEAD}${noReferer}\n${noCookie}${CSRF_TAIL}`;
}

export function csrfFailureResponse(reason: string): Response {
	return new Response(csrfFailurePage(reason), {
		status: 403,
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}
