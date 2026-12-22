// A work's form, read from its title in the languages titles come in.
import assert from "node:assert/strict";
import test from "node:test";
import { formName, formOf } from "../src/model/forms.js";

const cases = {
  symphony: ["Symphony No. 5 in C minor, Op. 67", "Symphonie fantastique, op. 14", "Dance Symphony", "Sinfonie Nr. 3", "Sinfonia in G major, Wq 182 no. 1"],
  concerto: ["Piano Concerto no. 1", "Klavierkonzert a-Moll", "Concierto de Aranjuez", "Konzertstück {C. M. v. Weber} Op. 79", "Concertino für Klavier"],
  sonata: ["Sonata for Piano no. 10", "Klaviersonate Nr. 8", "Sonatina, Sz. 55", 'Piano Sonata no. 2, op. 19 "Sonata-Fantasy"'],
  "string-quartet": ["String Quartet in G minor “The Rider”, op. 74", "Streichquartett Nr. 14", "Quatuor à cordes, op. 10"],
  quintet: ['Piano quintet in A, "Trout Quintet"'],
  suite: ["The Heiress Suite", 'Catfish Row (Suite from "Porgy and Bess")', "L’oiseau de Feu. Suite pour piano", "Partita No. 2, BWV 826"],
  prelude: ["24 Preludes, op. 28", "Prelude & Fugue in E minor", "Trauervorspiel und Trauermarsch, S206"],
  etude: ["Études-tableaux op. 39", "Zwei Konzertetüden, S145", "Études d'exécution transcendante d'après Paganini"],
  fantasy: ["Fantaisie sur des motifs de l'opéra \"Lucrezia Borgia\"", "Scottish Fantasy, op. 46"],
  impromptu: ["Fantaisie-impromptu in C-sharp minor", "Valse-Impromptu, S213"],
  polonaise: ["Festpolonaise, S230a"],
  dance: ["Symphonic Dances, Op. 45", "Csárdás macabre, S224", "Lachtäubchen, Scherzpolka in F major"],
  "album-leaf": ["Album-Leaf 'Serenade', S166g", "Feuille d'album No. 1"],
  songs: ["6 Gesänge, op. 34", "Seven Spanish Folksongs", "Winterreise. Zwölf Lieder von Franz Schubert"],
  requiem: ["Messa da Requiem", "Ein deutsches Requiem, op. 45"],
  mass: ["Missa Papae Marcelli", "Mass in D major"],
  oratorio: ["St Matthew Passion, Part I"],
  "symphonic-poem": ["Les Préludes, S. 97", "Mazeppa, Symphonic Poem No. 6"],
  piece: ["Song Without Words, op. 109", "Klavierstück, S193", "6 Pieces, op. 19", "3 Romanzen, op. 94", "Zweite Elegie, S197", "6 Moments musicaux, D. 780", "3 Intermezzi, op. 117", "Trois Morceaux suisses, S156a"],
  sacred: ["Ave Maria, D. 839", "Litanies de Marie, S171e", "Miserere"],
  transcription: ["Réminiscences de l'opéra Norma", "Gaudeamus igitur. Paraphrase, S240ii"],
  ballet: ["The Sleeping Beauty Ballet, Op. 66"],
  "": [
    "La Mer",
    "Swan Lake, Op. 20",
    "Sinfonia no. 12 in A major, BWV 798",
    // What a piece is for or from isn't what it is.
    "Cadenza for the 1st movement of Beethoven's Piano Concerto No 3",
    "Allegro maestoso 'Étude in F sharp major?'",
    "Shall We Dance",
    "",
    null,
  ],
};

test("forms by title", () => {
  for (const [form, titles] of Object.entries(cases)) for (const title of titles) assert.equal(formOf(title), form, String(title));
  assert.equal(formName("etude"), "Études");
});

test("the catalogue's own form wins, when it is one of the list", () => {
  assert.equal(formOf("Swan Lake, Op. 20", "ballet"), "ballet");
  assert.equal(formOf("Symphonie espagnole", "concerto"), "concerto");
  assert.equal(formOf("Piano Sonata", "poem"), "sonata");
});
