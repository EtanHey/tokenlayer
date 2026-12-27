import { limitsSource, overviewSource } from "./overview-source";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const MIN_COMPRESS_BYTES = 1024;

function acceptsGzip(header: string | null) {
  const weights = new Map<string, number>();
  for (const item of (header ?? "").toLowerCase().split(",")) {
    const [coding, ...params] = item.trim().split(";").map(part => part.trim());
    const q = params.find(param => /^q\s*=/.test(param));
    const weight = q === undefined ? 1 : Number(q.split("=")[1]);
    weights.set(coding!, weight >= 0 && weight <= 1 ? weight : 0);
  }
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

// Reuse the serialized and compressed bytes when a representation is served again.
export function textBody(text: string | Uint8Array<ArrayBuffer>) {
  const raw = typeof text === "string" ? new TextEncoder().encode(text) : text;
  let gzip: Uint8Array<ArrayBuffer> | undefined;
  return (request: Request, headers: Headers, status = 200) => {
    headers.set("Vary", "Accept-Encoding");
    if (status === 304) return new Response(null, { status, headers });
    if (raw.byteLength >= MIN_COMPRESS_BYTES && acceptsGzip(request.headers.get("Accept-Encoding"))) {
      gzip ??= Bun.gzipSync(raw);
      if (gzip.byteLength < raw.byteLength) {
        headers.set("Content-Encoding", "gzip");
        return new Response(gzip, { status, headers });
      }
    }
    return new Response(raw, { status, headers });
  };
}

const assetPaths = ["/app.css", "/shell.js", "/limits.js", "/months.js", "/agents.js", "/spend.js", "/route.js", "/overview.js", "/routing.js", "/model-families.js", "/span-picker.js"] as const;
type AssetPath = (typeof assetPaths)[number];

function asset(raw: Uint8Array<ArrayBuffer>) {
  const hash = createHash("sha256").update(raw).digest("hex");
  return { hash, etag: `W/"${hash}"`, body: textBody(raw) };
}

const bundled: Partial<Record<AssetPath, (source: string) => string>> = { "/overview.js": overviewSource, "/limits.js": limitsSource };
// The running build serves a consistent snapshot, including when a deploy replaces files on disk.
const assets = new Map(assetPaths.map(path => {
  const raw = readFileSync(new URL("." + path, import.meta.url)), bundle = bundled[path];
  return [path, asset(bundle ? Buffer.from(bundle(raw.toString("utf8"))) : raw)] as const;
}));
export function assetURL(path: AssetPath) {
  return path + "?v=" + assets.get(path)!.hash;
}

export function assetResponse(request: Request, url: URL) {
  const path = url.pathname as AssetPath;
  const entry = assets.get(path);
  if (!entry) return null;
  const versioned = url.search === "?v=" + entry.hash;
  const headers = new Headers({
    "Content-Type": path.endsWith(".css") ? "text/css" : "text/javascript",
    "Cache-Control": versioned ? "private, max-age=31536000, immutable" : "private, no-cache",
    "ETag": entry.etag,
    "X-Content-Type-Options": "nosniff",
  });
  // GET uses weak comparison, so identity and gzip can share this content validator.
  const validators = request.headers.get("If-None-Match")?.split(",").map(value => value.trim().replace(/^W\//, ""));
  const matches = validators?.some(value => value === "*" || value === entry.etag.slice(2));
  return entry.body(request, headers, matches ? 304 : 200);
}
