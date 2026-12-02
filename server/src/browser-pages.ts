import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { esc } from "./ui";

export type CollectionPage<T> = { version: "1"; collection: string; items: T[]; next: string | null; omitted: { more: true; reason: string } | null };

export async function collectionPage<T>(env: Env, token: string, collection: string, url?: URL, parameter = "cursor", selectors: Record<string, unknown> = {}, limit = 50): Promise<Result<CollectionPage<T>>> {
  const args = { collection, ...selectors, limit, ...(url?.searchParams.has(parameter) ? { cursor: url.searchParams.get(parameter) } : {}) };
  const op = operator(env);
  return (collection === "conversations" || collection === "invitations"
    ? op.browserCollection(token, args)
    : op.call(token, "collection_page", args)) as Promise<Result<CollectionPage<T>>>;
}

export function pageUrl(url: URL, parameter: string, cursor: string | null) {
  const query = new URLSearchParams(url.searchParams);
  query.delete(parameter);
  if (cursor) query.set(parameter, cursor);
  const suffix = query.toString();
  return url.pathname + (suffix ? "?" + suffix : "");
}

export function pageLinks<T>(url: URL, parameter: string, value: CollectionPage<T>, label: string) {
  const restart = url.searchParams.has(parameter) ? `<a href="${esc(pageUrl(url, parameter, null))}">Start again</a>` : "";
  const next = value.next ? `<a class="btn sec" href="${esc(pageUrl(url, parameter, value.next))}">${label === "messages" ? "Newer messages" : "Next " + esc(label)}</a>` : "";
  return restart || next ? `<nav class="page-links" aria-label="${esc(label)} pages">${restart}${next}</nav>` : "";
}

export function pageFailure(result: Exclude<Result, { ok: true }>, url: URL, parameter = "cursor") {
  const invalid = result.error.code === "invalid";
  const unavailable = result.error.code === "not_found" || result.error.code === "unauthorized";
  const message = invalid ? "This page link has expired or is no longer valid. Start again to see what you can access now."
    : unavailable ? "This page is no longer available to your current session."
      : "This page could not be loaded. Try again shortly.";
  return { status: invalid ? 400 : unavailable ? 404 : 503,
    body: `<p class="disclosure" role="alert">${message}</p><p><a href="${esc(pageUrl(url, parameter, null))}">${invalid ? "Start again" : "Try again"}</a></p>` };
}
