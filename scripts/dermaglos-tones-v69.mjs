const imageOrigin = "https://storage.googleapis.com/farmagreen-catalog-images-491207988983/";
const tones = new Map([
  ["1b5a9b0e4109", { tone: 1, height: 599, sku: "283679", barcode: "7793742004858", main: "44686543a9e9b9cc072bfdc565859de2", responsive: "5bede45518ba8521225a1402576dd163" }],
  ["bf0f19e444c6", { tone: 2, height: 567, sku: "283680", barcode: "7793742004841", main: "77dcc8bc13e4d203db5ce738abd7e6b5", responsive: "740f8519652b2be638e138109d3497de" }],
]);

function assertToneV69(product, reference) {
  const { tone, sku } = reference;
  const page = "/categorias/protector-solar-facial-crema-compacta-fps-50-con-color-tono-" + tone + "-x-10-gr.html";
  const matchesSize = new RegExp("\\bTono\\s+" + tone + "\\s+x\\s+10\\s*g", "i");
  if (String(product.sku) !== sku || !matchesSize.test(product.name) ||
      product.source?.url !== "https://gpsfarma.com" + page) {
    throw new Error("V6.9: identidad no confirmada para Dermaglós SKU " + sku + ".");
  }
}

function verifiedImagesForToneV69({ main, responsive, height }) {
  const primary = imageOrigin + "lab-publisher-hd/" + main + ".jpg";
  const base = imageOrigin + "v69/catalog-images/" + responsive;
  const versions = (extension) => ({ "320": base + "-320." + extension, "619": base + "-640." + extension });
  const set = () => ({ width: 619, height, avif: versions("avif"), webp: versions("webp"), jpeg: versions("jpg") });
  return { card: primary, detail: primary, original: primary, responsive: { card: set(), detail: set() } };
}

export function applyVerifiedDermaglosTonesV69(catalog) {
  let verifiedProductImagesV69 = catalog.verifiedProductImagesV69;
  const products = catalog.products.map((product) => {
    const reference = tones.get(product.publicId);
    if (!reference) return product;
    assertToneV69(product, reference);
    const images = verifiedImagesForToneV69(reference);
    verifiedProductImagesV69 = {
      ...verifiedProductImagesV69,
      [reference.barcode]: { sku: reference.sku, images },
    };
    // Older snapshots stored the Tono 1 barcode on both shades.
    return { ...product, barcode: reference.barcode, images };
  });
  return verifiedProductImagesV69 === catalog.verifiedProductImagesV69
    ? catalog
    : { ...catalog, products, verifiedProductImagesV69 };
}

// Packaged taxonomy from before the repair carries the same duplicated EAN.
export function verifiedDermaglosTaxonomyBarcodeV69(membership) {
  const tone = tones.get(membership.publicId);
  if (tone?.tone === 2 && membership.sku === tone.sku &&
      membership.barcode === tones.get("1b5a9b0e4109").barcode &&
      membership.productUrl === "https://gpsfarma.com/categorias/protector-solar-facial-crema-compacta-fps-50-con-color-tono-2-x-10-gr.html") {
    return tone.barcode;
  }
  return membership.barcode;
}
