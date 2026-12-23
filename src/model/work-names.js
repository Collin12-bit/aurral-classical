// Works known by names no rule can connect: a translation, a nickname, or a
// suite that is the piece everyone plays. By composer's surname, each list the
// names of one work, less its numbers and key. Only famous works with names of
// their own: what a number or a MusicBrainz ID can join doesn't belong here.
const fold = (value) =>
  String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/^(?:the|a|an|le|la|les|l|der|die|das) (?=\S)/, "").trim();
const NAMES = {
  bach: [
    ["The Art of Fugue", "Die Kunst der Fuge"],
    ["The Musical Offering", "Musikalisches Opfer", "Das Musikalische Opfer"],
    ["The Well-Tempered Clavier", "Das Wohltemperierte Klavier"],
    ["St. Matthew Passion", "Matthäus-Passion", "Matthäuspassion"],
    ["St. John Passion", "Johannes-Passion", "Johannespassion"],
    ["Christmas Oratorio", "Weihnachtsoratorium", "Weihnachts-Oratorium"],
  ],
  brahms: [["A German Requiem", "Ein deutsches Requiem"]],
  copland: [["Rodeo", "Four Dance Episodes from Rodeo", "Dance Episodes from Rodeo", "Rodeo: Four Dance Episodes"]],
  debussy: [
    ["Prélude à l'après-midi d'un faune", "Prelude to the Afternoon of a Faun", "Afternoon of a Faun", "L'après-midi d'un faune"],
    ["La mer", "The Sea"],
  ],
  haydn: [
    ["The Creation", "Die Schöpfung"],
    ["The Seasons", "Die Jahreszeiten"],
  ],
  mendelssohn: [["A Midsummer Night's Dream", "Ein Sommernachtstraum"]],
  mozart: [
    ["The Magic Flute", "Die Zauberflöte"],
    ["The Marriage of Figaro", "Le nozze di Figaro"],
    ["The Abduction from the Seraglio", "Die Entführung aus dem Serail"],
    ["Eine kleine Nachtmusik", "A Little Night Music"],
  ],
  mussorgsky: [
    [
      "Night on Bald Mountain", "A Night on Bald Mountain", "Night on the Bare Mountain", "A Night on the Bare Mountain", "St. John's Night on Bald Mountain",
      "St. John's Night on the Bare Mountain", "Une nuit sur le mont chauve", "Fantasy for Orchestra, A Night on the Bare Mountain",
    ],
    ["Pictures at an Exhibition", "Bilder einer Ausstellung", "Tableaux d'une exposition"],
  ],
  rameau: [["Les Boréades", "Suite Les Boréades", "Les Boréades, Suite"]],
  ravel: [["Ma mère l'Oye", "Mother Goose"]],
  "saint saens": [["The Carnival of the Animals", "Carnival of the Animals", "Le Carnaval des animaux", "Karneval der Tiere"]],
  schumann: [["Kinderszenen", "Scenes from Childhood"]],
  smetana: [["Má vlast", "My Country", "My Homeland", "My Fatherland", "Mein Vaterland"]],
  strauss: [["Also sprach Zarathustra", "Thus Spoke Zarathustra", "Thus Spake Zarathustra"]],
  stravinsky: [
    ["The Rite of Spring", "Le sacre du printemps"],
    ["The Firebird", "L'oiseau de feu"],
  ],
  tchaikovsky: [
    ["Swan Lake", "Le lac des cygnes", "Schwanensee"],
    ["The Sleeping Beauty", "La belle au bois dormant", "Dornröschen"],
    ["The Nutcracker", "Casse-noisette", "Der Nussknacker"],
  ],
  vivaldi: [["The Four Seasons", "Le quattro stagioni", "Die vier Jahreszeiten"]],
};
const known = new Map(Object.entries(NAMES).flatMap(([composer, works]) => works.flatMap((names) => names.map((name) => [`${composer}|${fold(name)}`, fold(names[0])]))));

// The first of the names a work's composer has it under, or null.
export function familiarName(name, composers) {
  // Less what is left of a number ("Má vlast, JB 1:112").
  const key = fold(name).replace(/(?: \d+)+$/, "");
  for (const composer of composers) {
    const parts = fold(composer).split(" ");
    const found = known.get(`${parts.at(-1)}|${key}`) || known.get(`${parts.slice(-2).join(" ")}|${key}`);
    if (found) return found;
  }
  return null;
}
