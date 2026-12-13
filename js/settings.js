const KEY = 'lyricsStudio.settings';
const AT_KEY = 'lyricsStudio.settingsAt';
export const LOCAL_ONLY = ['cseKey', 'cseCx', 'proxy', 'geminiKey', 'mmEmail', 'openaiKey', 'openaiBase', 'openaiModel', 'claudeKey', 'claudeModel'];

export const DEFAULTS = {
  theme: 'glass',
  font: 'system',
  fontSize: 20,
  lineHeight: 1.6,
  stanzaGap: 1.1,
  align: 'left',
  maxWidth: 720,
  layout: 'stacked',
  showOrig: true,
  showRom: true,
  showTr: true,
  dimRom: true,
  timestamps: true,
  follow: true,
  tapLag: 0.2,
  readingHidesChrome: true,
  target: 'en',
  trService: 'auto',
  trTone: 'natural',
  geminiKey: '',
  geminiModel: 'gemini-flash-latest',
  mmEmail: '',
  trPasteName: '',
  openaiKey: '',
  openaiBase: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini',
  claudeKey: '',
  claudeModel: 'claude-haiku-4-5',
  batchSize: '10',
  langOverride: 'auto',
  thaiMode: 'tone',
  cseKey: '',
  cseCx: '',
  proxy: '',
  srcLrclib: true,
  srcOvh: true,
  srcNetease: true,
  srcSiamzone: true
};

let data = { ...DEFAULTS };
try {
  Object.assign(data, JSON.parse(localStorage.getItem(KEY) || '{}'));
} catch (e) {
  data = { ...DEFAULTS };
}

let at = 0;
try {
  at = Number(localStorage.getItem(AT_KEY)) || 0;
} catch (e) {
  at = 0;
}

const subscribers = new Set();

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch (e) {
    return;
  }
}

function stamp(value) {
  at = value;
  try {
    localStorage.setItem(AT_KEY, String(at));
  } catch (e) {
    return;
  }
}

export const settings = {
  get(key) {
    return data[key];
  },
  set(key, value) {
    data[key] = value;
    persist();
    if (!LOCAL_ONLY.includes(key)) stamp(Date.now());
    subscribers.forEach(fn => fn(key, value));
  },
  reset() {
    data = { ...DEFAULTS };
    persist();
    stamp(Date.now());
    subscribers.forEach(fn => fn(null, null));
  },
  exportSync() {
    const out = {};
    for (const key of Object.keys(DEFAULTS)) {
      if (!LOCAL_ONLY.includes(key)) out[key] = data[key];
    }
    const touched = Object.keys(out).some(key => out[key] !== DEFAULTS[key]);
    return { at: at || (touched ? 1 : 0), data: out };
  },
  applyRemote(remote) {
    if (!remote || !remote.data || !(remote.at > at)) return false;
    for (const key of Object.keys(DEFAULTS)) {
      if (!LOCAL_ONLY.includes(key) && key in remote.data) data[key] = remote.data[key];
    }
    persist();
    stamp(remote.at);
    subscribers.forEach(fn => fn(null, null));
    return true;
  },
  on(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }
};
