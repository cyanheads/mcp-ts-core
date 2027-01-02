/**
 * @fileoverview Inline stylesheet for the landing page. One accent color sets
 * the hue and chroma of every tone; each tone with text on it or in it fixes its
 * own lightness, so text keeps its contrast whatever accent a server picks.
 * `light-dark()` holds both color schemes. System fonts only: the page makes no
 * requests.
 *
 * @module src/mcp-server/transports/http/landing-page/assets/styles
 */

import {
  CONNECT_SNIPPET_TABS,
  DEFAULT_LANDING_ACCENT,
  isSafeCssColor,
} from '@/core/serverManifest.js';
import { type SafeHtml, unsafeRaw } from '@/utils/formatting/html.js';

/** Shows the connect panel whose tab is checked, with no script. */
const SELECTED_PANEL = CONNECT_SNIPPET_TABS.map(
  (id) => `.connect:has([value="${id}"]:checked) [data-client="${id}"]`,
).join(',\n');

const STYLES = `
:root {
  color-scheme: light dark;
  /* The most chroma a dark tone takes per unit of lightness, and the hues that dark and light tones lean toward. Refined below. */
  --vivid: 1;
  --shade-hue: h;
  --light-hue: h;
  --paper: light-dark(#fff, oklch(from var(--accent) .19 min(c * .22, .03) var(--shade-hue)));
  --shade: light-dark(oklch(from var(--accent) .962 calc(c * .12) h), oklch(from var(--accent) .24 min(c * .3, .045) h));
  --ink: light-dark(oklch(from var(--accent) .25 calc(c * .35) h), oklch(from var(--accent) .95 calc(c * .08) h));
  --soft: light-dark(oklch(from var(--accent) .46 calc(c * .3) h), oklch(from var(--accent) .76 calc(c * .22) h));
  --line: light-dark(oklch(from var(--accent) .895 calc(c * .12) h), oklch(from var(--accent) .345 calc(c * .3) h));
  --edge: oklch(from var(--accent) .6 calc(c * .3) h);
  --link: light-dark(oklch(from var(--accent) .46 min(c, .46 * var(--vivid)) h), oklch(from var(--accent) .84 c h));
  --on-link: light-dark(#fff, oklch(from var(--accent) .2 calc(c * .4) h));
  --write: light-dark(#805200, #f2c166);
  --destroy: light-dark(#b02a1c, #ffa396);
  /* An open tool's signature sits on the field. The masthead runs from the zenith through the field and the rise, which carry its text, to the glow. */
  --zenith: light-dark(oklch(from var(--accent) .31 min(c * .74, .31 * var(--vivid)) var(--shade-hue)), oklch(from var(--accent) .225 min(c * .55, .225 * var(--vivid)) var(--shade-hue)));
  --field: light-dark(oklch(from var(--accent) .355 min(c * .78, .355 * var(--vivid)) h), oklch(from var(--accent) .295 min(c * .66, .295 * var(--vivid)) h));
  --rise: light-dark(oklch(from var(--accent) .4 min(c * .9, .4 * var(--vivid)) h), oklch(from var(--accent) .345 min(c * .8, .345 * var(--vivid)) h));
  --glow: light-dark(oklch(from var(--accent) .6 calc(c * 1.1) h), oklch(from var(--accent) .5 c h));
  --field-deep: light-dark(oklch(from var(--accent) .255 min(c * .62, .255 * var(--vivid)) var(--shade-hue)), oklch(from var(--accent) .165 min(c * .36, .165 * var(--vivid)) var(--shade-hue)));
  --on-field: oklch(from var(--accent) .985 calc(c * .1) h);
  --on-field-soft: oklch(from var(--accent) .87 calc(c * .42) h);
  /* Past .2, a red this light clips dark enough to lose its contrast. */
  --spot: oklch(from var(--accent) .88 min(c * 1.15, .2) h);
  --on-spot: oklch(from var(--accent) .25 calc(c * .6) h);
  /* The glow's echo behind the footer. */
  --dawn: light-dark(oklch(from var(--accent) .935 calc(c * .32) var(--light-hue)), oklch(from var(--accent) .25 min(c * .5, .25 * var(--vivid)) h));
  --sans: system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, "Cascadia Code", "Roboto Mono", Menlo, Consolas, monospace;
  --gutter: clamp(24px, 4vw, 56px);
  --bar: 62px;
  --masthead-pad: clamp(36px, 5vw, 64px);
}
/* Safari before 18 drops any color that computes with the accent's hue or lightness, which would leave light text on no background. */
@supports (color: oklch(from red l c calc(h + 1))) {
  :root {
    /* Warm hues hold less chroma when dark: past this limit, orange clips to red. */
    --vivid: (.28 + .28 * max(0, cos((h - 300) * 1deg)));
    --shade-hue: calc(h + 14 * sin((300 - h) * 1deg));
    --light-hue: calc(h - 14 * sin((300 - h) * 1deg));
    --glow: light-dark(oklch(from var(--accent) clamp(.6, l, .78) calc(c * 1.1) var(--light-hue)), oklch(from var(--accent) clamp(.5, l, .66) c var(--light-hue)));
  }
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.55 var(--sans); -webkit-text-size-adjust: 100%; }
h1, h2, h3, h4, h5, p, pre, fieldset, legend { margin: 0; padding: 0; border: 0; font: inherit; }
button, input { font: inherit; color: inherit; }
a { color: var(--link); text-decoration-thickness: 1px; text-underline-offset: .2em; }
code, pre { font-family: var(--mono); font-size: .9em; font-variant-ligatures: none; }
:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
.wrap { max-width: 1280px; margin: 0 auto; padding: 0 clamp(18px, 4vw, 48px); }
.dim { color: var(--soft); font-weight: 400; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }

/* ---------- Controls ---------- */
.button { display: inline-block; border: 0; border-radius: 6px; padding: 8px 16px; background: var(--link); color: var(--on-link); font-weight: 650; text-decoration: none; cursor: pointer; }
.tabs, .filter { display: flex; flex-wrap: wrap; gap: 2px; min-width: 0; }
.tabs input, .filter input { position: absolute; opacity: 0; pointer-events: none; }
.tabs span, .filter span { display: block; padding: 4px 11px; border-radius: 5px; font-size: 14.5px; cursor: pointer; }
.tabs :focus-visible + span, .filter :focus-visible + span { outline: 2px solid var(--link); outline-offset: 2px; }
.code { position: relative; }
.code pre, .row pre { background: var(--shade); border-radius: 6px; padding: 13px 15px; font-size: 13px; line-height: 1.6; overflow: auto; }
.code pre { padding-right: 84px; max-height: 420px; }
.copy { position: absolute; top: 7px; right: 7px; border-radius: 4px; padding: 5px 11px; font-size: 13px; }

/* ---------- Masthead ---------- */
/* The climb stays slow behind the text and does most of its work in the padding below it. */
.masthead {
  background: linear-gradient(in oklab, var(--zenith), var(--field) 42%, var(--rise) calc(100% - 1.05 * var(--masthead-pad)), color-mix(in oklab, var(--rise), var(--glow) 14%) calc(100% - .74 * var(--masthead-pad)), color-mix(in oklab, var(--rise), var(--glow) 46%) calc(100% - .38 * var(--masthead-pad)), var(--glow));
  color: var(--on-field);
}
.publisher { background: var(--field-deep); color: var(--on-field-soft); font-size: 14px; }
.publisher > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 22px; max-width: 1280px; margin: 0 auto; padding: 9px clamp(18px, 4vw, 48px); }
.publisher > div > span { display: flex; flex-wrap: wrap; gap: 2px 18px; }
.publisher > div > span:first-child { gap: 2px 10px; }
.publisher > div > span:first-child a:first-child { font-weight: 650; }
.masthead .publisher a { text-decoration-color: transparent; }
.masthead .publisher a:hover { text-decoration-color: currentColor; }
.masthead .wrap { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 30px clamp(30px, 5vw, 76px); padding-block: var(--masthead-pad); align-items: start; }
.masthead .dim { color: var(--on-field-soft); }
.masthead a:not(.button) { color: var(--on-field); }
.masthead :focus-visible, .tabs :focus-visible + span { outline-color: var(--spot); }
.masthead .button { background: var(--spot); color: var(--on-spot); }
.logo { display: block; width: 48px; height: 48px; object-fit: contain; margin-bottom: 18px; }
h1 { font-size: clamp(36px, 4.5vw, 60px); line-height: 1; font-weight: 720; letter-spacing: -.035em; overflow-wrap: anywhere; }
h1 .dim { display: block; font-size: .5em; line-height: 1.1; letter-spacing: -.02em; font-weight: 500; }
h1 .dim:first-child { margin-bottom: .25em; }
h1 .dim:last-child { margin-top: .2em; }
.tagline { font-size: 18px; line-height: 1.5; margin-top: 22px; max-width: 46ch; text-wrap: pretty; }
.summary { margin-top: 12px; color: var(--on-field-soft); max-width: 46ch; text-wrap: pretty; }
.meta { margin-top: 20px; display: flex; flex-wrap: wrap; gap: 4px 20px; font-size: 14px; color: var(--on-field-soft); }

.connect { background: var(--field-deep); border-radius: 10px; padding: 18px 20px 20px; }
.tabs legend { float: left; width: 100%; padding-bottom: 10px; font-size: 19px; font-weight: 650; letter-spacing: -.01em; }
.tabs span { color: var(--on-field-soft); }
.tabs label:hover span { color: var(--on-field); }
.tabs label :checked + span { background: var(--spot); color: var(--on-spot); font-weight: 620; }
.panel { display: none; margin-top: 16px; }
${SELECTED_PANEL} { display: block; }
.panel > .button { margin-bottom: 14px; }
.how { color: var(--on-field-soft); font-size: 14px; margin-bottom: 8px; }
.connect .code pre { background: var(--field); font-size: 13.5px; white-space: pre-wrap; overflow-wrap: anywhere; }
.connect .code span { display: inline-block; max-width: 100%; }
.endpoint { margin-top: 14px; padding: 0 20px; font-size: 14px; color: var(--on-field-soft); }
.endpoint code { color: var(--on-field); margin: 0 8px; overflow-wrap: anywhere; }
.endpoint button { border: 0; padding: 0; background: none; color: var(--spot); font-weight: 500; text-decoration: underline; text-underline-offset: .2em; cursor: pointer; }

/* ---------- Sections ---------- */
main > section { padding-top: 46px; }
main > section:first-child { padding-top: 26px; }
h2 { font-size: 24px; line-height: 1.55; font-weight: 700; letter-spacing: -.02em; }
.bar, main > section > h2 { margin-inline: -20px; padding: 11px 20px; box-shadow: inset 0 -2px var(--glow); }
.bar { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; min-height: var(--bar); background: var(--paper); }
.bar input[type=search] { margin-left: auto; width: min(100%, 280px); padding: 7px 11px; border: 1px solid var(--edge); border-radius: 6px; background: var(--paper); }
::placeholder { color: var(--soft); opacity: 1; }
.filter span { color: var(--soft); font-size: 14px; }
.filter label:hover span { color: var(--ink); }
.filter label :checked + span { background: var(--ink); color: var(--paper); }
.no-match, .withheld { padding: 18px 0; color: var(--soft); }

/* ---------- Definition rows ---------- */
.row { border-bottom: 1px solid var(--line); scroll-margin-top: calc(var(--bar) - 1px); }
.row > summary, .plain, .columns { display: grid; grid-template-columns: minmax(0, 6fr) minmax(0, 7fr); gap: 4px var(--gutter); align-items: baseline; }
.row > summary, .plain { padding: 15px 0; }
.signature { font: 15px/1.6 var(--mono); letter-spacing: -.015em; overflow-wrap: anywhere; padding-left: 2ch; text-indent: -2ch; }
.name { font-size: 16.5px; font-weight: 700; }
.parameter, .rest { display: inline-block; max-width: 100%; text-indent: 0; color: var(--soft); }
.rest { font-family: var(--sans); font-size: 14px; letter-spacing: 0; }
.row > summary:hover .name { color: var(--link); }
.brief { color: var(--soft); }
.brief p { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.brief .access { display: block; font-size: 13.5px; }
.write, .destructive { font-weight: 600; }
.write { color: var(--write); }
.destructive { color: var(--destroy); }
.facts { display: flex; flex-wrap: wrap; gap: 2px 20px; font-size: 14px; color: var(--soft); }
.facts code { overflow-wrap: anywhere; }
.plain > :last-child { color: var(--soft); }
.plain > pre:last-child { color: var(--ink); }
.plain .facts { margin-top: 2px; }

/* An open tool keeps its signature pinned under the bar, so a long one can be closed from anywhere. */
.row[open] { padding-bottom: 14px; border-bottom-color: transparent; }
.row[open] > summary { position: sticky; top: calc(var(--bar) - 1px); z-index: 1; margin-inline: -20px; padding: 13px 20px; border-radius: 0 0 6px 6px; background: var(--field); color: var(--on-field); }
.row[open] > summary:focus-visible { outline-color: var(--spot); outline-offset: -4px; }
.row[open] > summary :is(.dim, .parameter, .rest) { color: var(--on-field-soft); }
.row[open] > summary:hover .name { color: var(--spot); }
.row[open] > summary .brief { text-align: right; color: var(--on-field-soft); }
.row[open] > summary .brief > * { display: none; }
.row[open] > summary .brief::after { content: "Close"; font-size: 14px; text-decoration: underline; text-underline-offset: .2em; }
.row[open] > .facts { padding-top: 16px; }
.row > .facts .source { margin-left: auto; }
.columns { padding: 14px 0 28px; align-items: start; }
.description { color: var(--soft); font-size: 14.5px; overflow-wrap: anywhere; }
.description p + p, .notice + p { margin-top: .55em; }
.description .lead { color: var(--ink); font-size: 18px; line-height: 1.48; margin-bottom: 14px; }
.notice { margin: 0 0 14px; padding: 2px 0 2px 14px; border-left: 3px solid var(--write); color: var(--ink); }

/* ---------- Field lists ---------- */
h4 { display: inline; font-weight: 650; }
h5 { margin-top: 14px; color: var(--soft); font-size: 13px; }
h5 code { color: var(--ink); }
h5 + .fields { margin-top: 6px; }
.inputs { padding-bottom: 18px; }
.field { display: grid; grid-template-columns: minmax(110px, 30%) minmax(0, 1fr); gap: 2px 20px; padding: 10px 0; border-top: 1px solid var(--line); color: var(--soft); font-size: 14px; line-height: 1.5; }
.field-name code { color: var(--ink); font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.default { display: block; font: 12.5px/1.5 var(--mono); overflow-wrap: anywhere; }
.field-about { overflow-wrap: anywhere; }
.type { color: var(--ink); font: 13px/1.55 var(--mono); }
.limits { margin-left: 8px; color: var(--soft); font-family: var(--sans); }
.lit { color: var(--link); }
.none { margin-top: 6px; color: var(--soft); }
.more { border-top: 1px solid var(--line); }
.more > summary { display: flex; align-items: baseline; gap: 10px; padding: 11px 0; }
.more > summary span { color: var(--soft); font-size: 13px; }
.more > summary::after, .sub > summary::after { content: ""; width: 7px; height: 7px; margin-left: auto; border: solid var(--soft); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg) translate(-2px, -2px); }
.more[open] > summary::after, .sub[open] > summary::after { transform: rotate(225deg) translate(-2px, -2px); }
.more > .code { margin-bottom: 16px; }
.sub { margin-top: 4px; }
.sub > summary { display: inline-flex; align-items: center; gap: 8px; color: var(--link); font-size: 13px; }
.sub > summary::after { width: 6px; height: 6px; margin: 0; }
.sub > .fields { margin-top: 8px; padding-left: 14px; border-left: 2px solid var(--line); }
.sub > .fields > .field:first-child { padding-top: 0; border-top: 0; }
.values { margin-top: 4px; font: 13px/1.6 var(--mono); }

/* ---------- Footer ---------- */
/* The border image paints past the footer's column to both edges of the window, and adds no scroll width. */
footer { margin-top: 64px; padding-bottom: 40px; color: var(--soft); font-size: 14px; border-image: linear-gradient(in oklab, var(--paper), var(--dawn)) fill 0 / 0 / 0 100vw; }
footer h2 { margin-bottom: 8px; color: var(--ink); font-size: 17px; letter-spacing: -.01em; }
footer ul { margin: 0 0 12px; padding: 0; list-style: none; }
footer li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 12px; padding: 3px 0; }
footer li a { font: 600 14px/1.55 var(--mono); }
footer .code { margin-top: 12px; }
footer .code pre { background: var(--paper); white-space: pre-wrap; }
.credits { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: 32px var(--gutter); padding: 22px 0 30px; border-top: 2px solid var(--glow); }
.links { display: flex; flex-wrap: wrap; gap: 4px 22px; padding-top: 16px; border-top: 1px solid var(--line); }

@media (max-width: 920px) {
  .masthead .wrap, .row > summary, .plain, .columns { grid-template-columns: minmax(0, 1fr); }
  .columns { gap: 20px; }
  .bar { position: static; }
  /* Below 16px, iOS zooms the page when the field takes focus. */
  .bar input[type=search] { width: 100%; margin-left: 0; font-size: 16px; }
  .row { scroll-margin-top: 0; }
  .row[open] > summary { top: 0; grid-template-columns: minmax(0, 1fr) auto; border-radius: 0; }
}
@media (max-width: 560px) {
  .connect { margin-inline: -6px; padding: 16px 14px; }
  .endpoint { padding: 0 8px; }
  .field { grid-template-columns: minmax(0, 1fr); }
  .default { display: inline; margin-left: 10px; }
}
/* Controls that only work with the script. */
@media (scripting: none) {
  [data-copy], [data-search], .filter { display: none; }
}
@media (forced-colors: active) {
  :checked + span { outline: 2px solid; }
  /* Gradients are images, which the forced palette leaves in place. */
  .masthead { background: none; }
  footer { border-image: none; }
}
`;

/**
 * The page's one `<style>` block.
 *
 * `buildServerManifest` is the primary defense against CSS injection through
 * `accent` — it throws on malformed values at startup. This function adds a
 * second line of defense for callers that construct a manifest directly
 * (tests, programmatic use): anything that fails the CSS-safety check is
 * replaced with the default accent.
 */
export function renderStyles(accent: string): SafeHtml {
  const safeAccent = isSafeCssColor(accent) ? accent : DEFAULT_LANDING_ACCENT;
  // Every tone keeps the accent's alpha, so a translucent one would fade the text with the page.
  return unsafeRaw(
    `<style>:root { --accent: oklch(from ${safeAccent} l c h / 1); }${STYLES}</style>`,
  );
}
