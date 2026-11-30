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
