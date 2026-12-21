const imageOrigin = "https://storage.googleapis.com/farmagreen-catalog-images-491207988983/";
const tones = new Map([
  ["1b5a9b0e4109", { tone: 1, sku: "283679", barcode: "7793742004858", main: "44686543a9e9b9cc072bfdc565859de2", responsive: "5bede45518ba8521225a1402576dd163" }],
  ["bf0f19e444c6", { tone: 2, sku: "283680", barcode: "7793742004841", main: "77dcc8bc13e4d203db5ce738abd7e6b5", responsive: "740f8519652b2be638e138109d3497de" }],
]);

function assertToneV69(product, reference) {
  const { tone, sku, main, responsive } = reference;
  const page = "/categorias/protector-solar-facial-crema-compacta-fps-50-con-color-tono-" + tone + "-x-10-gr.html";
  const mainUrl = imageOrigin + "lab-publisher-hd/" + main + ".jpg";
  const variantBase = imageOrigin + "v69/catalog-images/" + responsive;
  const matchesSize = new RegExp("\\bTono\\s+" + tone + "\\s+x\\s+10\\s*g", "i");
  const images = product.images;
  const validVariants = ["card", "detail"].every((kind) =>
    ["jpeg", "webp", "avif"].every((format) => {
      const extension = format === "jpeg" ? "jpg" : format;
      const widths = images?.responsive?.[kind]?.[format];
      return widths &&
        widths["320"] === variantBase + "-320." + extension &&
        widths["619"] === variantBase + "-640." + extension &&
        Object.keys(widths).length === 2;
    }),
  );
  if (String(product.sku) !== sku || !matchesSize.test(product.name) ||
      product.source?.url !== "https://gpsfarma.com" + page ||
      images?.card !== mainUrl || images?.detail !== mainUrl || images?.original !== mainUrl || !validVariants) {
    throw new Error("V6.9: identidad o foto no confirmada para Dermaglós SKU " + sku + ".");
  }
}

export function applyVerifiedDermaglosTonesV69(catalog) {
  let verifiedProductImagesV69 = catalog.verifiedProductImagesV69;
  const products = catalog.products.map((product) => {
    const reference = tones.get(product.publicId);
    if (!reference) return product;
    assertToneV69(product, reference);
    verifiedProductImagesV69 = {
      ...verifiedProductImagesV69,
      [reference.barcode]: { sku: reference.sku, images: product.images },
    };
    // Older snapshots stored the Tono 1 barcode on both shades.
    return product.barcode === reference.barcode ? product : { ...product, barcode: reference.barcode };
  });
  return verifiedProductImagesV69 === catalog.verifiedProductImagesV69
    ? catalog
    : { ...catalog, products, verifiedProductImagesV69 };
}
