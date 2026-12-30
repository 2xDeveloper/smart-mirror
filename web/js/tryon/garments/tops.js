// Picks the class for a catalog item's `garment`: tee, longsleeve, hoodie or oxford (button-up). Unknown values fall back to the tee.
import { Tee } from './tee.js';
import { LongSleeve } from './longsleeve.js';
import { Hoodie } from './hoodie.js';
import { Oxford } from './oxford.js';

export function makeTop(item) {
  switch (item && item.garment) {
    case 'longsleeve': return new LongSleeve(item);
    case 'hoodie': return new Hoodie(item);
    case 'oxford': return new Oxford(item);
    default: return new Tee(item);
  }
}
