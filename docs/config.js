// GigAmp site configuration. Safe to commit: nothing here is a secret.
// Nothing here needs a sign-in. For You is built in the visitor's browser from what they do.
window.GIGAMP_CONFIG = {
  defaultCity: "vancouver",
  playlistPrefix: "GigAmp",
  tracksPerArtist: 2,

  // Optional sign-in (Supabase, email magic link). Leave both blank and the site has no
  // sign-in at all: no button, no requests. Both values are public by design: the key is
  // the project's anon / publishable key, and row level security does the protecting.
  // Setup steps: supabase/README.md.
  supabaseUrl: "",
  supabaseKey: "",

  // For You is built from what a visitor does, never from anything they are asked.
  // It stays hidden until there are minSignals signals. A ticket click counts most,
  // then a star, a play, and opening a bill; each signal's weight halves every
  // halfLifeDays so recent behaviour leads.
  forYou: {
    minSignals: 3,
    halfLifeDays: 30,
    weights: { ticket: 3, star: 2, play: 1, expand: 0.5 }
  },

  // For You rails: cards shown per rail, and how many a "more" link reveals.
  rails: {
    size: 2,
    expanded: 6,
    // "Because you liked" rotates through this many of the acts the visitor engaged
    // with most, one per page load, so the section is not identical every visit.
    seedPool: 6
  }
};
