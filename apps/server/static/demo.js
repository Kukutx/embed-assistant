// The script of the demo page (demo.html), a page a host would own: it draws ordinary site
// content, and the assistant arrives from one script tag. ?gallery=template:wgt_...,... switches
// between example sites; ?widget=wgt_... shows a single generic page. A file of its own, as the
// page's Content-Security-Policy runs no inline script.
const params = new URLSearchParams(location.search);
const PRODUCT = {
  brand: "Your product", kind: "Any website or app", nav: ["Docs", "Pricing", "Support"],
  headline: "A demo page with the assistant embedded",
  lead: "This page stands in for any existing website. The chat button in the corner comes from one script tag.",
  accent: "#2563eb",
  topics: [
    { title: "One script tag", summary: "Works with any framework, CMS or static site. The UI lives in a Shadow DOM and never clashes with page styles." },
    { title: "Grounded answers", summary: "Answers come from your own knowledge sources, with numbered citations." },
    { title: "Any model", summary: "Claude, any OpenAI-compatible endpoint, local models, or the built-in offline mode." },
  ],
  suggestions: ["How do I embed the assistant?", "How do signed-in users work?"],
};
const el = (tag, props, text) => Object.assign(document.createElement(tag), props, text === undefined ? {} : { textContent: text });

function render(site, others, current) {
  document.title = `${site.brand} · m-ai-a demo`;
  document.documentElement.style.setProperty("--accent", site.accent);
  const nav = document.getElementById("nav");
  const logo = el("div", { className: "logo" });
  logo.append(el("i"), el("span", { style: "color:inherit;font-weight:600;font-size:inherit" }, site.brand));
  nav.append(logo, ...site.nav.map((n) => el("span", {}, n)));
  document.getElementById("kind").textContent = site.kind;
  document.getElementById("headline").textContent = site.headline;
  document.getElementById("lead").textContent = site.lead;
  const ask = document.getElementById("ask");
  for (const q of site.suggestions) {
    const b = el("button", { type: "button" }, `Ask “${q}”`);
    b.onclick = () => window.MAiA?.ask(q);
    ask.append(b);
  }
  document.getElementById("topicsTitle").textContent = others ? "What the assistant knows on this site" : "";
  document.getElementById("topics").append(...site.topics.map((t) => {
    const c = el("div", { className: "card" });
    c.append(el("h3", {}, t.title), el("p", {}, t.summary));
    return c;
  }));
  if (others) {
    document.getElementById("footer").textContent = `${site.brand} is a fictional ${site.kind.toLowerCase()} made for this demo. Each site has its own knowledge, assistant settings and widget theme; the code is the same.`;
    const tabs = document.getElementById("tabs");
    for (const o of others) {
      const u = new URLSearchParams(params);
      u.set("site", o.template);
      const a = el("a", { href: `?${u}` }, o.brand);
      a.append(el("span", {}, o.kind));
      if (o.template === current) a.setAttribute("aria-current", "page");
      tabs.append(a);
    }
    document.getElementById("gallery").hidden = false;
    tabs.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "center" });
  }
}

function embed(widget) {
  const s = document.createElement("script");
  s.src = "/widget/loader.js";
  s.async = true;
  s.dataset.widgetId = widget;
  for (const k of ["locale", "mode", "position", "accentColor", "open"]) if (params.get(k)) s.dataset[k] = params.get(k);
  document.body.appendChild(s);
}

async function start() {
  const gallery = (params.get("gallery") ?? "").split(",").map((p) => p.split(":")).filter((p) => p.length === 2 && p[1]);
  if (gallery.length) {
    const all = await fetch("/demo/sites.json").then((r) => r.json()).catch(() => []);
    const ids = new Map(gallery);
    const sites = all.filter((s) => ids.has(s.template));
    const current = sites.find((s) => s.template === params.get("site")) ?? sites[0];
    if (current) {
      render(current, sites, current.template);
      embed(ids.get(current.template));
      return;
    }
  }
  render(PRODUCT, null, null);
  const widget = params.get("widget");
  if (widget) embed(widget);
  else document.getElementById("warn").hidden = false;
}
start();
