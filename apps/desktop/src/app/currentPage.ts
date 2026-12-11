/** The shown page's `<main>`: the only page in the document (app/KeptPage.tsx). */
export function currentPage(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".app-pages main");
}
