import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resetCatalogV69CacheForTests } from "../dist/data-v69.js";
import { filterProductsBySearchV69, sortProductsV69 } from "../dist/render-v69.js";
import { app } from "../dist/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_FILE = path.join(ROOT, "data", "catalog-v69.json");
const chromeCandidates = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const executablePath = chromeCandidates.find((candidate) => existsSync(candidate));
const remoteOrigin = process.env.V69_E2E_ORIGIN?.replace(/\/$/, "");

async function exclusionFixture() {
  const raw = JSON.parse(await readFile(CATALOG_FILE, "utf8"));
  const limited = raw.products.filter(
    (product) => product.availability === "limited" && typeof product.source?.url === "string",
  );
  assert.ok(limited.length >= 2);
  const directory = await mkdtemp(path.join(tmpdir(), "farmagreen-v69-e2e-"));
  const file = path.join(directory, "catalog-exclusions-v69.local.json");
  // Include a source label that the older local snapshot did not contain.
  // The same privacy gate must hold before and after client hydration.
  const catalogFile = path.join(directory, "catalog.json");
  raw.magentoCategoryPaths = {
    ...raw.magentoCategoryPaths,
    "6485": ["Promos Especiales", "Noviembre", "RED (GPSfarma s version)"],
  };
  const visible = raw.products.find((product) => !limited.slice(0, 2).some((entry) => entry.publicId === product.publicId));
  assert.ok(visible);
  visible.magentoCategories = [
    ...(visible.magentoCategories || []).filter((category) => category.id !== "6485"),
    { id: "6485", name: "RED (GPSfarma s version)" },
  ];
  visible.magentoTaxonomyAttached = true;
  await writeFile(catalogFile, JSON.stringify(raw), "utf8");
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      notes: "fixture efímero de la prueba real",
      skus: [],
      barcodes: [],
      urls: [`${limited[0].source.url}?e2e_private=1`],
      hidden: {
        [limited[1].publicId]: {
          reason: "Discontinuado",
          at: "2026-07-30T00:00:00.000Z",
        },
      },
    }),
    "utf8",
  );
  return { directory, file, catalogFile };
}

async function startServer() {
  const fixture = await exclusionFixture();
  const previous = {
    catalog: process.env.V69_CATALOG_FILE,
    exclusions: process.env.V69_EXCLUSIONS_FILE,
    required: process.env.V69_REQUIRE_EXCLUSIONS,
  };
  process.env.V69_CATALOG_FILE = fixture.catalogFile;
  process.env.V69_EXCLUSIONS_FILE = fixture.file;
  process.env.V69_REQUIRE_EXCLUSIONS = "1";
  resetCatalogV69CacheForTests();
  const server = app({ ...process.env, NODE_ENV: "test", V69_LOCAL_PREVIEW: "1" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    async cleanup() {
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (previous.catalog === undefined) delete process.env.V69_CATALOG_FILE;
      else process.env.V69_CATALOG_FILE = previous.catalog;
      if (previous.exclusions === undefined) delete process.env.V69_EXCLUSIONS_FILE;
      else process.env.V69_EXCLUSIONS_FILE = previous.exclusions;
      if (previous.required === undefined) delete process.env.V69_REQUIRE_EXCLUSIONS;
      else process.env.V69_REQUIRE_EXCLUSIONS = previous.required;
      resetCatalogV69CacheForTests();
      await rm(fixture.directory, { recursive: true, force: true });
    },
  };
}

async function runtimeTarget() {
  if (remoteOrigin) {
    return {
      origin: remoteOrigin,
      async cleanup() {},
    };
  }
  return startServer();
}

async function firstRowColumns(page) {
  return page.locator("#gridV69 .v66-card").evaluateAll((cards) => {
    const rects = cards.slice(0, 10).map((card) => card.getBoundingClientRect());
    const firstTop = rects[0]?.top;
    return rects.filter((rect) => Math.abs(rect.top - firstTop) < 2).length;
  });
}

async function hasHorizontalOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
}

function tie(left, right) {
  return (
    String(left.name || "").localeCompare(String(right.name || ""), "es", {
      sensitivity: "base",
      numeric: true,
    }) ||
    String(left.publicId || "").localeCompare(String(right.publicId || ""), "es", {
      sensitivity: "base",
      numeric: true,
    })
  );
}

function currentPrice(product) {
  return Math.round(Number(product.offerPrice || product.listPrice || 0));
}

function publicAvailabilitySummary(products) {
  return products.reduce(
    (summary, product) => {
      if (product.availability === "available_reference") summary.available += 1;
      else if (product.availability === "unavailable_reference") summary.unavailable += 1;
      else summary.unverified += 1;
      return summary;
    },
    { available: 0, unavailable: 0, unverified: 0 },
  );
}

function expectedFirst(products, sort) {
  const copy = sort === "sin-stock"
    ? products.filter((product) => product.availability === "unavailable_reference")
    : [...products];
  if (sort === "disponibilidad") {
    const rank = (product) => product.availability === "available_reference" ? 0 : product.availability === "unverified" ? 1 : 2;
    copy.sort(
      (left, right) =>
        rank(left) - rank(right) ||
        (right.discountPercent || 0) - (left.discountPercent || 0) ||
        (right.savingAmount || 0) - (left.savingAmount || 0) ||
        tie(left, right),
    );
  } else if (sort === "sin-stock") {
    copy.sort(tie);
  } else if (sort === "descuento" || sort === "relevancia") {
    copy.sort(
      (left, right) =>
        (right.discountPercent || 0) - (left.discountPercent || 0) ||
        (right.savingAmount || 0) - (left.savingAmount || 0) ||
        tie(left, right),
    );
  } else if (sort === "marca") {
    const offers = copy.filter(product => product.discountPercent > 0 || product.promotion);
    return (offers.length ? offers : copy).sort(
      (left, right) =>
        left.brand.name.localeCompare(right.brand.name, "es", { sensitivity: "base" }) ||
        tie(left, right),
    )[0];
  } else if (sort === "precio-asc") {
    copy.sort((left, right) => currentPrice(left) - currentPrice(right) || tie(left, right));
  } else if (sort === "precio-desc") {
    copy.sort((left, right) => currentPrice(right) - currentPrice(left) || tie(left, right));
  } else {
    copy.sort(tie);
  }
  return copy[0];
}

async function firstCardProductId(page) {
  return page
    .locator("#gridV69 .v65-hit")
    .first()
    .evaluate((link) => new URL(link.href).pathname.split("/").filter(Boolean).at(-1));
}

async function cardVisualState(page, origin, product) {
  const query = product.barcode || product.name;
  await page.goto(`${origin}/catalogo-v6-9/?scope=todo&q=${encodeURIComponent(query)}`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
  await page.waitForFunction(
    (slug) => document.querySelector("#gridV69 .v65-hit")?.getAttribute("href")?.includes(slug),
    product.publicId,
  );
  return page.locator("#gridV69 .v66-card").first().evaluate((card) => {
    const action = card.querySelector(".v66-ask");
    const stock = card.querySelector(".v69-stock");
    const stockText = stock?.querySelector("strong");
    return {
      actionText: action?.textContent?.trim(),
      actionHeight: Math.round(action?.getBoundingClientRect().height || 0),
      actionColor: action ? getComputedStyle(action).backgroundColor : "",
      actionTextColor: action ? getComputedStyle(action).color : "",
      stockWidth: Math.round(stock?.getBoundingClientRect().width || 0),
      stockHeight: Math.round(stock?.getBoundingClientRect().height || 0),
      stockWeight: Number.parseInt(stockText ? getComputedStyle(stockText).fontWeight : "0", 10),
      stockFontSize: Number.parseFloat(stockText ? getComputedStyle(stockText).fontSize : "0"),
      stockOverflows: Boolean(
        stock &&
          (stock.scrollWidth > stock.clientWidth + 1 ||
            (stockText && stockText.scrollWidth > stockText.clientWidth + 1)),
      ),
    };
  });
}

async function selectSort(page, products, sort) {
  await page.locator("#sortV69").selectOption(sort);
  await page.waitForFunction(
    (expected) => new URL(location.href).searchParams.get("orden") === expected,
    sort === "relevancia" ? null : sort,
  );
  const expected = expectedFirst(products, sort);
  await page.waitForFunction(
    (publicId) =>
      document
        .querySelector("#gridV69 .v65-hit")
        ?.getAttribute("href")
        ?.includes(`/p/${publicId}`),
    expected.publicId,
  );
  assert.equal(await firstCardProductId(page), expected.publicId);
}

test("V6.9 renderiza stock, orden, exclusividad y 5/2 columnas sin fuga del proveedor", { timeout: 180_000 }, async () => {
  assert.ok(executablePath, "No se encontró Chrome/Chromium; definí CHROME_PATH para ejecutar la guarda visual.");
  const runtime = await runtimeTarget();
  let browser;

  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      window.__metaEvents = [];
      window.fbq = (...args) => window.__metaEvents.push(args);
      window.__catalogRequestPhasesV69 = [];
      const originalFetch = window.fetch;
      window.fetch = (...args) => {
        if (new URL(String(args[0]), location.href).pathname === "/api/catalog-v6-9") {
          window.__catalogRequestPhasesV69.push(document.readyState);
        }
        return originalFetch(...args);
      };
    });
    const providerRequests = [];
    const catalogApiRequests = [];
    const consoleErrors = [];
    const failedResponses = [];
    const failedRequests = [];
    const capiEvents = [];
    page.on("request", (request) => {
      if (/gpsfarma/i.test(request.url())) providerRequests.push(request.url());
      if (new URL(request.url()).pathname === "/api/catalog-v6-9") catalogApiRequests.push(request.url());
    });
    page.on("requestfailed", (request) => {
      const failure = request.failure();
      if (failure?.errorText !== "net::ERR_ABORTED") {
        failedRequests.push({ url: request.url(), error: failure?.errorText });
      }
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        failedResponses.push({ url: response.url(), status: response.status() });
      }
    });
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    await page.route("**/media-v6-9/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>',
      }),
    );
    await page.route("https://storage.googleapis.com/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>',
      }),
    );
    await page.route("https://www.googletagmanager.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/javascript", body: "" }),
    );
    await page.route("**/api/meta-events-v6-9", (route) => {
      capiEvents.push(JSON.parse(route.request().postData() || "{}"));
      return route.fulfill({ status: 202, contentType: "application/json", body: '{"accepted":true}' });
    });

    const apiResponse = await fetch(`${runtime.origin}/api/catalog-v6-9`);
    assert.equal(apiResponse.status, 200);
    const apiText = await apiResponse.text();
    assert.doesNotMatch(apiText, /gpsfarma|provider|"sku"|"source"/i);
    const api = JSON.parse(apiText);
    const availabilityLabels = Object.fromEntries(
      api.products.map((product) => [product.publicId, product.availabilityLabel]),
    );
    assert.ok(api.products.every((product) => typeof product.barcode === "string"));
    assert.equal(api.totalProducts, api.products.length);
    assert.deepEqual(api.availabilitySummary, publicAvailabilitySummary(api.products));
    assert.equal(api.products.filter((product) => product.availability === "available_reference").length, api.availabilitySummary.available);
    assert.equal(api.products.filter((product) => product.availability === "unavailable_reference").length, api.availabilitySummary.unavailable);
    assert.equal(api.products.filter((product) => product.availability === "unverified").length, api.availabilitySummary.unverified);
    assert.equal(api.availabilitySummary.unverified, 0);

    await page.goto(`${runtime.origin}/?scope=todo`, { waitUntil: "domcontentloaded" });
    assert.doesNotMatch(await page.content(), /gps[\s._-]*farma/i);
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    assert.ok(catalogApiRequests.length <= 1, "La preparación automática nunca duplica el DTO.");
    assert.equal(await page.evaluate(() => window.__catalogRequestPhasesV69.every(phase => phase === "complete")), true,
      "La preparación automática no comienza antes de load.");
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 64, "PC debe renderizar 64 fichas sin descargar todo el catálogo.");
    assert.equal(await page.locator("#fg69-data").evaluate((data) => JSON.parse(data.textContent).pageSize), 64);
    await page.waitForFunction(() => window.__metaEvents.some(([command, event]) => command === "track" && event === "PageView"));
    await page.waitForTimeout(50);
    const browserPageView = await page.evaluate(() => window.__metaEvents.find(([command, event]) => command === "track" && event === "PageView"));
    const capiPageView = capiEvents.find((event) => event.event_name === "PageView" && event.event_id === browserPageView[3]?.eventID);
    assert.ok(browserPageView[3]?.eventID);
    assert.ok(capiPageView, "PageView debe compartir event_id entre Pixel y CAPI.");
    assert.equal(capiPageView.event_source_url, `${runtime.origin}/?scope=todo`);
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => Array.from(entry)[0] === "config" && Array.from(entry)[1] === "G-SL7GG138WV")), true);
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => Array.from(entry)[0] === "config" && Array.from(entry)[1] === "AW-18405204387")), true);
    await page.locator(".topwa").evaluate((link) => {
      link.addEventListener("click", (event) => event.preventDefault(), { once: true });
      link.click();
    });
    assert.equal(await page.evaluate(() => window.__metaEvents.filter(([, event]) => event === "Contact").length), 1);
    assert.equal(await page.evaluate(() => window.__metaEvents.filter(([, event]) => event === "Lead").length), 0);
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "generate_lead" && values[2]?.lead_type === "general" && values[2]?.method === "WhatsApp";
    })), true);
    assert.equal(new URL(page.url()).pathname, "/");
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 64);
    assert.equal(await page.locator("#showAllV69").count(), 1);
    assert.equal(await page.locator("#showAllV69").isHidden(), true);
    assert.equal(await page.locator("#countV69").isHidden(), false);
    await page.locator("#searchV69").fill("eucerin");
    await page.waitForFunction(
      () => location.pathname === "/" && new URL(location.href).searchParams.get("q") === "eucerin",
    );
    await page.waitForFunction(() => document.body.dataset.v69CatalogLoaded === "true");
    assert.equal(catalogApiRequests.length, 1, "Precarga e interacción deben compartir la única descarga del DTO.");
    assert.equal(new URL(catalogApiRequests[0]).searchParams.get("format"), "compact-v1");
    const cardWhatsappText = new URL(await page.locator("#gridV69 .v66-ask").first().getAttribute("href")).searchParams.get("text") || "";
    assert.match(cardWhatsappText, /https:\/\/farmagreenrosario\.web\.app\/p\/[a-f0-9]+/);
    assert.doesNotMatch(cardWhatsappText, /127\.0\.0\.1|localhost/);
    await page.waitForFunction(() =>
      window.__metaEvents.some(([, event, parameters]) => event === "Search" && parameters?.search_string === "eucerin"),
    );
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "search" && values[2]?.search_term === "eucerin";
    })), true);
    const rootCatalogUrl = page.url();
    await page.locator("#gridV69 .v65-hit").first().click();
    await page.waitForURL(/\/p\/[a-f0-9]+\/?$/);
    await page.waitForFunction(() => window.__metaEvents.some(([, event]) => event === "ViewContent"));
    const viewContent = await page.evaluate(() => window.__metaEvents.find(([, event]) => event === "ViewContent"));
    assert.equal(viewContent[2].content_type, "product");
    assert.equal(viewContent[2].currency, "ARS");
    assert.ok(viewContent[2].content_ids[0]);
    await page.waitForFunction(() => window.dataLayer?.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "view_item" && values[2]?.currency === "ARS";
    }));
    const pdpWhatsappText = new URL(await page.locator(".pdp .cta").getAttribute("href")).searchParams.get("text") || "";
    assert.match(pdpWhatsappText, /https:\/\/farmagreenrosario\.web\.app\/p\/[a-f0-9]+/);
    assert.doesNotMatch(pdpWhatsappText, /127\.0\.0\.1|localhost/);
    await page.locator(".pdp .cta").evaluate((link) => {
      link.addEventListener("click", (event) => event.preventDefault(), { once: true });
      link.click();
    });
    assert.equal(await page.evaluate(() => window.__metaEvents.filter(([, event]) => event === "Contact").length), 1);
    assert.equal(await page.evaluate(() => window.__metaEvents.filter(([, event]) => event === "Lead").length), 0);
    await page.waitForFunction(() => window.dataLayer?.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "generate_lead" && values[2]?.lead_type === "product" && values[2]?.method === "WhatsApp";
    }));
    assert.equal(await page.locator("[data-history-back]").count(), 1);
    const brandCatalogLink = page.locator(".v69-crumb-context");
    const productBrand = (await page.locator(".v67-pdp-card-top .v66-brand").textContent()).trim();
    assert.equal((await brandCatalogLink.textContent()).trim(), productBrand);
    assert.equal(new URL(await brandCatalogLink.getAttribute("href"), runtime.origin).searchParams.get("marca"), productBrand);
    assert.deepEqual(await brandCatalogLink.evaluate((link) => ({
      color: getComputedStyle(link).color,
      decoration: getComputedStyle(link).textDecorationLine,
    })), { color: "rgb(21, 87, 255)", decoration: "underline" });
    assert.equal(await page.locator(".v69-pdp-crumb a").first().evaluate((link) => getComputedStyle(link).textDecorationLine), "underline");
    await brandCatalogLink.click();
    await page.waitForFunction(
      (brand) => location.pathname === "/" && new URL(location.href).searchParams.get("marca") === brand,
      productBrand,
    );
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/p\/[a-f0-9]+\/?$/);
    await page.locator("[data-history-back]").click();
    await page.waitForURL(rootCatalogUrl);
    assert.equal(new URL(page.url()).pathname, "/");

    await page.goto(`${runtime.origin}/inicio-v6-9/`, { waitUntil: "domcontentloaded" });
    await page.locator(".v69-home-brand").first().waitFor();
    assert.equal(await page.locator("#buscar-v69").isVisible(), true);
    assert.equal(await page.locator("#sortV69").inputValue(), "relevancia");
    assert.equal(await page.locator('[data-filter-menu="brand"] .v67-menu-label').textContent(), "Elegir Marca");
    assert.equal(await page.locator("#brandSummaryV69").textContent(), "Todas");
    const publicBrands = [...new Set(api.products.map((product) => product.brand.name))];
    assert.equal(await page.locator(".v69-home-brand").count(), api.navigation.brands.length);
    assert.ok(publicBrands.includes("Productos Saludables"));
    assert.equal(
      await page.locator(".v69-home-brand h2").evaluateAll(
        (headings) => headings.filter((heading) => heading.textContent?.trim() === "Productos Saludables").length,
      ),
      1,
    );
    // The backoffice owns the menu: compare every name and its order instead
    // of freezing the legacy count or assuming the umbrella is always last.
    const navigationNames = api.navigation.brands.map((entry) => entry.name);
    assert.equal(new Set(navigationNames).size, navigationNames.length);
    assert.deepEqual(
      await page.locator(".v69-home-brand h2").evaluateAll(
        (headings) => headings.map((heading) => heading.textContent.trim()),
      ),
      navigationNames,
    );
    assert.deepEqual(
      await page.locator(".v67-brand-option .v67-brand-copy strong").allTextContents(),
      ["Todas", ...navigationNames],
    );
    assert.equal(
      api.navigation.brands.filter((entry) => entry.slug === "productos-saludables" && entry.kind === "collection").length,
      1,
    );
    assert.equal(api.navigation.brands.some((entry) => entry.name === "Goodskin"), false);
    const healthyOption = page.locator('.v67-brand-option[data-view="productos-saludables"]');
    assert.equal(await healthyOption.count(), 1);
    const healthyOptionText = await healthyOption.textContent();
    assert.match(healthyOptionText, /Productos Saludables/);
    assert.doesNotMatch(healthyOptionText, /\d+\s+productos|paraguas/i);
    assert.equal(await page.locator(".v69-home-brand h2", { hasText: "CeraVe" }).count(), 1);
    assert.equal(await page.locator(".v69-home-brand h2", { hasText: "Neutrogena" }).count(), 1);
    assert.equal(await page.locator(".v69-home-brand h2", { hasText: "Vitamin Way" }).count(), 1);
    assert.equal(await page.locator(".v69-home-brand h2", { hasText: "Capilatis" }).count(), 1);
    assert.equal(await page.locator(".v69-home-brand-index").count(), 0);
    assert.equal(await page.locator("#marcas-inicio-v69").getAttribute("class"), "v69-home-sections");
    assert.equal(await page.locator(".v69-home-brand").first().locator(".v66-card").count(), 10);
    assert.equal(
      await page.locator(".v69-home-brand").first().locator(".v66-card").evaluateAll((cards) => {
        const firstTop = cards[0]?.getBoundingClientRect().top;
        return cards.filter((card) => Math.abs(card.getBoundingClientRect().top - firstTop) < 2).length;
      }),
      5,
    );
    assert.equal(await hasHorizontalOverflow(page), false);

    const healthyCollectionCount = api.products.filter((product) =>
      (product.catalogViews || []).some(
        (view) => view.kind === "collection" && view.slug === "productos-saludables",
      ),
    ).length;
    if (healthyCollectionCount) {
      await page.goto(
        `${runtime.origin}/catalogo?scope=todo&view=productos-saludables`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
      await page.waitForFunction(
        (expected) => document.querySelector("#countV69")?.textContent === `64 de ${expected}`,
        healthyCollectionCount,
      );
      assert.equal(new URL(page.url()).searchParams.get("view"), "productos-saludables");
      assert.equal((await page.locator("#catalogTitleV69").textContent()).trim(), "Productos Saludables");
      const healthyIds = new Set(
        api.products
          .filter((product) =>
            (product.catalogViews || []).some(
              (view) => view.kind === "collection" && view.slug === "productos-saludables",
            ),
          )
          .map((product) => product.publicId),
      );
      assert.equal(
        await page.locator("#gridV69 .v65-hit").evaluateAll(
          (links, ids) => links.every((link) => ids.includes(new URL(link.href).pathname.split("/").filter(Boolean).at(-1))),
          [...healthyIds],
        ),
        true,
      );
    }
    await page.locator('[data-filter-menu-trigger="brand"]').click();
    await page.waitForFunction(() => window.__metaEvents.some(([command, event, parameters]) =>
      command === "trackCustom" && event === "CatalogFilterOpen" && parameters?.filter_type === "brand"));
    await page.locator('[data-brand="ISDIN"]').click();
    await page.waitForFunction(() => location.pathname.startsWith("/catalogo") && new URL(location.href).searchParams.get("marca") === "ISDIN");
    assert.ok(capiEvents.some((event) => event.event_name === "CatalogFilterSelect" && event.custom_data?.filter_type === "brand" && event.custom_data?.filter_value === "ISDIN"));

    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo&orden=precio-asc`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator("#gridV69 .v66-card").first().waitFor();
    assert.match(await page.locator('link[rel="stylesheet"]').getAttribute("href"), /styles-v6-9-6\.css$/);
    const localCssResponse = await page.request.get(`${runtime.origin}/styles-v6-9-6.css`);
    assert.equal(localCssResponse.status(), 200);
    if (!remoteOrigin) assert.equal(localCssResponse.headers()["cache-control"], "no-store");
    assert.equal(await firstRowColumns(page), 5);
    assert.equal(await hasHorizontalOverflow(page), false);
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 64);
    assert.equal(await page.locator("#gridV69 .v69-stock").count(), 64);
    assert.equal(await page.locator(".v69-footer").count(), 1);
    const instagram = page.locator(".v69-footer-instagram");
    assert.equal(await instagram.getAttribute("href"), "https://www.instagram.com/farmagreenrosario");
    assert.equal(await instagram.getAttribute("target"), "_blank");
    assert.match(await instagram.getAttribute("rel"), /noopener/);
    assert.equal(await instagram.locator("svg").count(), 1);
    assert.equal((await instagram.innerText()).trim(), "@farmagreenrosario");
    assert.equal(await instagram.evaluate((link) => link.parentElement?.classList.contains("v69-footer")), true);
    const desktopInstagramGeometry = await instagram.evaluate((link) => {
      const footer = link.parentElement;
      const svg = link.querySelector("svg");
      const footerRect = footer?.getBoundingClientRect();
      const linkRect = link.getBoundingClientRect();
      const svgRect = svg?.getBoundingClientRect();
      return {
        centerDelta: footerRect ? Math.abs(linkRect.left + linkRect.width / 2 - (footerRect.left + footerRect.width / 2)) : 99,
        svgWidth: Math.round(svgRect?.width || 0),
        svgHeight: Math.round(svgRect?.height || 0),
        hasBrandGradient: Boolean(svg?.querySelector("#v69-instagram-gradient")),
      };
    });
    assert.ok(desktopInstagramGeometry.centerDelta <= 1);
    assert.deepEqual(
      { width: desktopInstagramGeometry.svgWidth, height: desktopInstagramGeometry.svgHeight },
      { width: 34, height: 34 },
    );
    assert.equal(desktopInstagramGeometry.hasBrandGradient, true);
    const desktopCardWidth = await page.locator("#gridV69 .v66-card").first().evaluate((card) => card.getBoundingClientRect().width);
    assert.ok(desktopCardWidth >= 272, `La ficha desktop mide ${desktopCardWidth}px.`);
    const desktopCardSpacing = await page.locator("#gridV69 .v66-card").evaluateAll((cards) => {
      const first = cards[0].getBoundingClientRect();
      const second = cards[1].getBoundingClientRect();
      const fifth = cards[4].getBoundingClientRect();
      return { left: first.left, between: second.left - first.right, right: innerWidth - fifth.right };
    });
    assert.ok(desktopCardSpacing.left >= 7 && desktopCardSpacing.right >= 7);
    assert.ok(desktopCardSpacing.between >= 11);
    assert.ok(Math.abs(desktopCardSpacing.left - desktopCardSpacing.right) <= 1);
    const firstImage = page.locator("#gridV69 .v66-media img").first();
    const expectedImage = expectedFirst(api.products, "precio-asc").images?.responsive?.card;
    assert.equal(await firstImage.getAttribute("width"), String(expectedImage?.width || 1000));
    assert.equal(await firstImage.getAttribute("height"), String(expectedImage?.height || 1000));
    assert.equal(await firstImage.getAttribute("loading"), "eager");
    assert.equal(await firstImage.getAttribute("fetchpriority"), "high");
    assert.equal(await page.locator("#gridV69 .v66-media img").nth(1).getAttribute("loading"), "lazy");
    assert.equal(
      await page.locator("#gridV69 .v66-discount").first().evaluate((badge) => getComputedStyle(badge).backgroundColor),
      "rgb(255, 92, 45)",
    );
    assert.equal(
      await page.locator("#loadMoreV69").evaluate((button) => getComputedStyle(button).backgroundColor),
      "rgb(255, 92, 45)",
    );
    assert.deepEqual(await page.locator("#sortV69 option").evaluateAll((options) => options.map((option) => option.value)), [
      "relevancia",
      "marca",
      "disponibilidad",
      "sin-stock",
      "descuento",
      "precio-asc",
      "precio-desc",
      "nombre",
    ]);
    assert.equal(await page.locator("#sortV69").inputValue(), "precio-asc");
    await page.locator("#sortV69").dispatchEvent("pointerdown");
    await page.waitForFunction(() => window.__metaEvents.some(([command, event, parameters]) =>
      command === "trackCustom" && event === "CatalogFilterOpen" && parameters?.filter_type === "order"));
    assert.deepEqual(
      await page.locator(".v69-sort").evaluate((sort) => {
        const rect = sort.getBoundingClientRect();
        return [3, rect.height / 2, rect.height - 3].map((offset) =>
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + offset)?.id,
        );
      }),
      ["sortV69", "sortV69", "sortV69"],
    );
    assert.equal(await firstCardProductId(page), expectedFirst(api.products, "precio-asc").publicId);
    assert.equal(await page.locator("#contextV69").isVisible(), false);
    assert.equal(await page.locator("#availabilityV69").isVisible(), false);
    assert.equal(await page.locator("#availabilityNoteV69").isVisible(), false);
    assert.equal(await page.locator("#loadMoreV69").isVisible(), true);
    await page.locator("#loadMoreV69").click();
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 128);
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 128);
    assert.equal(await page.locator("#loadMoreV69").isVisible(), true);
    await page.evaluate(() => { window.__cardsBeforeMoreV69 = [...document.querySelectorAll("#gridV69 .v66-card")]; });
    await page.locator("#loadMoreV69").click();
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 192);
    assert.equal(await page.evaluate(() => window.__cardsBeforeMoreV69.every(
      (card, index) => card === document.querySelectorAll("#gridV69 .v66-card")[index],
    )), true, "Cargar más en PC debe conservar las tarjetas ya hidratadas.");
    const loadedProductIds = await page.locator("#gridV69 .v65-hit").evaluateAll((links) =>
      links.map((link) => new URL(link.href).pathname.split("/").filter(Boolean).at(-1)),
    );
    assert.equal(new Set(loadedProductIds).size, 192, "Los bloques agregados no deben duplicar fichas.");

    await selectSort(page, api.products, "precio-desc");
    await page.waitForFunction(() => window.__metaEvents.some(([command, event, parameters]) =>
      command === "trackCustom" && event === "CatalogFilterSelect" && parameters?.filter_type === "order" && parameters?.filter_value === "precio-desc"));
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "filter_select" && values[2]?.filter_type === "order" && values[2]?.filter_value === "precio-desc";
    })), true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#gridV69 .v66-card").first().waitFor();
    assert.equal(await page.locator("#sortV69").inputValue(), "precio-desc");
    assert.equal(await firstCardProductId(page), expectedFirst(api.products, "precio-desc").publicId);
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("orden") === "precio-asc" &&
        document.querySelector("#sortV69")?.value === "precio-asc",
    );
    assert.equal(await page.locator("#sortV69").inputValue(), "precio-asc");
    assert.equal(await firstCardProductId(page), expectedFirst(api.products, "precio-asc").publicId);

    await selectSort(page, api.products, "descuento");
    await selectSort(page, api.products, "disponibilidad");
    assert.equal(
      await page.locator("#gridV69 .v69-stock").first().innerText(),
      expectedFirst(api.products, "disponibilidad").availabilityLabel,
    );
    await selectSort(page, api.products, "sin-stock");
    assert.equal(await page.locator("#gridV69 .v66-card:not(.v69-card-unavailable)").count(), 0);
    await selectSort(page, api.products, "nombre");
    await selectSort(page, api.products, "marca");

    const allPages = Math.ceil(api.totalProducts / 64);
    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo&pagina=${allPages}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(
      (expected) => document.querySelectorAll("#gridV69 .v66-card").length === expected,
      api.totalProducts,
    );
    assert.equal(await page.locator("#loadMoreV69").isVisible(), false);
    const fullDesktopAudit = await page.locator("#gridV69").evaluate((grid, labels) => {
      const cards = [...grid.querySelectorAll(".v66-card")];
      const failures = [];
      const counts = { available: 0, unavailable: 0, unverified: 0, attention: 0 };
      for (const [index, card] of cards.entries()) {
        const stock = card.querySelector(".v69-stock");
        const action = card.querySelector(".v66-ask");
        const label = stock?.textContent?.trim();
        const unavailable = card.classList.contains("v69-card-unavailable");
        const unverified = card.classList.contains("v69-card-unverified");
        const needsAttention = unavailable || unverified;
        if (unavailable) counts.unavailable += 1;
        else if (unverified) counts.unverified += 1;
        else counts.available += 1;
        if (action?.classList.contains("v69-ask-unavailable")) counts.attention += 1;
        const publicId = card.querySelector(".v65-hit")?.getAttribute("href")?.match(/\/p\/([^/?#]+)/)?.[1];
        const expectedLabel = labels[publicId];
        const expectedColor = needsAttention ? "rgb(255, 209, 1)" : "rgb(37, 211, 102)";
        if (
          label !== expectedLabel ||
          action?.textContent?.trim() !== "Consultar" ||
          action?.classList.contains("v69-ask-unavailable") !== needsAttention ||
          (action && getComputedStyle(action).backgroundColor !== expectedColor) ||
          (stock && stock.scrollWidth > stock.clientWidth + 1)
        ) {
          failures.push({ index, label, expectedLabel });
        }
      }
      return { count: cards.length, counts, failures };
    }, availabilityLabels);
    assert.equal(fullDesktopAudit.count, api.totalProducts);
    assert.deepEqual(
      fullDesktopAudit.counts,
      {
        available: api.availabilitySummary.available,
        unavailable: api.availabilitySummary.unavailable,
        unverified: api.availabilitySummary.unverified,
        attention: api.availabilitySummary.unavailable + api.availabilitySummary.unverified,
      },
    );
    assert.deepEqual(fullDesktopAudit.failures, []);
    assert.equal(await firstRowColumns(page), 5);
    assert.equal(await hasHorizontalOverflow(page), false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      (expected) => document.querySelectorAll("#gridV69 .v66-card").length === expected,
      api.totalProducts,
    );

    const isdinCount = api.products.filter((product) => product.brand.name === "ISDIN").length;
    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo&marca=ISDIN&need=solares`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(
      (expected) => document.querySelector("#countV69")?.textContent === `64 de ${expected}`,
      isdinCount,
    );
    await page.waitForFunction(
      () =>
        document.body.dataset.v69CatalogState === "ready" &&
        !new URL(location.href).searchParams.has("need"),
    );
    assert.equal(await page.locator("#needSummaryV69").textContent(), "Todas");
    assert.equal(new URL(page.url()).searchParams.get("marca"), "ISDIN");
    assert.equal(new URL(page.url()).searchParams.has("need"), false);

    await page.locator('[data-filter-menu-trigger="need"]').click();
    await page.waitForFunction(() => window.__metaEvents.some(([command, event, parameters]) =>
      command === "trackCustom" && event === "CatalogFilterOpen" && parameters?.filter_type === "need"));
    await page.locator('[data-need="acne"]').click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("need") === "acne");
    await page.waitForFunction(() => window.__metaEvents.some(([command, event, parameters]) =>
      command === "trackCustom" && event === "CatalogFilterSelect" && parameters?.filter_type === "need" && parameters?.filter_value === "acne"));
    assert.equal(await page.evaluate(() => window.dataLayer.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "filter_select" && values[2]?.filter_type === "need" && values[2]?.filter_value === "acne";
    })), true);
    assert.equal(await page.locator("#brandSummaryV69").textContent(), "Todas");
    assert.equal(new URL(page.url()).searchParams.has("marca"), false);
    assert.equal(await hasHorizontalOverflow(page), false);

    const available = api.products.find((product) => product.availability === "available_reference");
    assert.ok(available);
    await page.goto(`${runtime.origin}/producto-v6-9/${available.slug}/`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator(".v69-stock.is-pdp").waitFor();
    assert.equal((await page.locator("[data-history-back]").innerText()).trim(), "Volver");
    assert.match(await page.locator(".v69-stock.is-pdp").innerText(), /Disponible para Entrega/i);
    assert.doesNotMatch(await page.locator(".cta").getAttribute("class"), /v69-ask-unavailable/);
    assert.match(await page.locator(".cta").innerText(), /Consultar este producto por WhatsApp/i);
    assert.match(await page.locator(".v65-service-list").innerText(), /Consulta Personalizada por WhatsApp/i);
    assert.match(await page.locator(".v65-service-list").innerText(), /Coordinamos Retiro o Envío, Consultar formas de Pago/i);
    const relatedStockGeometry = await page
      .locator(".v65-related .v66-card .v69-stock")
      .evaluateAll((stocks, labels) => stocks.map((stock) => {
        const card = stock.closest(".v66-card");
        const price = stock.nextElementSibling;
        const stockRect = stock.getBoundingClientRect();
        const priceRect = price?.getBoundingClientRect();
        const publicId = card?.querySelector(".v65-hit")?.getAttribute("href")?.match(/\/p\/([^/?#]+)/)?.[1];
        return {
          text: stock.textContent?.trim(),
          expectedText: labels[publicId],
          height: Math.round(stockRect.height),
          overflows: stock.scrollHeight > stock.clientHeight + 1 || stock.scrollWidth > stock.clientWidth + 1,
          overlapsPrice: Boolean(priceRect && stockRect.bottom > priceRect.top),
        };
      }), availabilityLabels);
    assert.ok(relatedStockGeometry.length >= 5);
    assert.equal(
      relatedStockGeometry.every(
        (stock) =>
          stock.text === stock.expectedText &&
          stock.height === 24 &&
          stock.overflows === false &&
          stock.overlapsPrice === false,
      ),
      true,
    );

    const unavailable = api.products.find((product) => product.availability === "unavailable_reference");
    assert.ok(unavailable);
    await page.goto(`${runtime.origin}/p/${unavailable.publicId}/`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator(".v69-stock.is-unavailable.is-pdp").waitFor();
    assert.match(await page.locator(".v69-stock.is-unavailable.is-pdp").innerText(), /Consultar Disponibilidad/i);
    assert.equal((await page.locator(".cta").innerText()).trim(), "Consultar");
    assert.match(await page.locator(".cta").getAttribute("class"), /v69-ask-unavailable/);
    assert.equal(await page.locator(".cta").evaluate((element) => getComputedStyle(element).color), "rgb(255, 255, 255)");
    assert.equal(await hasHorizontalOverflow(page), false);

    const cardStates = [];
    for (const product of [available, unavailable]) {
      cardStates.push(await cardVisualState(page, runtime.origin, product));
    }
    assert.deepEqual(cardStates.map((state) => state.actionText), ["Consultar", "Consultar"]);
    assert.equal(new Set(cardStates.map((state) => state.actionHeight)).size, 1);
    assert.equal(new Set(cardStates.map((state) => state.stockWidth)).size, 1);
    assert.equal(new Set(cardStates.map((state) => state.stockHeight)).size, 1);
    assert.ok(cardStates.every((state) => state.stockWeight <= 650));
    assert.ok(cardStates.every((state) => state.stockFontSize >= 10));
    assert.ok(cardStates.every((state) => !state.stockOverflows));
    assert.equal(cardStates[0].actionColor, "rgb(37, 211, 102)");
    assert.equal(cardStates[0].actionTextColor, "rgb(255, 255, 255)");
    assert.equal(cardStates[1].actionColor, "rgb(255, 209, 1)");
    assert.equal(cardStates[1].actionTextColor, "rgb(255, 255, 255)");

    await page.setViewportSize({ width: 981, height: 900 });
    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    await page.locator("#gridV69 .v66-card").first().waitFor();
    assert.equal(await firstRowColumns(page), 5);
    assert.equal(await hasHorizontalOverflow(page), false);
    const narrowDesktopStates = [];
    for (const product of [available, unavailable]) {
      narrowDesktopStates.push(await cardVisualState(page, runtime.origin, product));
    }
    assert.ok(narrowDesktopStates.every((state) => !state.stockOverflows));
    assert.equal(new Set(narrowDesktopStates.map((state) => state.stockHeight)).size, 1);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto(`${runtime.origin}/producto-v6-9/${unavailable.slug}/`, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(await page.locator(".cta").evaluate((element) => getComputedStyle(element).backgroundColor), "rgb(255, 209, 1)");
    assert.equal(await page.locator(".topwa").evaluate((element) => getComputedStyle(element).backgroundColor), "rgb(37, 211, 102)");
    assert.equal(await page.locator(".float").evaluate((element) => getComputedStyle(element).backgroundColor), "rgb(37, 211, 102)");

    const identified = api.products.find((product) => /^\d{8,14}$/.test(product.barcode));
    assert.ok(identified, "La prueba real necesita al menos una ficha con código de barras.");
    await page.goto(`${runtime.origin}/p/${identified.publicId}/`, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(await page.locator(".v69-barcode").isVisible(), true);
    assert.match(await page.locator(".v69-barcode").innerText(), new RegExp(identified.barcode));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${runtime.origin}/inicio-v6-9/`, { waitUntil: "domcontentloaded" });
    await page.locator(".v69-home-brand").first().waitFor();
    assert.equal(await page.locator("#buscar-v69").isVisible(), true);
    assert.equal(await page.locator(".v67-filter-grid").isVisible(), true);
    assert.equal(
      await page.locator(".v69-home-brand").first().locator(".v66-card").evaluateAll(
        (cards) => cards.filter((card) => getComputedStyle(card).display !== "none").length,
      ),
      4,
    );
    assert.equal(
      await page.locator(".v69-home-brand").first().locator(".v66-card").evaluateAll((cards) => {
        const visible = cards.filter((card) => getComputedStyle(card).display !== "none");
        const firstTop = visible[0]?.getBoundingClientRect().top;
        return visible.filter((card) => Math.abs(card.getBoundingClientRect().top - firstTop) < 2).length;
      }),
      2,
    );
    assert.equal(await hasHorizontalOverflow(page), false);

    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    await page.locator("#gridV69 .v66-card").first().waitFor();
    await page.waitForFunction(() => {
      const cards = [...document.querySelectorAll("#gridV69 .v66-card")].slice(0, 2);
      if (cards.length < 2) return false;
      const [first, second] = cards.map((card) => card.getBoundingClientRect());
      return Math.abs(first.top - second.top) < 2 && first.width >= 188 && second.width >= 188;
    });
    assert.equal(await firstRowColumns(page), 2);
    assert.equal(await hasHorizontalOverflow(page), false);
    const mobileCardWidth = await page.locator("#gridV69 .v66-card").first().evaluate((card) => card.getBoundingClientRect().width);
    assert.ok(mobileCardWidth >= 188, `La ficha móvil mide ${mobileCardWidth}px.`);
    const mobileCardSpacing = await page.locator("#gridV69 .v66-card").evaluateAll((cards) => {
      const first = cards[0].getBoundingClientRect();
      const second = cards[1].getBoundingClientRect();
      return { left: first.left, between: second.left - first.right, right: innerWidth - second.right };
    });
    assert.ok(mobileCardSpacing.left >= 2.5 && mobileCardSpacing.right >= 2.5);
    assert.ok(mobileCardSpacing.between >= 5.5);
    assert.ok(Math.abs(mobileCardSpacing.left - mobileCardSpacing.right) <= 1);
    const mobileInstagramGeometry = await page.locator(".v69-footer-instagram").evaluate((link) => {
      const footer = link.parentElement;
      const footerRect = footer?.getBoundingClientRect();
      const linkRect = link.getBoundingClientRect();
      const svgRect = link.querySelector("svg")?.getBoundingClientRect();
      return {
        centerDelta: footerRect ? Math.abs(linkRect.left + linkRect.width / 2 - (footerRect.left + footerRect.width / 2)) : 99,
        svgWidth: Math.round(svgRect?.width || 0),
        svgHeight: Math.round(svgRect?.height || 0),
      };
    });
    assert.ok(mobileInstagramGeometry.centerDelta <= 1);
    assert.deepEqual(
      { width: mobileInstagramGeometry.svgWidth, height: mobileInstagramGeometry.svgHeight },
      { width: 34, height: 34 },
    );
    assert.equal(await page.locator("#gridV69 .v69-stock").count(), 64);
    assert.equal(await page.locator("#sortV69").inputValue(), "relevancia");
    assert.deepEqual(
      await page.locator(".v69-sort").evaluate((sort) => {
        const rect = sort.getBoundingClientRect();
        return [3, rect.height / 2, rect.height - 3].map((offset) =>
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + offset)?.id,
        );
      }),
      ["sortV69", "sortV69", "sortV69"],
    );
    assert.equal(new URL(page.url()).searchParams.has("orden"), false);
    assert.equal(await page.locator("#clearFiltersV69").isVisible(), false);
    assert.equal(await page.locator(".toplinks").isVisible(), false);
    const compactMobile = await page.evaluate(() => {
      const header = document.querySelector(".top");
      const logo = document.querySelector(".brandmark img");
      const searchTitle = document.querySelector(".v67-title h2");
      const search = document.querySelector("#searchV69");
      const sort = document.querySelector(".v69-sort");
      const catalogTitle = document.querySelector("#catalogTitleV69");
      const price = document.querySelector("#gridV69 .v66-price strong");
      const oldPrice = document.querySelector("#gridV69 .v66-price s");
      const titleLines = new Set(
        [...(searchTitle?.querySelectorAll("span") || [])].map((span) => Math.round(span.getBoundingClientRect().top)),
      );
      const catalogStyle = catalogTitle ? getComputedStyle(catalogTitle) : null;
      return {
        headerHeight: Math.round(header?.getBoundingClientRect().height || 0),
        logoWidth: Math.round(logo?.getBoundingClientRect().width || 0),
        logoHref: document.querySelector(".brandmark")?.getAttribute("href"),
        priceSize: price ? Number.parseFloat(getComputedStyle(price).fontSize) : 0,
        oldPriceSize: oldPrice ? Number.parseFloat(getComputedStyle(oldPrice).fontSize) : 0,
        searchWidth: Math.round(search?.getBoundingClientRect().width || 0),
        searchTitleWidth: Math.round(searchTitle?.getBoundingClientRect().width || 0),
        sortHeight: Math.round(sort?.getBoundingClientRect().height || 0),
        searchTitleLines: titleLines.size,
        catalogTitleHeight: Math.round(catalogTitle?.getBoundingClientRect().height || 0),
        catalogTitleLineHeight: catalogStyle ? Number.parseFloat(catalogStyle.lineHeight) : 0,
        catalogTitleFits: Boolean(catalogTitle && catalogTitle.scrollWidth <= catalogTitle.clientWidth + 1),
        catalogTitleScrollWidth: catalogTitle?.scrollWidth || 0,
        catalogTitleClientWidth: catalogTitle?.clientWidth || 0,
      };
    });
    assert.ok(compactMobile.headerHeight <= 64, `El header móvil mide ${compactMobile.headerHeight}px.`);
    assert.ok(compactMobile.logoWidth >= 338, `El logo móvil mide ${compactMobile.logoWidth}px.`);
    assert.equal(compactMobile.logoHref, "/");
    assert.ok(compactMobile.priceSize >= 20.3, `El precio móvil mide ${compactMobile.priceSize}px.`);
    assert.ok(compactMobile.oldPriceSize >= 12.5, `El precio anterior móvil mide ${compactMobile.oldPriceSize}px.`);
    assert.ok(compactMobile.searchWidth >= compactMobile.searchTitleWidth * 4);
    assert.ok(compactMobile.sortHeight <= 32, `El selector de orden mide ${compactMobile.sortHeight}px.`);
    assert.equal(compactMobile.searchTitleLines, 3);
    assert.ok(compactMobile.catalogTitleHeight <= compactMobile.catalogTitleLineHeight + 2);
    assert.equal(
      compactMobile.catalogTitleFits,
      true,
      `Título móvil: scroll ${compactMobile.catalogTitleScrollWidth}px, client ${compactMobile.catalogTitleClientWidth}px.`,
    );
    const mobileType = await page.evaluate(() => {
      const size = (selector) => Number.parseFloat(getComputedStyle(document.querySelector(selector)).fontSize);
      return {
        nav: size(".toplinks a"),
        sort: size("#sortV69"),
        menu: size('[data-filter-menu-trigger="need"] strong'),
        brand: size("#gridV69 .v66-brand"),
        title: size("#gridV69 .v66-card h3"),
        fact: size("#gridV69 .v66-facts dt"),
      };
    });
    assert.ok(mobileType.nav >= 12);
    assert.ok(mobileType.sort >= 15);
    assert.ok(mobileType.menu >= 15);
    assert.ok(mobileType.brand >= 17);
    assert.ok(mobileType.title >= 15.5);
    assert.ok(mobileType.fact < mobileType.title, "La información secundaria no debe competir con el título.");

    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`${runtime.origin}/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    await page.locator("#gridV69 .v66-card").first().waitFor();
    assert.equal(await hasHorizontalOverflow(page), false);
    assert.equal(await firstRowColumns(page), 2);
    assert.ok(await page.locator(".brandmark img").evaluate((logo) => logo.getBoundingClientRect().width >= 270));
    assert.equal(await page.locator(".brandmark").getAttribute("href"), "/");
    assert.ok(await page.locator(".v66-price strong").first().evaluate((price) => Number.parseFloat(getComputedStyle(price).fontSize) >= 19.1));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${runtime.origin}/catalogo/?scope=todo`, { waitUntil: "domcontentloaded" });
    await page.locator("#gridV69 .v66-card").first().waitFor();
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");

    await page.locator("#searchV69").fill("eucerin");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "eucerin");
    await page.locator("#searchV69").fill("");
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("scope"));
    assert.equal(await page.locator("#sortV69").inputValue(), "relevancia");
    assert.equal(await page.locator("#showAllV69").count(), 1);
    assert.equal(await page.locator("#showAllV69").isHidden(), false);
    assert.equal(await page.locator("#countV69").isHidden(), true);

    const mobileReturnUrl = page.url();
    await page.goto(`${runtime.origin}/p/${available.publicId}/`, {
      waitUntil: "domcontentloaded",
    });
    const mobileBrandLink = page.locator(".v69-crumb-context");
    assert.equal(await page.locator(".v69-pdp-crumb a").count(), 2);
    assert.deepEqual(await mobileBrandLink.evaluate((link) => ({
      color: getComputedStyle(link).color,
      decoration: getComputedStyle(link).textDecorationLine,
      fits: link.scrollWidth <= link.clientWidth + 1,
    })), { color: "rgb(21, 87, 255)", decoration: "underline", fits: true });
    assert.equal(await hasHorizontalOverflow(page), false);
    await mobileBrandLink.click();
    await page.waitForFunction(
      (brand) => location.pathname === "/" && new URL(location.href).searchParams.get("marca") === brand,
      available.brand.name,
    );
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/p\/[a-f0-9]+\/?$/);
    assert.equal(await page.locator(".toplinks").isVisible(), true);
    assert.equal((await page.locator(".toplinks").innerText()).trim(), "Volver");
    assert.equal(await page.locator(".float").isVisible(), false);
    assert.deepEqual(
      await page.locator(".cta").evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          alignItems: style.alignItems,
          justifyContent: style.justifyContent,
          textAlign: style.textAlign,
        };
      }),
      { alignItems: "center", justifyContent: "center", textAlign: "center" },
    );

    await page.locator("[data-history-back]").click();
    await page.waitForURL(mobileReturnUrl);

    await page.setViewportSize({ width: 360, height: 800 });
    assert.equal(await firstRowColumns(page), 2);
    assert.equal(await hasHorizontalOverflow(page), false);
    assert.ok(await page.locator(".top").evaluate((element) => element.getBoundingClientRect().height <= 64));
    assert.equal(await page.locator(".v69-footer-whatsapp svg").isVisible(), true);
    await page.locator(".v69-footer .footlink").click();
    await page.waitForURL(runtime.origin + "/beneficios");
    assert.equal(await page.locator(".guide li").count(), 4);
    assert.equal(await hasHorizontalOverflow(page), false);
    assert.deepEqual(await page.locator(".phones a").evaluateAll(links => links.map(link => link.href)),
      ["https://wa.me/5493417234000", "https://wa.me/5493417234001"]);
    await page.goBack();
    await page.waitForURL(mobileReturnUrl);
    assert.ok(
      await page.locator("#catalogTitleV69").evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo&pagina=${allPages}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(
      (expected) => document.querySelectorAll("#gridV69 .v66-card").length === expected,
      api.totalProducts,
    );
    assert.equal(await firstRowColumns(page), 2);
    assert.equal(await hasHorizontalOverflow(page), false);
    assert.equal(
      await page.locator("#gridV69 .v69-stock").evaluateAll((stocks) =>
        stocks.every((stock) => stock.scrollWidth <= stock.clientWidth + 1),
      ),
      true,
    );
    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    await page.locator("#gridV69 .v66-ask").first().waitFor();
    await page.evaluate(() => document.querySelector("#gridV69 .v66-ask")?.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(250);
    const floatingInterception = await page.evaluate(() => {
      const floating = document.querySelector(".float");
      if (!floating) return false;
      const floatRect = floating.getBoundingClientRect();
      const style = getComputedStyle(floating);
      const interactive = style.pointerEvents !== "none" && Number.parseFloat(style.opacity) > 0.1;
      return (
        interactive &&
        [...document.querySelectorAll("#gridV69 .v66-ask")]
          .map((action) => action.getBoundingClientRect())
          .filter((rect) => rect.bottom > 0 && rect.top < innerHeight)
          .some(
            (rect) =>
              Math.max(0, Math.min(floatRect.right, rect.right) - Math.max(floatRect.left, rect.left)) *
                Math.max(0, Math.min(floatRect.bottom, rect.bottom) - Math.max(floatRect.top, rect.top)) >
              1,
          )
      );
    });
    assert.equal(floatingInterception, false);

    await page.locator("#searchV69").fill(identified.barcode);
    const barcodeMatches = api.products.filter((product) => product.barcode === identified.barcode);
    await page.waitForFunction(
      (expected) => document.querySelector("#countV69")?.textContent === `${expected} de ${expected}`,
      barcodeMatches.length,
    );
    assert.equal(await page.locator("#gridV69 .v66-card").count(), barcodeMatches.length);
    await page.locator("#gridV69 .v65-hit").first().click();
    await page.waitForURL(/\/p\/[a-f0-9]+\/?$/);
    assert.equal(await page.locator(".v69-barcode").isVisible(), false);

    await page.goto(`${runtime.origin}/catalogo-v6-9/?scope=todo`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");

    const brandQuery = "protector solar";
    const brandMatches = filterProductsBySearchV69(api.products, brandQuery);
    const expectedBrandIds = sortProductsV69(brandMatches, "marca", brandQuery)
      .slice(0, 64)
      .map((product) => product.publicId);
    await page.locator("#searchV69").fill(brandQuery);
    // Wait for the debounced search to settle before exercising a separate sort action.
    await page.waitForFunction(query => new URL(location.href).searchParams.get("q") === query, brandQuery);
    const relevanceIds = await page.locator("#gridV69 .v65-hit").evaluateAll(links =>
      links.slice(0, 10).map(link => new URL(link.href).pathname.split("/").filter(Boolean).pop()),
    );
    assert.equal(relevanceIds.length, 10);
    assert.ok(relevanceIds.every(publicId => api.products.find(product => product.publicId === publicId)?.needs.includes("solares")));
    await page.locator("#sortV69").selectOption("marca");
    await page.waitForFunction(
      ({ query, firstId }) =>
        new URL(location.href).searchParams.get("q") === query &&
        new URL(location.href).searchParams.get("orden") === "marca" &&
        document.querySelector("#gridV69 .v65-hit")?.getAttribute("href")?.includes(`/p/${firstId}`),
      { query: brandQuery, firstId: expectedBrandIds[0] },
    );
    const browserBrandIds = await page.locator("#gridV69 .v65-hit").evaluateAll((links) =>
      links.map((link) => link.getAttribute("href")?.match(/\/p\/([^/?#]+)/)?.[1]).filter(Boolean),
    );
    assert.deepEqual(browserBrandIds, expectedBrandIds);
    const brandResults = browserBrandIds.map(publicId => api.products.find(product => product.publicId === publicId));
    const hasOffer = product => product.discountPercent > 0 || Boolean(product.promotion);
    assert.ok(brandResults[0] && hasOffer(brandResults[0]));
    const firstRegular = brandResults.findIndex(product => !hasOffer(product));
    if (firstRegular >= 0) assert.ok(brandResults.slice(firstRegular).every(product => !hasOffer(product)));
    await page.locator("#sortV69").selectOption("descuento");

    const typoQuery = "protetor solar bebe";
    const typoExpected = filterProductsBySearchV69(api.products, typoQuery).length;
    await page.locator("#searchV69").fill(typoQuery);
    await page.waitForFunction(
      ({ query, expected }) =>
        new URL(location.href).searchParams.get("q") === query &&
        document.querySelector("#countV69")?.textContent === `${Math.min(64, expected)} de ${expected}`,
      { query: typoQuery, expected: typoExpected },
    );
    assert.equal(await page.locator("#gridV69 .v66-card").count(), Math.min(64, typoExpected));
    assert.ok(typoExpected >= 2);
    assert.match(await page.locator("#catalogTitleV69").textContent(), /protetor solar bebe/i);

    const browserSearchIds = async (query) => {
      const expected = filterProductsBySearchV69(api.products, query).length;
      await page.locator("#searchV69").fill(query);
      await page.waitForFunction(
        ({ query, expected }) =>
          new URL(location.href).searchParams.get("q") === query &&
          document.querySelector("#countV69")?.textContent === `${Math.min(64, expected)} de ${expected}`,
        { query, expected },
      );
      return page.locator("#gridV69 .v65-hit").evaluateAll((links) =>
        links.map((link) => link.getAttribute("href")?.match(/\/p\/([^/?#]+)/)?.[1]).filter(Boolean),
      );
    };

    const canonicalAntiAgeIds = await browserSearchIds("crema arruga");
    assert.ok(canonicalAntiAgeIds.length > 0);
    for (const variant of ["crem pa arru", "crma pra arru", "crema pra arru", "crma pr arru", "crem pra arru"]) {
      assert.deepEqual(await browserSearchIds(variant), canonicalAntiAgeIds, variant);
    }

    for (const query of [
      "7160",
      "Contorno de Ojos",
      "crema para el cuer",
      "crema hidratante para el cuerpo",
      "crema par arruga",
      "crem pra arruga",
      "colageno polvo",
      "arrug",
      "cicatrices",
      "agriatado",
      "flex",
      "hidra",
    ]) {
      const expected = filterProductsBySearchV69(api.products, query).length;
      assert.ok(expected > 0, query);
      await page.locator("#searchV69").fill(query);
      await page.waitForFunction(
        ({ query, expected }) =>
          new URL(location.href).searchParams.get("q") === query &&
          document.querySelector("#countV69")?.textContent === `${Math.min(64, expected)} de ${expected}`,
        { query, expected },
      );
      assert.equal(await page.locator("#gridV69 .v66-card").count(), Math.min(64, expected), query);
    }

    await page.locator("#searchV69").fill("cr");
    await page.waitForFunction(
      (expected) =>
        !new URL(location.href).searchParams.has("q") &&
        document.querySelector("#countV69")?.textContent === `64 de ${expected}`,
      api.totalProducts,
    );
    await page.locator("#searchV69").fill("cre");
    const creamCount = filterProductsBySearchV69(api.products, "cre").length;
    await page.waitForFunction(
      (expected) =>
        new URL(location.href).searchParams.get("q") === "cre" &&
        document.querySelector("#countV69")?.textContent === `${Math.min(64, expected)} de ${expected}`,
      creamCount,
    );
    assert.deepEqual(providerRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(failedResponses, []);
    assert.deepEqual(failedRequests, []);
  } finally {
    if (browser) await browser.close();
    await runtime.cleanup();
  }
});

test("V6.9 deja SSR intacto y anticipa catálogo por intención sin adelantar medición", { timeout: 60_000 }, async () => {
  assert.ok(executablePath, "No se encontró Chrome/Chromium para la prueba de red diferida.");
  const runtime = await runtimeTarget();
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
    await page.addInitScript(() => {
      window.requestIdleCallback = (callback) => {
        window.__heldIdleCallbackV69 = callback;
        return 1;
      };
    });
    const requests = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.route("https://storage.googleapis.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>' }),
    );
    await page.route("https://www.googletagmanager.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/javascript", body: "" }),
    );
    await page.route("https://connect.facebook.net/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/javascript", body: "" }),
    );
    await page.route("**/api/meta-events-v6-9", (route) =>
      route.fulfill({ status: 202, contentType: "application/json", body: '{"accepted":true}' }),
    );

    await page.goto(`${runtime.origin}/?scope=todo`, { waitUntil: "load" });
    await page.waitForFunction(() => document.body.dataset.v69CatalogState === "ready");
    assert.equal(await page.evaluate(() => document.body.dataset.v69CatalogLoaded), "false");
    assert.equal(requests.filter((value) => new URL(value).pathname === "/api/catalog-v6-9").length, 0);
    assert.equal(requests.some((value) => value.includes("/analytics-v69-5.js")), false);
    assert.equal(requests.some((value) => value.includes("/meta-pixel-v69-4.js")), false);
    assert.equal(requests.some((value) => /googletagmanager\.com|connect\.facebook\.net/.test(value)), false);
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 64, "Móvil debe conservar las mismas 64 fichas iniciales que PC.");
    assert.equal(await page.locator("#fg69-data").evaluate((data) => JSON.parse(data.textContent).pageSize), 64);

    await page.locator('[data-filter-menu-trigger="brand"]').click();
    await page.waitForFunction(() => window.__fgMeasurementStartedV69 === true);
    await page.waitForFunction(() => typeof window.fgTrackGaV69 === "function" && typeof window.fgTrackMetaV69 === "function");
    await page.waitForFunction(() => window.fbq?.queue?.some((entry) =>
      entry[0] === "trackCustom" && entry[1] === "CatalogFilterOpen" && entry[2]?.filter_type === "brand"));
    await page.waitForFunction(() => window.dataLayer?.some((entry) => {
      const values = Array.from(entry);
      return values[0] === "event" && values[1] === "filter_open" && values[2]?.filter_type === "brand";
    }));
    assert.equal(requests.some((value) => value.includes("/analytics-v69-5.js")), true);
    assert.equal(requests.some((value) => value.includes("/meta-pixel-v69-4.js")), true);
    await page.waitForFunction(() => document.body.dataset.v69CatalogLoaded === "true");
    assert.equal(requests.filter((value) => new URL(value).pathname === "/api/catalog-v6-9").length, 1,
      "Tocar el filtro anticipa el catálogo incluso con idle retenido.");

    await page.locator("#searchV69").fill("eucerin");
    await page.waitForFunction(() => document.body.dataset.v69CatalogLoaded === "true");
    assert.equal(requests.filter((value) => new URL(value).pathname === "/api/catalog-v6-9").length, 1);
    await page.locator("#searchV69").fill("");
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 64);
    await page.evaluate(() => { window.__cardsBeforeMoreV69 = [...document.querySelectorAll("#gridV69 .v66-card")]; });
    await page.locator("#loadMoreV69").click();
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 128);
    assert.equal(await page.locator("#gridV69 .v66-card").count(), 128, "Móvil carga el siguiente bloque de 64 sin volver a descargar el DTO.");
    assert.equal(requests.filter((value) => new URL(value).pathname === "/api/catalog-v6-9").length, 1);
    assert.equal(await page.evaluate(() => window.__cardsBeforeMoreV69.every(
      (card, index) => card === document.querySelectorAll("#gridV69 .v66-card")[index],
    )), true, "Cargar más en móvil debe conservar las tarjetas y sus imágenes.");
    await page.goBack();
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 64);
    await page.goForward();
    await page.waitForFunction(() => document.querySelectorAll("#gridV69 .v66-card").length === 128);
    assert.equal(new Set(await page.locator("#gridV69 .v65-hit").evaluateAll((links) =>
      links.map((link) => link.getAttribute("href")),
    )).size, 128);
    assert.equal(requests.filter((value) => new URL(value).pathname === "/api/catalog-v6-9").length, 1);
  } finally {
    await browser?.close();
    await runtime.cleanup();
  }
});
