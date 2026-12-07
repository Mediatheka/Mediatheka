import type { Context } from "hono";

// django.views.defaults.page_not_found without a 404 template (DEBUG off): the answer for a path no URL pattern
// matches, such as one whose percent-encoded slash Django decodes before resolving.
const PAGE = `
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

export function djangoNotFound(c: Context): Response {
	return c.body(PAGE, 404, { "Content-Type": "text/html; charset=utf-8" });
}
