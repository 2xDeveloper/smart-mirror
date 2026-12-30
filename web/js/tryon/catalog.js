// Clothing catalog. The designs are painted in garments/designs.js. No brands, no logos.
// Optional picture fields, all files under web/assets/real (sources and licences in CREDITS.md):
//   photo      a garment photographed flat and warped into the atlas (tools/garment_capture)
//   albedo     a scanned fabric colour, tiled at its real size under the painted details (+ albedoAvg, albedoTileMm, albedoTint)
//   fabric     the scan the renderer uses for knit and weave detail (default: the one named by the material)
//   mottleMul  scales that scan's unevenness (lower when albedo already carries it)
export const catalog = [
  { id: 'white_tee', name: 'White tee', category: 'top', swatch: '#f1f1ee', pattern: 'solid', material: 'cotton', garment: 'tee', available: true,
    photo: 'garments/white_tee_photo/atlas.jpg', photoMix: 0.4, fabric: 'jersey', mottleMul: 0.8 },
  { id: 'black_tee', name: 'Black tee', category: 'top', swatch: '#1d1d20', pattern: 'solid', material: 'cotton', garment: 'tee', available: true, fabric: 'jersey' },
  { id: 'grey_tee', name: 'Heather grey tee', category: 'top', swatch: '#8d8f93', pattern: 'solid', material: 'cotton', garment: 'tee', available: true,
    albedo: 'fabrics/heather/albedo.jpg', albedoAvg: '#b4b0aa', albedoTileMm: 273, fabric: 'heather', mottleMul: 0.4 },
  { id: 'breton_tee', name: 'Navy Breton tee', category: 'top', swatch: '#efe9dc', swatch2: '#1e2c52', pattern: 'stripe', material: 'cotton', garment: 'tee', available: true, fabric: 'jersey' },
  { id: 'graphic_tee', name: 'Sunset graphic tee', category: 'top', swatch: '#26282e', swatch2: '#f08a3c', pattern: 'print', material: 'cotton', garment: 'tee', available: true, fabric: 'jersey' },
  { id: 'green_longsleeve', name: 'Forest green long sleeve', category: 'top', swatch: '#2e4636', pattern: 'solid', material: 'cotton', garment: 'longsleeve', available: true, fabric: 'jersey' },
  { id: 'charcoal_hoodie', name: 'Charcoal hoodie', category: 'top', swatch: '#4a4b50', pattern: 'heather', material: 'fleece', garment: 'hoodie', available: true,
    albedo: 'fabrics/heather/albedo.jpg', albedoAvg: '#b4b0aa', albedoTileMm: 273, fabric: 'heather', mottleMul: 0.4 },
  { id: 'cream_hoodie', name: 'Cream hoodie', category: 'top', swatch: '#e6dfcf', pattern: 'solid', material: 'fleece', garment: 'hoodie', available: true, fabric: 'jersey', mottleMul: 0.8 },
  { id: 'blue_oxford', name: 'Blue oxford shirt', category: 'top', swatch: '#a8bedb', pattern: 'oxford', material: 'oxford', garment: 'oxford', available: true, fabric: 'poplin' },
  { id: 'indigo_jeans', name: 'Indigo jeans', category: 'bottom', swatch: '#2b3d5e', swatch2: '#4b6388', pattern: 'denim', material: 'denim', garment: 'pants', available: true,
    albedo: 'fabrics/denim_indigo/albedo.jpg', albedoAvg: '#3c5978', albedoTint: '#2b3d5e', albedoTileMm: 271, fabric: 'denim_indigo', mottleMul: 0.3 },
  { id: 'black_jeans', name: 'Black jeans', category: 'bottom', swatch: '#212227', swatch2: '#35363d', pattern: 'denim', material: 'denim', garment: 'pants', available: true,
    albedo: 'fabrics/denim_black/albedo.jpg', albedoAvg: '#1e232e', albedoTileMm: 254, fabric: 'denim_black', mottleMul: 0.3 },
  { id: 'light_jeans', name: 'Light wash jeans', category: 'bottom', swatch: '#8198b3', swatch2: '#a9bacd', pattern: 'denim', material: 'denim', garment: 'pants', available: true,
    fabric: 'denim_light' },
  { id: 'khaki_chinos', name: 'Khaki chinos', category: 'bottom', swatch: '#b5a27e', swatch2: '#c6b491', pattern: 'twill', material: 'twill', garment: 'pants', available: true, fabric: 'poplin' },
  // Shoes: `shoe` picks the shape (SHOE_STYLES in garments/shoes.js), the id picks the palette in paintShoe().
  // blackLift raises near-black cloth a little so it does not read as a flat hole.
  { id: 'white_sneakers', name: 'White sneakers', category: 'shoes', swatch: '#efede7', swatch2: '#ebe8e0', pattern: 'solid', material: 'leather', garment: 'shoes', shoe: 'sneaker', available: true },
  { id: 'bw_runners', name: 'Black and white runners', category: 'shoes', swatch: '#1c1d21', swatch2: '#ecebe6', pattern: 'solid', material: 'mesh', garment: 'shoes', shoe: 'runner', blackLift: 1, available: true },
  { id: 'tan_boots', name: 'Tan leather boots', category: 'shoes', swatch: '#a8743f', swatch2: '#3a2c22', pattern: 'solid', material: 'leather', garment: 'shoes', shoe: 'boot', available: true },
  { id: 'black_chelsea', name: 'Black chelseas', category: 'shoes', swatch: '#1a1a1c', swatch2: '#1e1e20', pattern: 'solid', material: 'leather', garment: 'shoes', shoe: 'chelsea', blackLift: 1, available: true, fabric: 'leather_black' },
];

export function itemById(id) {
  for (let i = 0; i < catalog.length; i++) if (catalog[i].id === id) return catalog[i];
  return null;
}

export const FITS = ['slim', 'regular', 'relaxed', 'oversized'];
