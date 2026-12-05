import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Page } from "./Routes";

it("renders the title and all actions in the header before the page content", () => {
  const actions = createElement(Fragment, null, createElement("button", null, "More"), createElement("button", null, "Add"));
  const html = renderToStaticMarkup(createElement(Page, { route: "contacts", actions }, "Contacts list"));
  expect(html).toContain(
    '<h1 class="top-intro-title">Contacts</h1><div class="top-intro-actions"><button>More</button><button>Add</button></div></header>Contacts list',
  );
});

it("omits the actions group when there are no actions", () => {
  expect(renderToStaticMarkup(createElement(Page, { route: "settings" }))).not.toContain("top-intro-actions");
});

it("centres a form page's column at the form width and leaves other pages at the page width", () => {
  expect(renderToStaticMarkup(createElement(Page, { route: "pay", width: "form" }))).toContain('<div class="page-column page-width-form">');
  expect(renderToStaticMarkup(createElement(Page, { route: "coinJoin", width: "content" }))).toContain('<div class="page-column page-width-content">');
  expect(renderToStaticMarkup(createElement(Page, { route: "settings" }))).toContain('<div class="page-column">');
});

it("wraps a filling page's content so it takes the window's height", () => {
  const html = renderToStaticMarkup(createElement(Page, { route: "contacts", fill: true }, "List"));
  expect(html).toContain('<main class="page page-contacts page-filled"');
  expect(html).toContain('<div class="page-column page-fill">');
  expect(html).toContain('<div class="page-fill-body">List</div>');
});

it("keeps a filling page's own width: the combined rules outrank the fill column's cap", () => {
  const css = readFileSync(resolve(__dirname, "../styles/app.css"), "utf8");
  expect(css).toMatch(/\.page-column\.page-fill\.page-width-form \{\s*max-width: calc\(var\(--dw-layout-form-max-width\) \+ 2 \* var\(--dw-layout-page-padding-h\)\);/);
  expect(css).toMatch(/\.page-column\.page-fill\.page-width-content \{\s*max-width: calc\(var\(--dw-layout-content-max-width\) \+ 2 \* var\(--dw-layout-page-padding-h\)\);/);
  const html = renderToStaticMarkup(createElement(Page, { route: "contacts", width: "content", fill: true }, "List"));
  expect(html).toContain('<div class="page-column page-width-content page-fill">');
});
