// Rotating fun fact with a subtle crossfade. Goes through every fact in a shuffled order before any repeats.

const FACTS_URL = '/data/fun-facts.json';

function shuffled(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function createFacts(root, { intervalMs = 45000 } = {}) {
  const slides = [...root.querySelectorAll('.fact__slide')];
  let deck = [];
  let cursor = 0;
  let shown = 0;
  let timer = 0;
  let running = false;
  let loading = null;

  function load() {
    loading ??= fetch(FACTS_URL)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then(list => { deck = shuffled(list); })
      .catch(err => {
        loading = null; // the page simply has no fact until a later attempt works
        console.warn('[mirror] fun facts unavailable:', err.message);
      });
    return loading;
  }

  function nextFact() {
    if (cursor >= deck.length) {
      const previous = deck[deck.length - 1];
      deck = shuffled(deck);
      if (deck[0] === previous && deck.length > 1) deck.push(deck.shift()); // no same fact twice across a reshuffle
      cursor = 0;
    }
    return deck[cursor++];
  }

  function show() {
    if (!deck.length) return;
    const fact = nextFact();
    const incoming = slides[1 - shown];
    incoming.querySelector('.fact__cat').textContent = fact.cat;
    incoming.querySelector('.fact__text').textContent = fact.text;
    slides[shown].classList.remove('is-on');
    incoming.classList.add('is-on');
    shown = 1 - shown;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!deck.length) await load(); // the first load failed; keep trying quietly
      if (!running) return;
      show();
      schedule();
    }, intervalMs);
  }

  return {
    async start() {
      running = true;
      const firstRun = !deck.length;
      if (firstRun) await load();
      if (!running) return;
      if (firstRun) show();
      schedule();
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = 0;
    },
    next: show, // for tests
  };
}
