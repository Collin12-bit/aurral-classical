// What a few releases' tags say wrongly or too loosely for any rule to read,
// by MusicBrainz recording ID, so everyone with the same release gets it and
// no other track is touched. For one track at a time, checked by hand: what a
// rule can read belongs in auto-match.js. `title` and `composer` stand in for
// the tags when works are matched; `movements` names where in the work's list
// a track belongs, when the list has it; files and tags are never changed.
const whole = (title) => ({ title, work: title });
const CORRECTIONS = new Map(Object.entries({
  // The History of Classical Music, Part 1. "Gardanum" is the publisher; the
  // canzona is by the 16th-century Ferretti, not the singer of that name.
  "7b134d54-7689-45d1-b06e-70de7f988ac6": { title: "O magnum mysterium", composer: ["Tomás Luis de Victoria"] },
  "d7689d8a-0ed6-40f8-bf31-bbe0a6e88ab4": { composer: ["Giovanni Ferretti"] },
  // Part 3: a title and tempo run together, and numbers no work here has.
  "23cc0bb8-7960-4dbf-a0bd-1473d5a7ad3f": { title: "Romeo and Juliet, Fantasy Overture, TH 42" },
  "8f64fc0b-a961-4d52-af2b-62011b5cfc15": whole("Waltz no. 14 in E minor, B. 56"),
  "f41f4b90-cb68-43df-87e8-6b08f65dfb96": { ...whole("Mazurka no. 58 in A-flat major"), composer: ["Frédéric Chopin"] },
  // Part 4: the composer tag names two people who aren't Wagner.
  "7e590287-afa1-4bd9-826a-2da466fac90f": { title: "Der Ring des Nibelungen, WWV 86: Siegfried, Zweiter Aufzug: Nun sing, ich lausche dem Gesang", composer: ["Richard Wagner"] },
  // La bohème's excerpts begin elsewhere in the scenes than other releases do.
  "1e1327fe-7331-40ce-8270-9f7a5f9862f2": { movements: ["Questo Mar Rosso", "Pensier profondo"] },
  "d242e982-62b8-454d-a8cf-634eb015a883": { movements: ["Chi è là"] },
  "53e214c6-0c44-4515-bdbf-ba81533647e9": { movements: ["Che gelida manina", "Your Tiny Hand"] },
  "dcc29dfc-f285-4b33-a8a1-3f07e279ca23": { movements: ["O soave fanciulla"] },
  "b56a3f31-7e3e-4d09-8cab-aa34510b22e1": { movements: ["Musetta"] },
  "5c01b11c-e745-41dd-9d82-7954e1aad91c": { movements: ["Quando me n’vò", "Quando m’en vo", "Quando me’n vo"] },
  "74eb0b4b-6e22-4ede-bcbb-c443d75e69d0": { movements: ["Chi l’ha richiesto"] },
  "77540858-68ac-4716-b250-d3556d964079": { movements: ["Mimì è tanto malata"] },
  "f28f95a2-9920-4e6c-a51c-18301cb93b9b": { movements: ["Dunque è proprio finita"] },
  "9e156f5d-b35b-4174-ac90-1123d7784ad3": { movements: ["Che avvien"] },
  "28d9b704-f326-4f0e-bbc6-8d14d49d735a": { movements: ["Che avvien"] },
  // Gershwin's three, each titled by its number alone.
  "da4a259c-59fb-4fc4-af69-e3c205cdf460": { work: "3 Preludes", title: "I. Prelude No. 1" },
  "e1a6ccb3-a664-40f4-b418-e1fd86cdeef2": { work: "3 Preludes", title: "II. Prelude No. 2" },
  "71fb8ae5-7a45-4dca-8250-d5ae23b9a9ca": { work: "3 Preludes", title: "III. Prelude No. 3" },
  // Decca Sound: The Analogue Years: Swan Lake, numbered as in the ballet.
  "16d0ac26-2c3f-4d3a-b669-51ee7d4987aa": { movements: ["IV Allegro moderato"] },
  "daa3bab2-73e9-4500-851a-612d2883401c": { movements: ["V Pas d'action"] },
  // Liszt: The Complete Piano Music. Cadenzas for the third study.
  "eeb4b2ad-b29e-4739-907f-66fffd29c385": { movements: ["Un sospiro"] },
  "11e49a3a-632f-4f8b-8994-b7aa90e43312": { movements: ["Un sospiro"] },
  // Encores on a box of recitals and an improviser's own song.
  "1fffe9d2-4918-4bd5-b1e8-f599d30cc511": { ...whole("Catalan Folksong"), composer: ["Traditional"] },
  "375f2d83-ccce-46b6-9522-9edf8e76734d": { ...whole("Ja vstretil vas (When I Met You)"), composer: ["Traditional"] },
  "4793e23e-6d6d-4725-a0d3-70092eed5d48": { composer: ["Gabriela Montero"] },
  // Star Wars: The Last Jedi, whose tags name no composer.
  "ffb64051-a693-4933-a448-516f746867e8": { composer: ["John Williams"] },
}));

// A track's hints with its correction, when it has one.
export function corrected(evidence) {
  const correction = CORRECTIONS.get(evidence?.recordingMbid || evidence?.hints?.recordingMbid);
  return correction ? { ...evidence, hints: { ...evidence.hints, ...correction } } : evidence;
}

// Sets whose parts carry a number in their own volume only, so an album with
// all of them can't be put in order by number. Each part by words its title
// has, in the published order.
const ORDERS = new Map([
  [
    "annees de pelerinage",
    [
      "chapelle de guillaume", "lac de wallenstadt", "pastorale", "bord d une source", "orage", "vallee d obermann", "eglogue", "mal du pays", "cloches de geneve",
      "sposalizio", "penser", "canzonetta", "sonetto 47", "sonetto 104", "sonetto 123", "lecture du dante",
      "gondoliera", "canzone", "tarantella",
      "angelus", "threnodie i ", "threnodie ii ", "jeux d eau", "sunt lacrymae", "marche funebre", "sursum corda",
    ],
  ],
]);
// The place of each title (as plain words) in a set's published order, or
// null when the set isn't one of these or a title isn't in it.
export function publishedOrder(work, titles) {
  const order = ORDERS.get(work);
  const places = order && titles.map((title) => order.findIndex((name) => `${title} `.includes(name)));
  return places?.length && !places.includes(-1) ? places : null;
}
