// Weather line icons, drawn for this product on a 24 unit grid. Line weight comes from CSS (.icon), so it stays
// constant across icon sizes. Trusted static markup: this is the only string in the mirror UI that goes into innerHTML.

// A full-size cloud, and the same outline raised and reduced to leave room for whatever falls out of it.
const CLOUD = 'M7 19h10.5a4 4 0 0 0 .8-7.92A6 6 0 0 0 6.9 9.6 4.75 4.75 0 0 0 7 19Z';
const cloud = (cls = '') => `<path class="${cls}" d="${CLOUD}"/>`;
const highCloud = `<g transform="translate(1.1 -3.3) scale(.9)">${cloud()}</g>`;
const frontCloud = `<g transform="translate(5.2 4.55) scale(.8)">${cloud('knockout')}</g>`;

const RAYS = 'M12 2.6v2.3M12 19.1v2.3M2.6 12h2.3M19.1 12h2.3M5.35 5.35 7 7M17 17l1.65 1.65M5.35 18.65 7 17M17 7l1.65-1.65';
const CRESCENT = 'M20 14.6A8.6 8.6 0 1 1 9.4 4a6.9 6.9 0 0 0 10.6 10.6Z';

const SHAPES = {
  sun: `<circle cx="12" cy="12" r="3.9"/><path d="${RAYS}"/>`,
  moon: `<path d="${CRESCENT}"/>`,
  partlyDay: `<circle cx="8.6" cy="8.6" r="3"/><path d="M8.6 2.3v1.5M2.3 8.6h1.5M4.15 4.15l1.05 1.05M13.05 4.15 12 5.2M4.15 13.05l1.05-1.05"/>${frontCloud}`,
  partlyNight: `<path d="M13.3 9.3A5.6 5.6 0 1 1 6.3 2.6a4.6 4.6 0 0 0 7 6.7Z"/>${frontCloud}`,
  cloud: cloud(),
  fog: `${highCloud}<path d="M5 17.6h14M8 21h8"/>`,
  drizzle: `${highCloud}<path d="M8.2 17.4l-.55 1.5M12.6 17.4l-.55 1.5M17 17.4l-.55 1.5M10.2 20.2l-.55 1.5M14.6 20.2l-.55 1.5"/>`,
  rain: `${highCloud}<path d="M8.6 16.8l-1.8 4.6M13 16.8l-1.8 4.6M17.4 16.8l-1.8 4.6"/>`,
  sleet: `${highCloud}<path d="M8.4 16.8l-.9 2.3M15.8 16.8l-.9 2.3M12.1 18.4l-.9 2.3"/><circle class="solid" cx="7" cy="21.3" r=".75"/><circle class="solid" cx="14.4" cy="21.3" r=".75"/>`,
  snow: `${highCloud}<path d="M8 17.2v3.4M6.5 18.05l3 1.7M6.5 19.75l3-1.7M16 17.2v3.4M14.5 18.05l3 1.7M14.5 19.75l3-1.7"/>`,
  thunder: `${highCloud}<path d="M12.9 14.6l-3.1 4.2h4.4l-3.1 4.2"/>`,
};

// WMO weather interpretation codes, as used by Open-Meteo.
export function iconNameFor(code, isDay = true) {
  if (code === 0 || code === 1) return isDay ? 'sun' : 'moon';
  if (code === 2) return isDay ? 'partlyDay' : 'partlyNight';
  if (code === 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 55) return 'drizzle';
  if (code === 56 || code === 57 || code === 66 || code === 67) return 'sleet';
  if ((code >= 61 && code <= 65) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'thunder';
  return 'cloud';
}

export function iconSvg(name) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">${SHAPES[name] ?? SHAPES.cloud}</svg>`;
}

export const ICON_NAMES = Object.keys(SHAPES);
