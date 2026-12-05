// Conservative Manglish detection & offline fallback transliteration helpers.
// Preserves normal English words and sentences while accurately spotting Manglish words.

const COMMON_ENGLISH_WORDS = new Set([
  'a', 'about', 'above', 'access', 'account', 'action', 'active', 'actually', 'add',
  'after', 'again', 'against', 'all', 'almost', 'already', 'also', 'always', 'am',
  'an', 'and', 'another', 'any', 'app', 'apple', 'are', 'around', 'as', 'ask',
  'at', 'audio', 'auto', 'back', 'bad', 'be', 'because', 'been', 'before', 'being',
  'best', 'better', 'between', 'big', 'book', 'both', 'break', 'bring', 'but', 'by',
  'call', 'came', 'camera', 'can', 'cannot', 'change', 'channel', 'check', 'click',
  'close', 'code', 'come', 'comment', 'complete', 'content', 'continue', 'copy',
  'could', 'create', 'cut', 'dark', 'data', 'date', 'day', 'delete', 'design',
  'did', 'different', 'do', 'does', 'done', 'down', 'download', 'draft', 'edit',
  'email', 'end', 'english', 'enough', 'even', 'every', 'example', 'export', 'file',
  'final', 'find', 'first', 'fix', 'focus', 'for', 'format', 'from', 'full', 'game',
  'get', 'give', 'go', 'going', 'good', 'google', 'got', 'great', 'had', 'has',
  'have', 'he', 'hello', 'help', 'her', 'here', 'hi', 'him', 'his', 'home', 'how',
  'i', 'idea', 'if', 'image', 'important', 'in', 'input', 'instagram', 'into', 'is',
  'it', 'its', 'just', 'keep', 'key', 'keyboard', 'know', 'language', 'last',
  'later', 'learn', 'let', 'life', 'light', 'like', 'line', 'link', 'list',
  'listen', 'little', 'live', 'load', 'local', 'logo', 'long', 'look', 'love',
  'made', 'make', 'man', 'many', 'may', 'me', 'mean', 'menu', 'message', 'mic',
  'microphone', 'might', 'minute', 'mode', 'more', 'morning', 'most', 'move',
  'movie', 'much', 'music', 'must', 'my', 'name', 'need', 'network', 'never', 'new',
  'next', 'nice', 'night', 'no', 'not', 'note', 'notes', 'now', 'number', 'of',
  'off', 'ok', 'okay', 'old', 'on', 'once', 'one', 'only', 'open', 'option', 'or',
  'other', 'our', 'out', 'over', 'own', 'page', 'part', 'pause', 'people', 'person',
  'phone', 'photo', 'pick', 'place', 'plan', 'play', 'please', 'podcast', 'point',
  'post', 'preview', 'project', 'public', 'put', 'quick', 'read', 'ready', 'real',
  'really', 'record', 'recording', 'reels', 'right', 'room', 'run', 'said', 'same',
  'save', 'say', 'scene', 'screen', 'script', 'scripto', 'search', 'second', 'see',
  'select', 'send', 'sentence', 'set', 'settings', 'share', 'she', 'shoot',
  'shooting', 'short', 'shorts', 'should', 'show', 'side', 'since', 'site', 'small',
  'so', 'some', 'something', 'song', 'soon', 'sound', 'speak', 'speech', 'start',
  'state', 'still', 'stop', 'story', 'studio', 'study', 'style', 'subscribe',
  'such', 'support', 'sure', 'switch', 'sync', 'system', 'take', 'talk', 'task',
  'team', 'tell', 'text', 'than', 'thank', 'thanks', 'that', 'the', 'their',
  'them', 'then', 'there', 'these', 'they', 'thing', 'think', 'this', 'those',
  'though', 'thought', 'three', 'through', 'time', 'title', 'to', 'today',
  'together', 'tomorrow', 'too', 'took', 'top', 'track', 'transcribe', 'transcript',
  'try', 'turn', 'tutorial', 'two', 'type', 'typing', 'under', 'understand', 'up',
  'update', 'upload', 'us', 'use', 'used', 'user', 'using', 'very', 'video', 'view',
  'voice', 'wait', 'want', 'was', 'watch', 'water', 'way', 'we', 'web', 'week',
  'welcome', 'well', 'went', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'why', 'will', 'with', 'without', 'word', 'words', 'work', 'world',
  'would', 'write', 'writing', 'written', 'year', 'yes', 'yesterday', 'yet', 'you',
  'your', 'youtube',
]);

// High-confidence Manglish -> Malayalam exact vocabulary map (used both for detection & offline fallback)
export const MANGLISH_LEXICON: Record<string, string> = {
  // Pronouns & possessives
  njan: 'ഞാൻ',
  njn: 'ഞാൻ',
  njanum: 'ഞാനും',
  enikku: 'എനിക്ക്',
  enikk: 'എനിക്ക്',
  enik: 'എനിക്ക്',
  enikkum: 'എനിക്കും',
  ente: 'എന്റെ',
  entethu: 'എന്റേത്',
  nammal: 'നമ്മൾ',
  njangal: 'ഞങ്ങൾ',
  nammude: 'നമ്മുടെ',
  njangalude: 'ഞങ്ങളുടെ',
  namukku: 'നമുക്ക്',
  namukk: 'നമുക്ക്',
  ningal: 'നിങ്ങൾ',
  ningalude: 'നിങ്ങളുടെ',
  ningalkku: 'നിങ്ങൾക്ക്',
  ningalkk: 'നിങ്ങൾക്ക്',
  nee: 'നീ',
  ninte: 'നിന്റെ',
  ninakku: 'നിനക്ക്',
  avan: 'അവൻ',
  avante: 'അവന്റെ',
  avanu: 'അവന്',
  aval: 'അവൾ',
  avalude: 'അവളുടെ',
  avalkku: 'അവൾക്ക്',
  avar: 'അവർ',
  avarude: 'അവരുടെ',
  avarkku: 'അവർക്ക്',
  athu: 'അത്',
  ath: 'അത്',
  ithu: 'ഇത്',
  ith: 'ഇത്',
  athinu: 'അതിന്',
  ithinu: 'ഇതിന്',
  ivide: 'ഇവിടെ',
  avide: 'അവിടെ',
  evide: 'എവിടെ',

  // Greetings, common expressions & questions
  namaskaram: 'നമസ്കാരം',
  swagatam: 'സ്വാഗതം',
  svagatam: 'സ്വാഗതം',
  sugham: 'സുഖം',
  sugam: 'സുഖം',
  sughamano: 'സുഖമാണോ',
  sugamano: 'സുഖമാണോ',
  sughamalle: 'സുഖമല്ലേ',
  sugamalle: 'സുഖമല്ലേ',
  sughamanu: 'സുഖമാണ്',
  sugamanu: 'സുഖമാണ്',
  nanni: 'നന്ദി',
  sheri: 'ശരി',
  sari: 'ശരി',
  seri: 'ശരി',
  mathi: 'മതി',
  vendam: 'വേണ്ട',
  venda: 'വേണ്ട',
  venam: 'വേണം',
  venamenkil: 'വേണമെങ്കിൽ',
  enthu: 'എന്ത്',
  entha: 'എന്താ',
  enthanu: 'എന്താണ്',
  enthokke: 'എന്തൊക്കെ',
  engane: 'എങ്ങനെ',
  enganeyanu: 'എങ്ങനെയാണ്',
  eppo: 'എപ്പോ',
  eppol: 'എപ്പോൾ',
  eppazhum: 'എപ്പോഴും',
  ethra: 'എത്ര',
  ethu: 'ഏത്',
  aaru: 'ആര്',
  aaranu: 'ആരാണ്',
  enthukondu: 'എന്തുകൊണ്ട്',
  enthina: 'എന്തിനാ',
  alle: 'അല്ലേ',
  alla: 'അല്ല',
  allo: 'അല്ലോ',
  aanu: 'ആണ്',
  anu: 'ആണ്',
  aano: 'ആണോ',
  ano: 'ആണോ',
  aanallo: 'ആണല്ലോ',
  illa: 'ഇല്ല',
  illallo: 'ഇല്ലല്ലോ',
  undu: 'ഉണ്ട്',
  und: 'ഉണ്ട്',
  undo: 'ഉണ്ടോ',
  undayi: 'ഉണ്ടായി',
  undakum: 'ഉണ്ടാകും',
  undavum: 'ഉണ്ടാവും',

  // Time & connectors
  innu: 'ഇന്ന്',
  innum: 'ഇന്നും',
  innathe: 'ഇന്നത്തെ',
  innale: 'ഇന്നലെ',
  innalathe: 'ഇന്നലത്തെ',
  naale: 'നാളെ',
  nale: 'നാളെ',
  naalathe: 'നാളത്തെ',
  ippo: 'ഇപ്പോ',
  ippol: 'ഇപ്പോൾ',
  ippam: 'ഇപ്പോൾ',
  appo: 'അപ്പോ',
  appol: 'അപ്പോൾ',
  pinne: 'പിന്നെ',
  pinneedu: 'പിന്നീട്',
  pakshe: 'പക്ഷേ',
  athukondu: 'അതുകൊണ്ട്',
  athupole: 'അതുപോലെ',
  ithupole: 'ഇതുപോലെ',
  ennal: 'എന്നാൽ',
  ennalum: 'എന്നാലും',
  enkil: 'എങ്കിൽ',
  ennu: 'എന്ന്',
  enna: 'എന്ന',
  ennanu: 'എന്നാണ്',
  koode: 'കൂടെ',
  koodi: 'കൂടി',
  kondu: 'കൊണ്ട്',
  vechu: 'വെച്ച്',
  thanne: 'തന്നെ',
  mathram: 'മാത്രം',
  ellaam: 'എല്ലാം',
  ellam: 'എല്ലാം',
  ellavarum: 'എല്ലാവരും',
  ellavarkkum: 'എല്ലാവർക്കും',
  valare: 'വളരെ',
  kurachu: 'കുറച്ച്',
  kooduthal: 'കൂടുതൽ',
  kure: 'കുറെ',
  nalla: 'നല്ല',
  nannayi: 'നന്നായി',
  mosham: 'മോശം',
  adhyam: 'ആദ്യം',
  aadyam: 'ആദ്യം',
  avasanam: 'അവസാനം',
  raavile: 'രാവിലെ',
  ravile: 'രാവിലെ',
  uchakku: 'ഉച്ചയ്ക്ക്',
  vaikittu: 'വൈകിട്ട്',
  raathri: 'രാത്രി',
  rathri: 'രാത്രി',
  samayam: 'സമയം',
  divasam: 'ദിവസം',

  // Common verbs
  varum: 'വരും',
  vannu: 'വന്നു',
  varunnu: 'വരുന്നു',
  varam: 'വരാം',
  varan: 'വരാൻ',
  varanam: 'വരണം',
  vannilla: 'വന്നില്ല',
  varunno: 'വരുന്നോ',
  pokum: 'പോകും',
  povum: 'പോകും',
  poyi: 'പോയി',
  pokunnu: 'പോകുന്നു',
  pokam: 'പോകാം',
  povam: 'പോകാം',
  povan: 'പോകാൻ',
  poyilla: 'പോയില്ല',
  pokunno: 'പോകുന്നോ',
  cheyyum: 'ചെയ്യും',
  cheythu: 'ചെയ്തു',
  cheyyunnu: 'ചെയ്യുന്നു',
  cheyyam: 'ചെയ്യാം',
  cheyyan: 'ചെയ്യാൻ',
  cheyyanam: 'ചെയ്യണം',
  cheythilla: 'ചെയ്തില്ല',
  cheyyunno: 'ചെയ്യുന്നോ',
  cheyyamo: 'ചെയ്യാമോ',
  parayum: 'പറയും',
  paranju: 'പറഞ്ഞു',
  parayunnu: 'പറയുന്നു',
  parayam: 'പറയാം',
  parayan: 'പറയാൻ',
  parayanam: 'പറയണം',
  paranjilla: 'പറഞ്ഞില്ല',
  parayamo: 'പറയാമോ',
  kandu: 'കണ്ടു',
  kaanum: 'കാണും',
  kaanan: 'കാണാൻ',
  kaananam: 'കാണണം',
  kaanam: 'കാണാം',
  kaanunnu: 'കാണുന്നു',
  kandilla: 'കണ്ടില്ല',
  kando: 'കണ്ടോ',
  kittum: 'കിട്ടും',
  kitti: 'കിട്ടി',
  kittunnu: 'കിട്ടുന്നു',
  kittan: 'കിട്ടാൻ',
  ariyam: 'അറിയാം',
  ariyilla: 'അറിയില്ല',
  ariyumo: 'അറിയുമോ',
  arinju: 'അറിഞ്ഞു',
  manasilayi: 'മനസ്സിലായി',
  manasilayo: 'മനസ്സിലായോ',
  manasilakum: 'മനസ്സിലാകും',
  ishtam: 'ഇഷ്ടം',
  ishttam: 'ഇഷ്ടം',
  ishtapettu: 'ഇഷ്ടപ്പെട്ടു',
  snehikkunnu: 'സ്നേഹിക്കുന്നു',
  sneham: 'സ്നേഹം',
  nokkam: 'നോക്കാം',
  nokku: 'നോക്കൂ',
  nokki: 'നോക്കി',
  nokkunnu: 'നോക്കുന്നു',
  kelkkam: 'കേൾക്കാം',
  kelkku: 'കേൾക്കൂ',
  kettu: 'കേട്ടു',
  ezhutham: 'എഴുതാം',
  ezhuthi: 'എഴുതി',
  ezhuthunnu: 'എഴുതുന്നു',
  vayikkam: 'വായിക്കാം',
  vayichu: 'വായിച്ചു',
  padikkam: 'പഠിക്കാം',
  padichu: 'പഠിച്ചു',
  edukkam: 'എടുക്കാം',
  eduthu: 'എടുത്തു',
  kodukkam: 'കൊടുക്കാം',
  koduthu: 'കൊടുത്തു',
  tharam: 'തരാം',
  thannu: 'തന്നു',
  tharumo: 'തരുമോ',
  pattum: 'പറ്റും',
  pattilla: 'പറ്റില്ല',
  patto: 'പറ്റോ',
  kazhinju: 'കഴിഞ്ഞു',
  kazhinjo: 'കഴിഞ്ഞോ',
  kazhiyum: 'കഴിയും',
  aakum: 'ആകും',
  aayi: 'ആയി',
  aayirunnu: 'ആയിരുന്നു',

  // Common nouns & names often seen in intro phrases
  peru: 'പേര്',
  veeru: 'വീട്',
  veedu: 'വീട്',
  veettil: 'വീട്ടിൽ',
  naadu: 'നാട്',
  nattil: 'നാട്ടിൽ',
  keralam: 'കേരളം',
  malayalam: 'മലയാളം',
  malayali: 'മലയാളി',
  amma: 'അമ്മ',
  achan: 'അച്ഛൻ',
  chettan: 'ചേട്ടൻ',
  chechi: 'ചേച്ചി',
  aniyan: 'അനിയൻ',
  aniyathi: 'അനിയത്തി',
  kuttikal: 'കുട്ടികൾ',
  makkal: 'മക്കൾ',
  suhruthu: 'സുഹൃത്ത്',
  koottukaran: 'കൂട്ടുകാരൻ',
  koottukari: 'കൂട്ടുകാരി',
  katha: 'കഥ',
  paattu: 'പാട്ട്',
  pusthakam: 'പുസ്തകം',
  kaaryam: 'കാര്യം',
  karyam: 'കാര്യം',
  vishayam: 'വിഷയം',
  prashnam: 'പ്രശ്നം',
  uttaram: 'ഉത്തരം',
  chodiyam: 'ചോദ്യം',
  sana: 'സന',
  rahul: 'രാഹുൽ',
  arun: 'അരുൺ',
  anjali: 'അഞ്ജലി',
  meera: 'മീര',
  kiran: 'കിരൺ',
};

const MANGLISH_PATTERNS: RegExp[] = [
  /^nj[aeiou]/i,
  /^(?:ch|sh|th|dh|zh|bh|gh|kh|ph|nth|ndh|kk|pp|tt|ll|nn|mm|rr)[aeiou]/i,
  /(?:unnu|aanu|anu|mano|illa|undu|ukayanu|ayirunnu|ittundu|kkan|kkum|kku|thu|chu|nju|ttu|ppu|llu|nnu|mmu|rru)$/i,
  /(?:cheyy|paray|ezhuth|padikk|manasil|sugham|namm|njang|ningal|avide|ivide|evide)/i,
];

function stripUrlsAndEmails(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, ' ');
}

function isLikelyManglishWord(rawWord: string): boolean {
  const cleaned = rawWord.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
  if (!cleaned || cleaned.length < 2) return false;
  const lower = cleaned.toLowerCase();

  if (MANGLISH_LEXICON[lower]) return true;
  if (COMMON_ENGLISH_WORDS.has(lower)) return false;

  // All-caps acronyms like AI, SEO, FAQ, CTA, YouTube, iOS should remain English
  if (cleaned === cleaned.toUpperCase() && cleaned.length <= 6) return false;
  // Mixed camelCase brand names like YouTube, iPhone, WhatsApp stay English
  if (/[a-z][A-Z]/.test(cleaned)) return false;

  // Avoid matching words ending in common English suffixes
  if (
    /(?:tion|sion|ment|ness|able|ible|ing|ed|ly|ous|ful|less|ist|ism|ize|ise|ship|hood|ward|ware)$/i.test(
      lower
    )
  ) {
    return false;
  }

  return MANGLISH_PATTERNS.some((re) => re.test(lower));
}

/**
 * Returns true only when the text contains Latin-script words that look like Manglish,
 * avoiding unnecessary calls for pure Malayalam Unicode or normal English sentences.
 */
export function hasLikelyManglish(
  text: string,
  languageMode: string = 'auto'
): boolean {
  if (languageMode === 'en') return false;
  const stripped = stripUrlsAndEmails(text);
  const latinWords = stripped.match(/[A-Za-z]+/g);
  if (!latinWords || latinWords.length === 0) return false;

  for (const w of latinWords) {
    if (isLikelyManglishWord(w)) {
      return true;
    }
  }
  return false;
}

const CAPITALIZED_NAMES_IN_ML_CONTEXT: Record<string, string> = {
  sana: 'സന',
  arun: 'അരുൺ',
  rahul: 'രാഹുൽ',
  anjali: 'അഞ്ജലി',
  meera: 'മീര',
  kiran: 'കിരൺ',
  anu: 'അനു',
  deepak: 'ദീപക്',
  lakshmi: 'ലക്ഷ്മി',
  vishnu: 'വിഷ്ണു',
  kerala: 'കേരള',
  kochi: 'കൊച്ചി',
  thrissur: 'തൃശ്ശൂർ',
  kozhikode: 'കോഴിക്കോട്',
  kannur: 'കണ്ണൂർ',
  kollam: 'കൊല്ലം',
  kottayam: 'കോട്ടയം',
  palakkad: 'പാലക്കാട്',
  alappuzha: 'ആലപ്പുഴ',
  malappuram: 'മലപ്പുറം',
  trivandrum: 'തിരുവനന്തപുരം',
  thiruvananthapuram: 'തിരുവനന്തപുരം',
};

/**
 * Deterministic offline Manglish-to-Malayalam fallback used only if AI is temporarily
 * unavailable/quota-limited. Converts known Manglish words while preserving English words.
 */
export function fallbackManglishToMalayalam(text: string): string {
  if (!text) return text;
  const lines = text.split('\n');

  const convertedLines = lines.map((line) => {
    const tokens = line.split(/(\s+)/);
    const hasCoreManglish = tokens.some((tok) => {
      const m = tok.match(/^([^A-Za-z]*)([A-Za-z]+)([^A-Za-z]*)$/);
      if (!m) return false;
      const lower = m[2].toLowerCase();
      return Boolean(MANGLISH_LEXICON[lower]) && !COMMON_ENGLISH_WORDS.has(lower);
    });

    if (!hasCoreManglish) {
      return line;
    }

    return tokens
      .map((tok) => {
        const m = tok.match(/^([^A-Za-z]*)([A-Za-z]+)([^A-Za-z]*)$/);
        if (!m) return tok;
        const [, prefix, word, suffix] = m;
        const lower = word.toLowerCase();

        // Keep camelCase brands (YouTube, iPhone) and normal English words untouched
        if (/[a-z][A-Z]/.test(word)) return tok;
        if (word === word.toUpperCase() && word.length <= 6) return tok;

        if (MANGLISH_LEXICON[lower] && !COMMON_ENGLISH_WORDS.has(lower)) {
          return `${prefix}${MANGLISH_LEXICON[lower]}${suffix}`;
        }
        if (CAPITALIZED_NAMES_IN_ML_CONTEXT[lower]) {
          return `${prefix}${CAPITALIZED_NAMES_IN_ML_CONTEXT[lower]}${suffix}`;
        }
        return tok;
      })
      .join('');
  });

  return convertedLines.join('\n');
}
