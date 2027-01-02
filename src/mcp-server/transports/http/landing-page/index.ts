/**
 * @fileoverview Public barrel for the HTML landing page served at `GET /`, the
 * human-facing sibling of `/mcp` (JSON) and `/.well-known/mcp.json` (server
 * card). One self-contained document rendered from the shared `ServerManifest`:
 * no external requests, light and dark from `prefers-color-scheme`, and readable
 * without JavaScript. The framework owns the design; servers supply content and
 * an accent color through `LandingConfig`.
 *
 * @module src/mcp-server/transports/http/landing-page/index
 */

export { createLandingPageHandler } from './handler.js';
export { renderLandingPage } from './render.js';
