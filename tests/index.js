// Entry so that `node --test tests/` works on Node 22: since Node 21 the arguments are glob patterns, and a bare directory is
// loaded as a module (this file) instead of being searched. New JS test files have to be added here as well.
import './mirror_data.test.mjs';
import './tryon_engine.test.mjs';
import './demo_clip.test.mjs';
