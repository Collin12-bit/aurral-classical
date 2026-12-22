import { LIMITS } from "../src/model/work-pages.js";

// Upstream's page schema (backend/services/plugins/pluginContract.ts),
// checked as it checks: strings trimmed, then measured.
export function pageProblems(page) {
  const problems = [];
  const text = (value, where, max, optional = true) => {
    if (value === undefined && optional) return;
    if (typeof value !== "string" || !value.trim() || value.trim().length > max)
      problems.push(`${where}: ${JSON.stringify(value)}`);
  };
  const ids = (list, where) => {
    if (list === undefined) return;
    if (
      !Array.isArray(list) ||
      list.length > LIMITS.itemTrackIds ||
      !list.every((id) => Number.isSafeInteger(id) && id > 0)
    )
      problems.push(`${where}.trackIds`);
  };
  const actions = (list, where) => {
    if (list === undefined) return;
    if (!Array.isArray(list) || list.length > LIMITS.rowActions)
      return problems.push(`${where}.actions`);
    list.forEach((action, i) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(action.id))
        problems.push(`${where}.actions[${i}].id`);
      text(action.label, `${where}.actions[${i}].label`, 40, false);
    });
  };
  const { header, sections } = page;
  text(header.title, "header.title", 200, false);
  text(header.label, "header.label", 120);
  text(header.detail, "header.detail", 400);
  ids(header.trackIds, "header");
  actions(header.actions, "header");
  if (sections.length > LIMITS.sections) problems.push("sections");
  const unique = new Set(header.trackIds || []);
  sections.forEach((section, s) => {
    const where = `sections[${s}]`;
    text(section.id, `${where}.id`, 120);
    text(section.title, `${where}.title`, 120);
    text(section.detail, `${where}.detail`, 300);
    if (section.type === "text")
      return text(section.body, `${where}.body`, 4000);
    const max = section.type === "featured" ? LIMITS.featured : LIMITS.items;
    if (!Array.isArray(section.items) || section.items.length > max)
      return problems.push(`${where}.items`);
    section.items.forEach((item, i) => {
      const at = `${where}.items[${i}]`;
      text(item.id, `${at}.id`, 120, false);
      text(item.title, `${at}.title`, 200, false);
      text(item.label, `${at}.label`, 120);
      text(item.detail, `${at}.detail`, 300);
      text(item.meta, `${at}.meta`, 120);
      ids(item.trackIds, at);
      actions(item.actions, at);
      for (const id of item.trackIds || []) unique.add(id);
    });
  });
  if (unique.size > LIMITS.pageTrackIds)
    problems.push(`${unique.size} track IDs`);
  if (Buffer.byteLength(JSON.stringify(page)) > LIMITS.bytes)
    problems.push("size");
  return problems;
}
