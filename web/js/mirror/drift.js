// Burn-in protection: the whole page wanders a few pixels over tens of minutes.
//
// It moves in whole-pixel steps with no transition, because a CSS transition would run the compositor at full frame rate
// for its entire length, and a fractional offset would soften text. At these periods the position changes by
// 1 px at most about once a minute on each axis, which no one sees, and it only needs the clock's minute wake-up.

const PERIOD_X_MIN = 37; // coprime periods, so the path keeps covering new ground instead of repeating a line
const PERIOD_Y_MIN = 53;

export function driftAmplitude(viewportW, viewportH) {
  return Math.max(3, Math.min(12, Math.round(Math.min(viewportW, viewportH) * 0.006)));
}

export function driftAt(minutes, amplitude) {
  return {
    x: Math.round(amplitude * Math.sin((2 * Math.PI * minutes) / PERIOD_X_MIN)),
    y: Math.round(amplitude * 0.8 * Math.sin((2 * Math.PI * minutes) / PERIOD_Y_MIN + 1)),
  };
}

export function createDrift(el) {
  let last = '';
  return function step() {
    const { x, y } = driftAt(Date.now() / 60000, driftAmplitude(innerWidth, innerHeight));
    const next = `translate(${x}px, ${y}px)`;
    if (next !== last) {
      el.style.transform = next;
      last = next;
    }
  };
}
