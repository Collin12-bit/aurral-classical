// The musical periods a composer's works belong to, for browsing and a work's
// page. Two published lists place composers by hand: Open Opus (openopus.org,
// public domain) and IMSLP's "People from the … era". Where every composer
// they place in a span of birth years is of one period, a birth year in that
// span decides (SPANS). Between the spans it can't (Beethoven, born 1770, and
// Hummel, born 1778, are both Classical and Romantic, Sor, also 1778, only
// Romantic), so those the lists name are given one by one (NAMED), and
// anyone else there has no period. Whom the lists place differently, or in
// two, has both.
import { fold } from "../search/normalize.js";

const PERIODS = [
  ["medieval", "Medieval", "Before 1400"],
  ["renaissance", "Renaissance", "1400–1600"],
  ["baroque", "Baroque", "1600–1750"],
  ["classical", "Classical", "1730–1820"],
  ["romantic", "Romantic", "1800–1910"],
  ["early-20th", "Early 20th century", "1900–1945"],
  ["contemporary", "Contemporary", "1945 to today"],
].map(([key, name, years]) => ({ key, name, years }));
export const periodKeys = PERIODS.map((period) => period.key);
const byKey = new Map(PERIODS.map((period) => [period.key, period]));
export const isPeriod = (key) => byKey.has(key);
export const periodName = (key) => byKey.get(key)?.name || "";
export const periodYears = (key) => byKey.get(key)?.years || "";

// [first birth year, last, periods].
const SPANS = [
  [0, 1370, ["medieval"]],
  [1410, 1560, ["renaissance"]],
  [1590, 1705, ["baroque"]],
  [1725, 1759, ["classical"]],
  [1780, 1861, ["romantic"]],
  [1882, 1904, ["early-20th"]],
  // At work on both sides of 1945, if they lived to see it.
  [1905, 1919, ["early-20th", "contemporary"]],
  [1920, Infinity, ["contemporary"]],
];
const AFTER_THE_WAR = 1950;

// Name: MusicBrainz artist IDs. The name counts for a composer with no ID.
const NAMED = [
  [
    ["medieval"],
    {
      "Léonin": "",
      "Pérotin": "",
    },
  ],
  [
    ["medieval", "renaissance"],
    {
      "Guillaume Dufay": "33d37c0b-dc0b-4148-9264-42587c538c72",
    },
  ],
  [
    ["renaissance"],
    {
      "Joan Ambrosio Dalza": "db6f9206-6f0f-4336-8682-36699da8ae04",
      "John Dowland": "7c6ef060-fe44-4c66-ae6d-a86791abaf09 80072564-6eb4-4e72-82b5-583ca089b753",
      "Giovanni Ferretti": "25f48134-8a40-4321-ab6f-c66b80fabb48",
      "Carlo Gesualdo": "c6c6f154-b3b8-4f82-a500-589373f41556",
      "Orlando Gibbons": "50b144fd-2012-4cd9-be65-62a09c3ddb44",
      "Cesario Gussago": "c8fd62d8-03ec-4831-aaf1-84a0ae5c8992",
      "Michael Praetorius": "2f625459-d284-4e00-a3e8-3906b589a9b3",
    },
  ],
  [
    ["renaissance", "baroque"],
    {
      "Aurelio Bonelli": "f29231e0-5f9d-4121-b4cb-c1180960705e",
      "Claudio Monteverdi": "9a33a7ad-f725-473a-b50a-1d1796183af1",
      "Heinrich Schütz": "cbdcee87-59a0-4f05-929b-86a3d91b6dfa",
      "Jan Pieterszoon Sweelinck": "b6a6520c-31e3-43d0-bc68-d0c5016bf28f",
    },
  ],
  [
    ["baroque"],
    {
      "Gregorio Allegri": "720f3f3f-49a2-47ae-a9ba-0d150ba4ee7a",
      "Wilhelm Friedemann Bach": "4af324c6-0a7c-4c84-b7ce-c60ffe4a8f33",
      "Girolamo Frescobaldi": "72e92c01-b647-4bd6-af9f-51bb960037f6",
      "Giovanni Battista Pergolesi": "7640225e-5758-40e2-a37b-971c2a7994b0",
    },
  ],
  [
    ["classical"],
    {
      "Carl Philipp Emanuel Bach": "f6486fc7-90ef-48ad-8ca3-905af1354afe",
      "Christoph Willibald von Gluck": "22790383-30ea-4dcc-a8d6-882fb1eb4669",
    },
  ],
  [
    ["classical", "romantic"],
    {
      "Ludwig van Beethoven": "1f9df192-a621-4f54-8850-2c5373b7eac9",
      "Luigi Cherubini": "375d52ad-5b7a-4f96-80e2-6d9ad13f5160",
      "Johann Nepomuk Hummel": "f7ef501b-2bc0-4083-ac52-3518255883a2",
      "Franz Schubert": "f91e3a88-24ee-4563-8963-fab73d2765ed",
    },
  ],
  [
    ["romantic"],
    {
      "Ferruccio Busoni": "cab67e98-340d-424e-baf1-b127902c200b",
      "Paul Dukas": "8048b7be-cda8-4e5a-bc4b-57267fc05be1",
      "Alexander Glazunov": "5a0988a4-695c-4bff-bc68-4f312427495e",
      "Reinhold Glière": "8b008af7-cdb9-4abe-baed-ba737622e310",
      "Enrique Granados": "e378c6b3-7d74-48b5-ab04-9aac0df7562c",
      "Scott Joplin": "aec8a328-d2e8-4780-b2ea-318c7f8d6f75",
      "Sergei Rachmaninoff": "44b16e44-da77-4580-b851-0d765904573e",
      "Max Reger": "51f5d4c3-c69a-4203-9281-d585e32aa7ef",
      "Franz Schmidt": "c481ad0e-7135-4d5d-a61e-210ff61da964",
      "Alexander Scriabin": "a4eba7b5-aceb-4acf-b297-3c0a3cd42757",
      "Fernando Sor": "8ff25779-eb1d-4d24-bf91-3118bdfb4225",
      "Wilhelm Stenhammar": "46b1d2da-98a4-4ee2-9f21-17a9ca202cd1",
      "Josef Suk": "5b3357b8-c903-4d17-98a8-e19e2824845a",
      "Ermanno Wolf-Ferrari": "5526b849-f536-45db-ab13-c70817e6593e",
    },
  ],
  [
    ["romantic", "early-20th"],
    {
      "Claude Debussy": "be50643c-0377-4968-b48c-47e06b2e2a3b",
      "Frederick Delius": "2a006dfe-a7af-46d1-b38f-8c1d90dd230d",
      "Ernst von Dohnányi": "648d5cb0-c721-4193-9b2d-7452ac5e84e7",
      "George Enescu": "30f53666-aa3b-44c1-80c1-4d09929e28e8",
      "Gustav Holst": "3ba68671-e3b5-4263-81dc-76b16b29bbc6",
      "Pietro Mascagni": "95f7c24e-2879-4abb-ba35-906c467fc704",
      "Nikolai Medtner": "8c806f4e-850e-4bdc-bc80-82d86dd3227d",
      "Carl Nielsen": "1be1367d-119f-4b08-bdfe-50b95043e544",
      "Hans Pfitzner": "15a0fda7-75dd-472b-8c51-6e78f99ac510",
      "Maurice Ravel": "6fdd3b3e-1ea6-4da9-8d6f-8f8de01c133a",
      "Ottorino Respighi": "788c380d-247b-42f0-b7a9-64881e1f0fd9",
      "Albert Roussel": "a8788391-fc91-4185-8c8c-bf70292dca49",
      "Erik Satie": "e1d521ea-5b97-4981-987c-ba988b2a87d7",
      "Jean Sibelius": "691b0e9d-9e57-41cf-932d-a3d21b068e75",
      "Richard Strauss": "4cb43d82-824e-4034-b03d-1a98f36f6e16",
      "Karol Szymanowski": "e04ef24e-b64e-4ca5-a479-b6bc79042ff5",
      "Ralph Vaughan Williams": "4f3b96ed-f1f1-4a68-be73-0e0657837096",
      "Alexander von Zemlinsky": "51ff9f19-22de-43d2-a8df-748b062e557a",
    },
  ],
  [
    ["early-20th"],
    {
      "Béla Bartók": "fd14da1b-3c2d-4cc8-9ca6-fc8c62ce6988",
      "Ernest Bloch": "e91fbf2b-178d-4243-972e-73eff6a5676f",
      "Manuel de Falla": "17268036-f51c-427c-a8a2-241fac69d39f",
      "Reynaldo Hahn": "3a74cdd4-0188-454b-b19f-48abae350e2d",
      "Charles Ives": "eb87b85e-857d-4c11-8aa9-4c55f3b54880",
      "Fritz Kreisler": "590fcad4-2ba4-43bc-a22f-a4bb9b496fe8",
      "Arnold Schoenberg": "9b490b96-ad82-4d7b-9055-f0a196ad64cc",
    },
  ],
  [
    ["early-20th", "contemporary"],
    {
      "Paul Hindemith": "4068eaba-ca03-4c34-9172-2b709b8050e6",
      "Erich Wolfgang Korngold": "71b79646-5a0c-465b-b4da-e26af5120165",
      "Bohuslav Martinů": "a81e92aa-7580-4201-a0c3-d66b420695c4",
      "Astor Piazzolla": "e280268a-a5ab-4bb0-be4d-ec470ca59131",
      "Joly Braga Santos": "a1b16dd4-f47b-45fb-b795-e96612c11828",
      "Edgard Varèse": "9a6d6ce0-3496-4db2-8c7a-f2a9a14548a9",
      "William Walton": "d019a8cc-060f-4491-83d6-76e1211a1a08",
    },
  ],
];
const byMbid = new Map();
const byName = new Map();
for (const [periods, composers] of NAMED)
  for (const [name, mbids] of Object.entries(composers)) {
    byName.set(fold(name), periods);
    for (const mbid of mbids.split(" ").filter(Boolean)) byMbid.set(mbid, periods);
  }

// The period keys of a composer { name, mbid, life }, earliest first; [] for
// one nothing places.
export function periodsOf({ name = "", mbid = "", life = null }) {
  const named = mbid ? byMbid.get(mbid.toLowerCase()) : byName.get(fold(name));
  if (named) return named;
  const born = Number(life?.born);
  if (!born) return [];
  const periods = SPANS.find(([from, to]) => born >= from && born <= to)?.[2] || [];
  return periods.length > 1 && life.died && Number(life.died) < AFTER_THE_WAR ? periods.slice(0, 1) : periods;
}
