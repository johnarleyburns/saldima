// SPDX-License-Identifier: AGPL-3.0-only

/** Shows the server's UTC times in the reader's own time zone. */
const local = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
});
for (const element of document.querySelectorAll<HTMLTimeElement>("time[data-local]")) {
  const at = Date.parse(element.dateTime);
  if (Number.isNaN(at)) continue;
  element.title = element.textContent ?? "";
  element.textContent = local.format(at);
}

export {};
