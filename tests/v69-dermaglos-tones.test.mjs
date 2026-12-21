import assert from "node:assert/strict";
import { test } from "node:test";
import { applyVerifiedDermaglosTonesV69, verifiedDermaglosTaxonomyBarcodeV69 } from "../scripts/dermaglos-tones-v69.mjs";

const origin = "https://storage.googleapis.com/farmagreen-catalog-images-491207988983/";
function product(tone, publicId, sku, primary, variants) {
  const main = origin + "lab-publisher-hd/" + primary + ".jpg";
  const responsive = Object.fromEntries(["jpeg", "webp", "avif"].map((format) => {
    const ext = format === "jpeg" ? "jpg" : format;
    const base = origin + "v69/catalog-images/" + variants;
    return [format, { "320": base + "-320." + ext, "619": base + "-640." + ext }];
  }));
  return {
    publicId, sku, name: "Protector Solar Dermaglós FPS 50 Tono " + tone + " x 10 gr",
    barcode: "7793742004858",
    source: { url: "https://gpsfarma.com/categorias/protector-solar-facial-crema-compacta-fps-50-con-color-tono-" + tone + "-x-10-gr.html" },
    images: { card: main, detail: main, original: main, responsive: { card: { width: 619, height: tone === 1 ? 599 : 567, ...responsive }, detail: { width: 619, height: tone === 1 ? 599 : 567, ...responsive } } },
  };
}
const light = product(1, "1b5a9b0e4109", "283679", "44686543a9e9b9cc072bfdc565859de2", "5bede45518ba8521225a1402576dd163");
const dark = product(2, "bf0f19e444c6", "283680", "77dcc8bc13e4d203db5ce738abd7e6b5", "740f8519652b2be638e138109d3497de");

test("repairs the duplicate EAN before sync and registers separate verified photos", () => {
  const unrelated = { publicId: "other", barcode: "7793742005152" };
  const current = { products: [light, dark, unrelated], verifiedProductImagesV69: { other: { sku: "other" } } };
  const next = applyVerifiedDermaglosTonesV69(current);
  assert.deepEqual(next.products.map((p) => p.barcode), ["7793742004858", "7793742004841", unrelated.barcode]);
  assert.equal(next.products[2], unrelated);
  assert.equal(current.products[1].barcode, "7793742004858");
  assert.deepEqual(next.verifiedProductImagesV69["7793742004858"].images, light.images);
  assert.deepEqual(next.verifiedProductImagesV69["7793742004841"].images, dark.images);
  assert.equal(next.verifiedProductImagesV69.other, current.verifiedProductImagesV69.other);
  assert.deepEqual(applyVerifiedDermaglosTonesV69(next), next);
});

test("restores the verified photos from missing or crossed source images", () => {
  for (const change of [
    { images: light.images },
    { images: { ...dark.images, responsive: { ...dark.images.responsive, card: light.images.responsive.card } } },
    { images: undefined },
  ]) {
    const result = applyVerifiedDermaglosTonesV69({ products: [light, { ...dark, ...change }] });
    assert.deepEqual(result.products[1].images, dark.images);
  }
});

test("blocks an inconsistent SKU, title or GPS page", () => {
  for (const change of [
    { name: light.name },
    { sku: light.sku },
    { source: light.source },
  ]) {
    assert.throws(() => applyVerifiedDermaglosTonesV69({ products: [light, { ...dark, ...change }] }), /283680/);
  }
});

test("repairs only the known Tono 2 entry from the legacy taxonomy", () => {
  const entry = { publicId: dark.publicId, sku: dark.sku, barcode: light.barcode, productUrl: dark.source.url };
  assert.equal(verifiedDermaglosTaxonomyBarcodeV69(entry), "7793742004841");
  assert.equal(verifiedDermaglosTaxonomyBarcodeV69({ ...entry, productUrl: light.source.url }), light.barcode);
  assert.equal(verifiedDermaglosTaxonomyBarcodeV69({ ...entry, barcode: "unrelated" }), "unrelated");
});
