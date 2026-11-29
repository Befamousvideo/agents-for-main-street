// Shared /llms.txt and /llms-full.txt builders. CJS so Next routes and scripts/check.mjs can load this file.
// Catalog mirrors app/sitemap.js: homepage + site.pages + site.static + taxonomy group hubs + synthetic indexes.

const site = require("../content/site.json");
const tax = require("../content/taxonomy.json");

const TEXT_PLAIN = "text/plain; charset=utf-8";
const SIZE_LIMIT = 2 * 1024 * 1024;
const ORIGIN = `https://${site.domain}`;

function isIndexable(p) {
  if (!p || p.draft || p.noindex) return false;
  if (p.robots === "noindex") return false;
  if (p.robots && typeof p.robots === "object" && p.robots.index === false) return false;
  return true;
}

function abs(href) {
  if (!href) return "";
  if (/^https?:\/\//i.test(href)) return href;
  return href.startsWith("/") ? ORIGIN + href : ORIGIN + "/" + href;
}

function pageUrl(p) {
  return p.path === "/" ? ORIGIN + "/" : ORIGIN + p.path;
}

const human = (s) => s.split("-").map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
const byName = (a, b) => a.name.localeCompare(b.name);
const real = () => [...site.pages, ...site.static].filter(isIndexable);

function synthetic() {
  const have = new Set(real().map(p => p.path));
  const out = new Map();
  for (const p of site.pages) {
    if (!isIndexable(p)) continue;
    const parts = p.path.slice(1).split("/");
    for (let i = 1; i < parts.length; i++) {
      const path = "/" + parts.slice(0, i).join("/");
      if (!have.has(path) && !out.has(path)) {
        out.set(path, { path, auto: true, title: human(parts[i - 1]), summary: `All ${site.name} pages under ${human(parts[i - 1])}.` });
      }
    }
  }
  return [...out.values()];
}

function taxGroups() {
  return tax.groups.slice().sort((a, b) => (!!a.last - !!b.last) || byName(a, b))
    .map(g => ({
      ...g,
      path: `/industries/${g.slug}`,
      industries: g.industries.slice().sort(byName).map(i => ({
        ...i,
        path: `/industries/${i.slug}`,
        recipes: site.pages.filter(p => isIndexable(p) && p.group === "recipes" && p.path.startsWith(`/industries/${i.slug}/`))
      })).filter(i => i.recipes.length)
    }))
    .filter(g => g.industries.length);
}

function groupPages() {
  return taxGroups().map(g => ({
    path: g.path,
    taxGroup: g.slug,
    title: `AI automations for ${g.name}`,
    summary: `${g.summary} Recipes grouped by industry.`
  }));
}

function allPages() {
  return [...real(), ...groupPages(), ...synthetic()];
}

function homePage() {
  return { path: "/", title: site.home.h1, summary: site.home.lead, home: true };
}

function catalog() {
  return [homePage(), ...allPages()].filter(isIndexable);
}

function isCore(p) {
  if (p.path === "/" || p.home) return true;
  if (site.static.some(s => s.path === p.path)) return true;
  if (p.group === "hubs" || p.group === "recipes" || p.taxGroup) return true;
  return false;
}

function childrenOf(path) {
  return site.pages.filter(c => isIndexable(c) && c.path.startsWith(path + "/") && c.group !== "hubs");
}

function linkLine(p) {
  return `- [${p.title}](${pageUrl(p)}): ${p.summary}`;
}

function tableMd(rows) {
  if (!rows?.length) return "";
  const fmt = r => "| " + r.map(c => String(c).replace(/\|/g, "\\|")).join(" | ") + " |";
  const head = fmt(rows[0]);
  const sep = "| " + rows[0].map(() => "---").join(" | ") + " |";
  return [head, sep, ...rows.slice(1).map(fmt)].join("\n");
}

function blockMd(b) {
  const lines = [];
  if (b.h) lines.push(`### ${b.h}`, "");
  if (b.p) for (const t of b.p) lines.push(String(t), "");
  if (b.ol) { b.ol.forEach((t, i) => lines.push(`${i + 1}. ${t}`)); lines.push(""); }
  if (b.ul) { b.ul.forEach(t => lines.push(`- ${t}`)); lines.push(""); }
  if (b.pre) lines.push("```", b.pre, "```", "");
  if (b.table) lines.push(tableMd(b.table), "");
  if (b.mailing && site.mailingAddress) lines.push(site.mailingAddress, "");
  return lines.join("\n");
}

function homeBody() {
  const h = site.home;
  const lines = [];
  if (h.buttons?.length) {
    lines.push("### Start here", "");
    for (const b of h.buttons) lines.push(`- [${b.label}](${abs(b.href)})`);
    lines.push("");
  }
  for (const s of h.sections || []) {
    lines.push(`### ${s.title}`, "");
    const items = s.group === "hubs"
      ? taxGroups().map(g => ({ title: g.name, path: g.path, summary: g.industries.map(i => i.name).join(", ") }))
      : site.pages.filter(p => isIndexable(p) && p.group === s.group);
    for (const p of items) lines.push(linkLine(p));
    lines.push("");
  }
  if (h.faq?.length) {
    lines.push("### FAQ", "");
    for (const f of h.faq) lines.push(`#### ${f.q}`, "", f.a, "");
  }
  return lines.join("\n");
}

function taxListingMd(only) {
  const gs = taxGroups().filter(g => !only || g.slug === only);
  const lines = [];
  for (const g of gs) {
    if (!only) lines.push(`### ${g.name}`, "");
    for (const i of g.industries) {
      lines.push(`${only ? "###" : "####"} ${i.name}`, "");
      for (const r of i.recipes) lines.push(linkLine(r));
      lines.push("");
    }
  }
  return lines.join("\n");
}

function childrenMd(path) {
  const kids = childrenOf(path);
  if (!kids.length) return "";
  return "### Pages in this section\n\n" + kids.map(linkLine).join("\n") + "\n";
}

function storedBody(p) {
  const lines = [];
  if (p.flag) lines.push(`**Note:** ${p.flag}`, "");
  if (p.effectiveDate) lines.push(`Effective date: ${p.effectiveDate}`, "");
  if (p.updated) lines.push(`Last updated: ${p.updated}`, "");
  if (p.steps?.length) {
    lines.push("### Steps", "");
    p.steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
    lines.push("");
  }
  for (const b of p.blocks || []) lines.push(blockMd(b));
  if (p.faq?.length) {
    lines.push("### FAQ", "");
    for (const f of p.faq) lines.push(`#### ${f.q}`, "", f.a, "");
  }
  if (p.form) {
    lines.push(`### ${p.form.title || "Form"}`, "");
    if (p.form.note) lines.push(p.form.note, "");
  }
  const cta = p.cta && p.cta !== false ? p.cta : null;
  if (cta?.title) {
    lines.push(`### ${cta.title}`, "", cta.text || "");
    if (cta.button && cta.href) lines.push("", `[${cta.button}](${abs(cta.href)})`);
    lines.push("");
  }
  return lines.join("\n");
}

function generatedBody(p) {
  if (p.home) return homeBody();
  if (p.taxGroup) return taxListingMd(p.taxGroup);
  if (p.path === "/industries") return taxListingMd();
  if (p.auto || p.group === "hubs" || p.path === "/tips") return childrenMd(p.path);
  return "";
}

function pageSection(p, { summaryOnly } = {}) {
  const lines = [`## ${p.title}`, "", pageUrl(p), ""];
  if (p.summary) lines.push(`> ${p.summary}`, "");
  if (summaryOnly) {
    lines.push("_Summary only in this file; see the page URL for full text._", "");
    return lines.join("\n").trimEnd();
  }
  const body = (storedBody(p) + "\n" + generatedBody(p)).replace(/\n{3,}/g, "\n\n").trim();
  if (body) lines.push(body, "");
  return lines.join("\n").trimEnd();
}

function header({ truncated } = {}) {
  const lines = [
    `# ${site.name}`,
    "",
    `> ${site.description}`,
    "",
    `Full readable text of every public, indexable page. Compact index: [llms.txt](${ORIGIN}/llms.txt).`
  ];
  if (truncated) {
    lines.push("", "This file would exceed ~2 MB with full text for every page, so core pages (home, about, industry hubs, and recipes) include full text and the rest include a summary only.");
  }
  return lines.join("\n") + "\n\n";
}

function assemble(pages, summaryOnly) {
  return header({ truncated: !!summaryOnly }) + pages.map(p => pageSection(p, { summaryOnly: summaryOnly && !isCore(p) })).join("\n\n") + "\n";
}

function llmsFullTxt() {
  const pages = catalog();
  const full = assemble(pages, false);
  if (Buffer.byteLength(full, "utf8") <= SIZE_LIMIT) return full;
  const mixed = assemble(pages, true);
  if (Buffer.byteLength(mixed, "utf8") <= SIZE_LIMIT) return mixed;
  const fallback = header({ truncated: true }) + pages.map(p => pageSection(p, { summaryOnly: !(p.path === "/" || site.static.some(s => s.path === p.path)) })).join("\n\n") + "\n";
  return fallback;
}

function llmsTxt() {
  const pages = site.pages.filter(p => isIndexable(p) && p.group !== "tips");
  const tips = site.pages.filter(p => isIndexable(p) && p.group === "tips");
  const about = site.static.filter(isIndexable);
  let t = `# ${site.name}\n\n> ${site.description}\n\nFull page text: [llms-full.txt](${ORIGIN}/llms-full.txt).\n\n## Key pages\n` +
    pages.map(p => `- [${p.title}](${ORIGIN}${p.path}): ${p.summary}`).join("\n");
  if (tips.length) {
    t += `\n\n## Tips\n` + tips.map(p => `- [${p.title}](${ORIGIN}${p.path}) (updated ${p.updated || ""}): ${p.summary}`).join("\n");
  }
  t += `\n\n## Industry groups\n` + taxGroups().map(g => `- [${g.name}](${ORIGIN}${g.path}): ` + g.industries.map(i => `${i.name} (${ORIGIN}${i.path})`).join(", ")).join("\n");
  t += `\n\n## About\n` + about.map(p => `- [${p.title}](${ORIGIN}${p.path})`).join("\n") + "\n";
  return t;
}

module.exports = {
  TEXT_PLAIN,
  SIZE_LIMIT,
  ORIGIN,
  isIndexable,
  catalog,
  allPages,
  taxGroups,
  llmsTxt,
  llmsFullTxt
};
