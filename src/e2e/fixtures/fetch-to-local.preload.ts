/**
 * Test-only preload for a spawned CLI (`bun --preload`). It sends each `fetch`
 * to the local server in `MA_TEST_FETCH_TARGET`, so a provider plugin with a
 * fixed https URL gets its reply from the test. The host of the real URL is
 * the first part of the local path. Use it with `MINIMAL_AGENT_TRANSPORT=fetch`.
 *
 * @module e2e/fixtures/fetch-to-local.preload
 */

const target = process.env.MA_TEST_FETCH_TARGET
if (!target) throw new Error("fetch-to-local: MA_TEST_FETCH_TARGET is not set")

const realFetch = globalThis.fetch

globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    return realFetch(`${target}/${url.host}${url.pathname}${url.search}`, init)
  },
  { preconnect: () => {} },
) as typeof fetch
