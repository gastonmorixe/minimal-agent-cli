/**
 * User-facing truncation hint `...(+N<unit>)`. The code is in
 * `infra/trunc-hint.ts`, so the plain-text logs can use it with no import
 * from `ui/`.
 *
 * @module ui/style/truncate-hint
 */

export { type TruncUnit, truncHint } from "../../infra/trunc-hint.ts"
