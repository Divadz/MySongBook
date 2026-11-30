import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseSong, writeTranspose, type SongModel } from '../core/song';
import {
  applyTextsize,
  loadRenderSettings,
  mergeRenderSettings,
  saveRenderSettings,
  type DeviceSettings,
  type RenderSettings,
} from '../core/settings';
import {
  SETTINGS_PATH,
  SONGS_DIR,
  dirname,
  fileNameFromTitle,
  newSongTemplate,
  scanLibrary,
  summarizeChordPro,
  type LibraryFS,
  type SongEntry,
} from '../core/library';
import { fsAccessSupported, pickLibrary, rememberedLibrary, reopenLibrary } from '../core/fsAccess';
import { HttpLibrary, devLibraryInfo } from '../core/httpLibrary';
import { isNative, openNativeLibrary, rememberedFolder, requestStorage, storageStatus } from '../core/nativeLibrary';
import { newSetFile, noteAsChordPro, scanSets, serializeSet, sortSets, type Setlist } from '../core/setlist';
import { DisplaySettings } from './DisplaySettings';
import { SetsPanel } from './SetsPanel';
import { ConverterView } from './ConverterView';
import { PdfView } from '../render/PdfView';
import {
  FULL_PAGE,
  cropForPage,
  cropZoomPercent,
  normalizeCrop,
  parsePdfMeta,
  pdfMetaPath,
  serializePdfMeta,
  withCrop,
  zoomCrop,
  type Crop,
  type PdfMeta,
} from '../core/pdfMeta';
import type { CropScope } from '../render/PdfView';
import { LibraryPanel, compareSongs, type SortKey } from './LibraryPanel';
import { SongPages, hasLayout } from '../render/SongPages';
import { CheatSheet } from './CheatSheet';
import { StageControls } from './StageControls';
import { onStageKey, setStageActive } from '../core/stage';
import {
  EMPTY_INK,
  INK_WIDTH,
  inkPath,
  newStrokeId,
  parseInk,
  serializeInk,
  simplify,
  strokePath,
  type InkDoc,
  type InkTool,
} from '../core/ink';
import {
  clampFontScale,
  deviceName,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  loadDeviceSettings,
  loadLocalDeviceSettings,
  relinkSongZoom,
  saveDeviceSettings,
  songFontScale,
  zoomFactorFor,
} from '../core/deviceSettings';
import type { DirectiveHelp } from './directives';
import { EditBar } from './EditBar';
import './app.css';

interface SampleEntry {
  file: string;
  title: string;
}

const MM_TO_PX = 96 / 25.4;

/** Position à la fermeture de l'appli, pour la rouvrir au même endroit (stockage de l'appareil). */
interface Resume {
  path?: string;
  playing?: { file: string; index: number };
  page: number;
}
const RESUME_KEY = 'mysongbook.resume';
function loadResume(): Resume | null {
  try {
    const r = JSON.parse(localStorage.getItem(RESUME_KEY) ?? 'null') as Resume | null;
    if (!r || typeof r !== 'object') return null;
    const playing =
      r.playing && typeof r.playing.file === 'string' && Number.isInteger(r.playing.index) ? r.playing : undefined;
    return { path: typeof r.path === 'string' ? r.path : undefined, playing, page: Number.isInteger(r.page) && r.page > 0 ? r.page : 0 };
  } catch {
    return null;
  }
}
function saveResume(r: Resume) {
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(r));
  } catch {
    /* stockage indisponible : pas de reprise */
  }
}
/** Agrandissement par défaut de l'interface sur écran tactile (comme --ui-zoom dans app.css). */
const UI_ZOOM_TOUCH = 2.9;
const UI_SCALE_MIN = 0.5;
const UI_SCALE_MAX = 1.3;
/** Marge de page réglable dans le menu, en mm. */
const MARGIN_MIN = 0;
const MARGIN_MAX = 20;
const MARGIN_STEP = 2;
/** Pincement : délai minimal entre deux remises en page de l'aperçu (e-ink), en ms. */
const PINCH_REFRESH = 250;
/** Délai après l'affichage d'un morceau avant de préparer ses voisins dans le set, en ms. */
const PREFETCH_DELAY = 800;
/** Sensibilité du pincement : zoom = (écart des doigts)^k ; à 0,5, écarter les doigts deux fois plus agrandit de 41 %. */
const PINCH_SENSITIVITY = 0.5;
/** Taille maximale proposée par « Ajuster à la page ». */
const FIT_MAX = 2;

export function App() {
  // --- Bibliothèque ---------------------------------------------------------
  const [library, setLibrary] = useState<LibraryFS | null>(null);
  const [entries, setEntries] = useState<SongEntry[]>([]);
  const [remembered, setRemembered] = useState<{ name: string; granted: boolean } | null>(null);
  const [devLib, setDevLib] = useState<{ name: string } | null>(null);
  /** Tablette : accès aux fichiers accordé, et dossier de la bibliothèque. */
  const [nativeAccess, setNativeAccess] = useState<{ granted: boolean; root: string } | null>(null);
  const [nativeFolder, setNativeFolder] = useState(rememberedFolder);
  const [libError, setLibError] = useState<string | null>(null);
  const [samples, setSamples] = useState<SampleEntry[]>([]);

  /** Élément affiché : morceau de la bibliothèque, échantillon, ou note de set. */
  type Current =
    | { kind: 'library' | 'sample'; path: string }
    | { kind: 'note' | 'scratch'; path: string; text: string };
  const [current, setCurrent] = useState<Current | null>(null);
  /**
   * Morceau réellement affiché : `current` change dès qu'on en choisit un autre,
   * mais le précédent reste à l'écran le temps de lire le fichier. Son zoom et sa
   * vue (texte ou PDF) suivent donc celui-ci, sinon l'ancien morceau serait
   * remis en page avec le zoom du nouveau avant de disparaître.
   */
  const [shown, setShown] = useState<Current | null>(null);
  /** Le morceau choisi est-il celui à l'écran ? (pour les mesures de pages, hors rendu) */
  const shownIsCurrent = useRef(false);
  shownIsCurrent.current = shown === current;
  /** Page à rouvrir au démarrage (reprise), jusqu'à ce que le morceau soit mis en page. */
  const resumePage = useRef<number | null>(null);
  const resumeArmed = useRef(false);

  // --- Sets -----------------------------------------------------------------
  const [sets, setSets] = useState<Setlist[]>([]);
  const [showConverter, setShowConverter] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<'songs' | 'sets'>('songs');
  const [openSet, setOpenSet] = useState<string | null>(null);
  /** Set en cours de jeu et position dans le set. */
  const [playing, setPlaying] = useState<{ file: string; index: number } | null>(null);
  /** En reculant d'un morceau, on arrive sur sa dernière page. */
  const wantLastPage = useRef(false);
  const [source, setSource] = useState<string>('');
  const [savedSource, setSavedSource] = useState<string>('');
  const dirty = source !== savedSource;
  const [notice, setNotice] = useState<string | null>(null);

  // --- Rendu ----------------------------------------------------------------
  const [extraTranspose, setExtraTranspose] = useState(0);
  const [settings, setSettings] = useState<RenderSettings>(loadRenderSettings);
  const settingsFromLibrary = useRef(false);
  const [showSettings, setShowSettings] = useState(false);
  const [device, setDevice] = useState(loadLocalDeviceSettings);
  /** Nom de l'appareil pour .mysongbook/device-<nom>.json. */
  const deviceNameRef = useRef(deviceName());
  /** Zoom en cours de pincement (aperçu) ou tout juste appliqué, affiché en mode scène. */
  const [zoomBadge, setZoomBadge] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  /** Taille essayée par « Ajuster à la page » (non enregistrée). */
  const [probeScale, setProbeScale] = useState<number | null>(null);
  const [scale, setScale] = useState(1);
  /** Métadonnées du PDF affiché (.pdf.json) et mode recadrage. */
  const [pdfMeta, setPdfMeta] = useState<PdfMeta>({});
  const [cropping, setCropping] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);

  /**
   * Taille de l'interface sur écran tactile (barre du haut, menu), en part de
   * la taille par défaut ; mémorisée sur l'appareil (stockage du navigateur).
   */
  const touchScreen = useMemo(() => window.matchMedia?.('(pointer: coarse)').matches ?? false, []);
  const [uiScale, setUiScaleState] = useState(() => {
    try {
      const v = Number(localStorage.getItem('mysongbook.uiScale'));
      return v >= UI_SCALE_MIN && v <= UI_SCALE_MAX ? v : 1;
    } catch {
      return 1;
    }
  });
  const setUiScale = (v: number) => {
    const next = Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, Math.round(v * 10) / 10));
    setUiScaleState(next);
    try {
      localStorage.setItem('mysongbook.uiScale', String(next));
    } catch {
      /* stockage indisponible : réglage pour cette session */
    }
  };
  useEffect(() => {
    if (touchScreen) document.documentElement.style.setProperty('--ui-zoom', String(UI_ZOOM_TOUCH * uiScale));
  }, [touchScreen, uiScale]);
  /** Zoom au clavier en mode scène (défini plus bas, avec le zoom). */
  const stageZoomKeyRef = useRef<(dir: 1 | -1 | 0) => void>(() => {});
  const workspaceRef = useRef<HTMLDivElement>(null);

  // --- Édition --------------------------------------------------------------
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  /** Tablette : l'éditeur montre le texte ou l'aperçu, en pleine largeur (pas d'écran partagé). */
  const [editTab, setEditTab] = useState<'text' | 'preview'>('text');
  useEffect(() => {
    if (mode === 'edit') setEditTab('text');
  }, [mode]);
  const [editorWidth, setEditorWidth] = useState(50); // en % de la zone de travail
  const lastGood = useRef<SongModel | null>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const [showHelp, setShowHelp] = useState(false);
  /** Mode scène : page seule en plein écran ; commandes affichées par un tap au centre. */
  // Sur la tablette, toujours en mode scène ; le menu ☰ affiche les barres par-dessus la page.
  const [stage, setStage] = useState(isNative);
  const [menu, setMenu] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const [stageControls, setStageControls] = useState(false);
  /** Position du curseur à rétablir après une insertion. */
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const ta = editorRef.current;
    if (pendingCaret.current === null || !ta) return;
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    ta.focus();
    ta.setSelectionRange(caret, caret);
  }, [source]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((n) => (n === msg ? null : n)), 3000);
  };

  // --- Démarrage ------------------------------------------------------------
  useEffect(() => {
    fetch(`${import.meta.env.BASE_URL}samples/index.json`)
      .then((r) => r.json())
      .then((list: SampleEntry[]) => {
        setSamples(list);
        setCurrent((c) => c ?? (list.length > 0 ? { kind: 'sample', path: list[0].file } : null));
      });
    devLibraryInfo().then(setDevLib);
    if (isNative) checkNative(true);
    rememberedLibrary().then(async (r) => {
      setRemembered(r);
      if (r?.granted) {
        const lib = await reopenLibrary();
        if (lib) openLibrary(lib);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async (lib: LibraryFS) => {
    try {
      setEntries(await scanLibrary(lib));
      setSets(await scanSets(lib));
      setLibError(null);
    } catch (e) {
      setLibError((e as Error).message);
    }
  }, []);

  // Retour au premier plan : l'outil de synchro (Autosync, Google Drive) a pu
  // changer des fichiers. On relit la liste, les réglages partagés et le morceau
  // affiché, sauf s'il a des modifications non enregistrées.
  const resyncRef = useRef<() => Promise<void>>(async () => {});
  resyncRef.current = async () => {
    if (!library) return;
    await refresh(library);
    try {
      if (await library.exists(SETTINGS_PATH)) {
        const shared = mergeRenderSettings(JSON.parse(await library.readText(SETTINGS_PATH)));
        if (JSON.stringify(shared) !== JSON.stringify(settings)) setSettings(shared);
      }
    } catch {
      /* réglages illisibles : on garde ceux en cours */
    }
    if (current?.kind !== 'library') return;
    // Annotations modifiées sur un autre appareil (sauf enregistrement en attente ici).
    if (inkSaveTimer.current === undefined) {
      const inkFile = inkPath(current.path);
      const text = (await library.exists(inkFile)) ? await library.readText(inkFile).catch(() => '') : '';
      const fresh = parseInk(text);
      if (serializeInk(fresh) !== serializeInk(inkRef.current)) {
        inkUndo.current = [];
        setInk(fresh);
      }
    }
    if (/\.pdf$/i.test(current.path)) {
      const metaPath = pdfMetaPath(current.path);
      const text = (await library.exists(metaPath)) ? await library.readText(metaPath).catch(() => '') : '';
      const meta = parsePdfMeta(text);
      if (JSON.stringify(meta) !== JSON.stringify(pdfMeta)) setPdfMeta(meta);
      return;
    }
    const text = await library.readText(current.path).catch(() => null);
    if (text === null || text === savedSource) return;
    if (source === savedSource) {
      setSource(text);
      setSavedSource(text);
      flash('Morceau mis à jour depuis la synchro.');
    } else {
      flash('Ce morceau a changé ailleurs ; vos modifications ne sont pas encore enregistrées.');
    }
  };
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') resyncRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const openLibrary = async (lib: LibraryFS) => {
    setLibrary(lib);
    setLibError(null);
    // Réglages de rendu partagés entre appareils.
    try {
      if (await lib.exists(SETTINGS_PATH)) {
        settingsFromLibrary.current = false;
        setSettings(mergeRenderSettings(JSON.parse(await lib.readText(SETTINGS_PATH))));
      }
    } catch {
      flash('Réglages de la bibliothèque illisibles : réglages locaux conservés.');
    }
    settingsFromLibrary.current = true;
    // Réglages propres à cet appareil (zoom du texte).
    const own = await loadDeviceSettings(lib, await deviceNameRef.current);
    if (own) setDevice(own);
    const list = await scanLibrary(lib).catch((e) => {
      setLibError((e as Error).message);
      return [] as SongEntry[];
    });
    setEntries(list);
    const setList = await scanSets(lib).catch(() => [] as Setlist[]);
    setSets(setList);
    // Reprise là où l'appli s'était arrêtée : set en cours, morceau, page.
    const saved = loadResume();
    const set = saved?.playing && setList.find((x) => x.file === saved.playing!.file);
    const item = set ? set.items[saved!.playing!.index] : undefined;
    if (saved && set && item) {
      resumePage.current = saved.page;
      setPlaying({ file: set.file, index: saved.playing!.index });
      if (item.kind === 'note') setCurrent({ kind: 'note', path: `${set.file}#${saved.playing!.index}`, text: item.text });
      else if (list.some((e) => e.path === SONGS_DIR + item.path)) setCurrent({ kind: 'library', path: SONGS_DIR + item.path });
      else setCurrent({ kind: 'note', path: `${set.file}#${saved.playing!.index}`, text: `Morceau introuvable
${item.path}` });
      setSidebarTab('sets');
      return;
    }
    if (saved?.path && list.some((e) => e.path === saved.path)) {
      resumePage.current = saved.page;
      setCurrent({ kind: 'library', path: saved.path });
      return;
    }
    const first = [...list].sort((a, b) => a.title.localeCompare(b.title, 'fr'))[0];
    if (first) setCurrent({ kind: 'library', path: first.path });
  };

  // --- Tablette : dossier local ------------------------------------------------
  const openNative = async (folder: string) => {
    try {
      await openLibrary(await openNativeLibrary(folder));
    } catch (e) {
      setLibError((e as Error).message);
    }
  };

  /** Relit l'autorisation d'accès aux fichiers ; au démarrage, ouvre le dernier dossier. */
  const checkNative = async (open: boolean) => {
    const status = await storageStatus();
    setNativeAccess(status);
    if (status.granted && open) await openNative(rememberedFolder());
  };

  // Retour des réglages système après avoir accordé l'accès.
  useEffect(() => {
    if (!isNative) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !library) checkNative(nativeAccess?.granted === false);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });

  const choose = async (how: 'pick' | 'reopen' | 'dev') => {
    try {
      const lib = how === 'pick' ? await pickLibrary() : how === 'reopen' ? await reopenLibrary() : new HttpLibrary(devLib?.name ?? 'test');
      if (lib) await openLibrary(lib);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setLibError((e as Error).message);
    }
  };

  const closeLibrary = async () => {
    await saveIfNeeded();
    setLibrary(null);
    setEntries([]);
    setSets([]);
    setPlaying(null);
    setOpenSet(null);
    settingsFromLibrary.current = false;
    setCurrent(samples.length ? { kind: 'sample', path: samples[0].file } : null);
  };

  // Les réglages sont écrits dans la bibliothèque (et gardés localement en secours).
  useEffect(() => {
    saveRenderSettings(settings);
    if (!library || !settingsFromLibrary.current) return;
    const t = window.setTimeout(() => {
      library.writeText(SETTINGS_PATH, JSON.stringify(settings, null, 2)).catch(() => flash('Écriture des réglages impossible.'));
    }, 600);
    return () => window.clearTimeout(t);
  }, [settings, library]);

  // --- Chargement d'un morceau ----------------------------------------------
  const currentEntry = current?.kind === 'library' ? entries.find((e) => e.path === current.path) : undefined;

  useEffect(() => {
    if (!current) return;
    let cancelled = false;
    const load = async (): Promise<string> => {
      if (current.kind === 'note') return noteAsChordPro(current.text);
      if (current.kind === 'scratch') return current.text;
      if (current.kind === 'sample') {
        const text = await (await fetch(`${import.meta.env.BASE_URL}samples/${current.path}`)).text();
        // Images des échantillons : « /samples/… » est relatif au site, qui peut être dans un sous-dossier.
        return text.split('{image: /samples/').join(`{image: ${import.meta.env.BASE_URL}samples/`);
      }
      if (!library) return '';
      if (/\.pdf$/i.test(current.path)) {
        const metaPath = pdfMetaPath(current.path);
        const meta = (await library.exists(metaPath)) ? parsePdfMeta(await library.readText(metaPath)) : {};
        if (!cancelled) setPdfMeta(meta);
        return '';
      }
      return library.readText(current.path);
    };
    setCropping(false);
    load()
      .then((t) => {
        if (cancelled) return;
        setSource(t);
        setSavedSource(t);
        setExtraTranspose(0);
        setShown(current);
        // Retour au morceau précédent : directement sur sa dernière page (ramenée au
        // nombre de pages réel dès la mise en page, avant l'affichage).
        setPage(resumePage.current ?? (wantLastPage.current ? Number.MAX_SAFE_INTEGER : 0));
        if (resumePage.current !== null) {
          resumeArmed.current = true;
          window.setTimeout(() => (resumePage.current = null), 3000);
        }
        lastGood.current = null;
        setMode((m) => (current.kind === 'note' ? 'read' : m));
      })
      .catch((e) => !cancelled && setLibError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [current, library]);

  // --- Enregistrement -------------------------------------------------------
  const writeCurrent = async (text: string) => {
    if (!library || current?.kind !== 'library') return false;
    await library.writeText(current.path, text);
    setSavedSource(text);
    setEntries((list) => list.map((e) => (e.path === current.path ? summarizeChordPro(e.path, text) : e)));
    return true;
  };

  const save = async () => {
    try {
      if (await writeCurrent(source)) {
        flash('Enregistré.');
        return;
      }
    } catch (e) {
      flash(`Échec de l'enregistrement : ${(e as Error).message}`);
      return;
    }
    // Échantillon : pas de fichier d'origine, on télécharge une copie.
    const blob = new Blob([source], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = current?.path ?? 'morceau.cho';
    a.click();
    URL.revokeObjectURL(a.href);
    setSavedSource(source);
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  /** En changeant de morceau, les modifications sont enregistrées automatiquement. */
  const saveIfNeeded = async () => {
    if (dirty && library && current?.kind === 'library') {
      try {
        await writeCurrent(source);
      } catch (e) {
        flash(`Échec de l'enregistrement : ${(e as Error).message}`);
      }
    }
  };

  const select = async (target: { kind: 'library' | 'sample'; path: string }) => {
    setPlaying(null);
    if (target.path === current?.path && current.kind === target.kind) return;
    await saveIfNeeded();
    wantLastPage.current = false;
    setCurrent(target);
  };

  /** Fin du recadrage d'un PDF : le cadre est écrit dans le .pdf.json voisin. */
  const saveCrop = async (crop: Crop, scope: CropScope, notify = true) => {
    if (!library || current?.kind !== 'library') return;
    const meta = withCrop(pdfMeta, crop, scope === 'all' ? 'all' : page);
    setPdfMeta(meta);
    try {
      await library.writeText(pdfMetaPath(current.path), serializePdfMeta(meta));
      if (notify) flash('Recadrage enregistré.');
    } catch (e) {
      flash(`Échec de l'enregistrement : ${(e as Error).message}`);
    }
  };
  const finishCrop = async (crop: Crop | null, scope: CropScope) => {
    setCropping(false);
    if (crop) await saveCrop(crop, scope);
  };

  /** Résultat du convertisseur : nouveau fichier, ou brouillon à télécharger sans bibliothèque. */
  const createFromConverter = async (folder: string, title: string, chordpro: string) => {
    setShowConverter(false);
    setPlaying(null);
    if (library) {
      await createSong(folder, title, chordpro);
    } else {
      await saveIfNeeded();
      setCurrent({ kind: 'scratch', path: fileNameFromTitle(title), text: chordpro });
      setMode('edit');
    }
  };

  // --- Sets : fichiers ------------------------------------------------------
  const saveSet = async (set: Setlist) => {
    if (!library) return;
    setSets((list) => sortSets(list.map((s) => (s.file === set.file ? set : s))));
    try {
      await library.writeText(set.file, serializeSet(set));
    } catch (e) {
      flash(`Enregistrement du set impossible : ${(e as Error).message}`);
    }
  };

  const createSet = async (title: string, date?: string, items: Setlist['items'] = []) => {
    if (!library) return;
    const set: Setlist = { file: await newSetFile(library, title, date), title, date, pinned: false, items };
    try {
      await library.writeText(set.file, serializeSet(set));
      setSets((list) => sortSets([...list, set]));
      setOpenSet(set.file);
    } catch (e) {
      flash(`Création du set impossible : ${(e as Error).message}`);
    }
  };

  const deleteSet = async (set: Setlist) => {
    if (!library) return;
    try {
      await library.remove(set.file);
      setSets((list) => list.filter((s) => s.file !== set.file));
      setOpenSet(null);
      if (playing?.file === set.file) setPlaying(null);
    } catch (e) {
      flash(`Suppression impossible : ${(e as Error).message}`);
    }
  };

  // --- Sets : lecture -------------------------------------------------------
  const playItem = async (set: Setlist, index: number, edge: 'first' | 'last' = 'first') => {
    const item = set.items[index];
    if (!item) return;
    await saveIfNeeded();
    setPlaying({ file: set.file, index });
    wantLastPage.current = edge === 'last';
    if (item.kind === 'note') {
      setCurrent({ kind: 'note', path: `${set.file}#${index}`, text: item.text });
    } else {
      const path = SONGS_DIR + item.path;
      if (entries.some((e) => e.path === path)) setCurrent({ kind: 'library', path });
      else setCurrent({ kind: 'note', path: `${set.file}#${index}`, text: `Morceau introuvable\n${item.path}` });
    }
  };

  const playingSet = playing ? sets.find((s) => s.file === playing.file) : undefined;

  // Hors set, un morceau de la bibliothèque a pour voisins ceux de son dossier, dans
  // l'ordre de la liste : taper à droite ou à gauche passe de l'un à l'autre.
  const [libSort, setLibSort] = useState<SortKey>('title');
  const folderNav = useMemo(() => {
    if (playing || current?.kind !== 'library') return null;
    const entry = entries.find((e) => e.path === current.path);
    if (!entry) return null;
    const list = entries.filter((e) => e.folder === entry.folder).sort(compareSongs(libSort));
    const i = list.findIndex((e) => e.path === entry.path);
    return { prev: list[i - 1] as SongEntry | undefined, next: list[i + 1] as SongEntry | undefined };
  }, [playing, current, entries, libSort]);
  const titleOf = (item: Setlist['items'][number] | undefined): string => {
    if (!item) return '';
    if (item.kind === 'note') return item.text.split('\n')[0];
    return entries.find((e) => e.path === SONGS_DIR + item.path)?.title ?? item.path;
  };

  /** Écrit la transposition courante dans le fichier ({transpose:}). */
  const keepTranspose = async () => {
    if (!song) return;
    const text = writeTranspose(source, song.totalTranspose);
    setSource(text);
    setExtraTranspose(0);
    try {
      if (await writeCurrent(text)) flash('Transposition enregistrée dans le fichier.');
    } catch (e) {
      flash(`Échec de l'enregistrement : ${(e as Error).message}`);
    }
  };

  const createSong = async (folder: string, title: string, content?: string) => {
    if (!library) return;
    const dir = `${SONGS_DIR}${folder ? `${folder}/` : ''}`;
    let name = fileNameFromTitle(title);
    for (let i = 2; await library.exists(dir + name); i++) name = fileNameFromTitle(`${title} (${i})`);
    const path = dir + name;
    try {
      await saveIfNeeded();
      await library.writeText(path, content ?? newSongTemplate(title));
      await refresh(library);
      setCurrent({ kind: 'library', path });
      setMode('edit');
    } catch (e) {
      flash(`Création impossible : ${(e as Error).message}`);
    }
  };

  // --- Analyse et rendu -----------------------------------------------------
  // Le rendu suit la frappe sans la ralentir. Un morceau tout juste chargé (texte égal
  // au fichier) est rendu sans délai : différé, l'ancien resterait affiché un instant
  // avec le zoom et la page du nouveau.
  const deferredSource = useDeferredValue(source);
  const renderSource = source === savedSource ? source : deferredSource;
  const parsed = useMemo<{ song: SongModel | null; error: string | null }>(() => {
    if (!renderSource) return { song: null, error: null };
    try {
      const s = parseSong(renderSource, extraTranspose);
      lastGood.current = s;
      return { song: s, error: null };
    } catch (e) {
      // Pendant la frappe le texte peut être momentanément invalide : on garde le dernier rendu correct.
      return { song: lastGood.current, error: (e as Error).message };
    }
  }, [renderSource, extraTranspose]);
  const song = parsed.song;

  // Images : chemin relatif au morceau, puis au dossier images/, puis à la racine.
  const imageUrls = useRef(new Map<string, string>());
  const [imageMap, setImageMap] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!song || !library || current?.kind !== 'library') return;
    const srcs = song.blocks.flatMap((b) => (b.kind === 'image' ? [b.src] : []));
    const toResolve = srcs.filter((s) => !/^(\/|https?:|data:|blob:)/.test(s));
    if (toResolve.length === 0) return;
    const songDir = dirname(current.path);
    let cancelled = false;
    (async () => {
      const result: Record<string, string> = {};
      for (const src of toResolve) {
        const candidates = [`${songDir}/${src}`, `images/${src}`, src];
        let url = '';
        for (const c of candidates) {
          const cached = imageUrls.current.get(c);
          if (cached) {
            url = cached;
            break;
          }
          if (await library.exists(c)) {
            url = URL.createObjectURL(await library.readBlob(c));
            imageUrls.current.set(c, url);
            break;
          }
        }
        result[src] = url || `missing:${src}`;
      }
      if (!cancelled) setImageMap((m) => ({ ...m, ...result }));
    })();
    return () => {
      cancelled = true;
    };
  }, [song, library, current]);

  const renderSong = useMemo<SongModel | null>(() => {
    if (!song) return null;
    if (!library || current?.kind !== 'library') return song;
    return {
      ...song,
      blocks: song.blocks.map((b) => (b.kind === 'image' && imageMap[b.src] ? { ...b, src: imageMap[b.src] } : b)),
    };
  }, [song, imageMap, library, current]);

  // Le fichier peut imposer sa taille de police.
  const effectiveSettings = useMemo<RenderSettings>(
    () => (song ? { ...applyTextsize(settings, song.meta.textsize, song.meta.textscale) } : settings),
    [song, settings],
  );

  // Échelle d'affichage : la page A4 tient dans la zone visible.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const compute = () => {
      const pw = device.pageWidth * MM_TO_PX;
      const ph = device.pageHeight * MM_TO_PX;
      const margin = stage ? 0 : 24;
      const s = Math.min((el.clientWidth - margin) / pw, (el.clientHeight - margin) / ph);
      setScale(Math.max(0.2, s));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [device, stage]);

  const pageRef = useRef(page);
  // Position enregistrée pour la reprise : seulement une fois la bibliothèque ouverte
  // et le morceau à reprendre chargé (sinon l'écran de démarrage l'écraserait).
  useEffect(() => {
    if (!library || !current || resumePage.current !== null) return;
    if (playing) saveResume({ playing, path: current.kind === 'library' ? current.path : undefined, page });
    else if (current.kind === 'library') saveResume({ path: current.path, page });
  }, [library, current, playing, page]);
  pageRef.current = page;
  const setNavRef = useRef<{ set?: Setlist; index: number }>({ index: 0 });
  setNavRef.current = { set: playingSet, index: playing?.index ?? 0 };
  const folderNavRef = useRef(folderNav);
  folderNavRef.current = folderNav;
  /** Morceau voisin dans le dossier (hors set) : sur sa première page, ou sa dernière en revenant. */
  const openInFolder = async (path: string, edge: 'first' | 'last') => {
    await saveIfNeeded();
    wantLastPage.current = edge === 'last';
    setCurrent({ kind: 'library', path });
  };
  const openInFolderRef = useRef(openInFolder);
  openInFolderRef.current = openInFolder;
  const playItemRef = useRef(playItem);
  playItemRef.current = playItem;

  const next = useCallback(() => {
    wantLastPage.current = false;
    if (pageRef.current < pageCount - 1) return setPage(pageRef.current + 1);
    const { set, index } = setNavRef.current;
    if (set) {
      if (index < set.items.length - 1) playItemRef.current(set, index + 1, 'first');
      return;
    }
    const f = folderNavRef.current;
    if (f?.next) openInFolderRef.current(f.next.path, 'first');
  }, [pageCount]);
  const prev = useCallback(() => {
    wantLastPage.current = false;
    if (pageRef.current > 0) return setPage(pageRef.current - 1);
    const { set, index } = setNavRef.current;
    if (set) {
      if (index > 0) playItemRef.current(set, index - 1, 'last');
      return;
    }
    const f = folderNavRef.current;
    if (f?.prev) openInFolderRef.current(f.prev.path, 'last');
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
        return;
      }
      if (e.key === 'F1') {
        e.preventDefault();
        setShowHelp((h) => !h);
        return;
      }
      // Mode scène : Ctrl + / Ctrl − / Ctrl 0 zooment le morceau, pas Chrome.
      if (stageRef.current && (e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) {
        e.preventDefault();
        stageZoomKeyRef.current(e.key === '0' ? 0 : e.key === '-' || e.key === '_' ? -1 : 1);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && /^(TEXTAREA|INPUT|SELECT)$/.test(target.tagName)) return;
      if (e.key === 'Escape' && stageRef.current) {
        e.preventDefault();
        leaveStage();
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        next();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        prev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, prev]);

  // Avertit avant de quitter la page avec des modifications non enregistrées.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  /** Insère une directive au curseur ; la sélection éventuelle prend la place de « § ». */
  const insertDirective = (d: DirectiveHelp) => {
    const ta = editorRef.current;
    const start = ta ? ta.selectionStart : source.length;
    const end = ta ? ta.selectionEnd : source.length;
    const selected = source.slice(start, end);
    let text = d.snippet;
    const marker = text.indexOf('§');
    text = text.replace('§', selected);
    let prefix = '';
    let suffix = '';
    if (d.ownLine) {
      if (start > 0 && source[start - 1] !== '\n') prefix = '\n';
      if (end < source.length && source[end] !== '\n') suffix = '\n';
    }
    setSource(source.slice(0, start) + prefix + text + suffix + source.slice(end));
    pendingCaret.current = start + prefix.length + (marker >= 0 ? marker + selected.length : text.length);
  };

  /**
   * Ctrl + Maj + / commente les lignes sélectionnées (« # » devant, jamais
   * affichées), Ctrl + : les décommente. Sur un clavier AZERTY, c'est la même
   * touche, avec ou sans Maj. Les lignes vides ne sont pas touchées (elles
   * séparent les paragraphes).
   */
  const onEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    // Touche « : / » de l'AZERTY (code Period) ou « / » du QWERTY (code Slash), quel
    // que soit le caractère que le navigateur annonce avec Ctrl enfoncé.
    const slashKey = e.code === 'Period' || e.code === 'Slash' || e.code === 'NumpadDivide';
    const comment = e.shiftKey && (e.key === '/' || e.key === '?' || slashKey);
    const uncomment = !e.shiftKey && (e.key === ':' || e.code === 'Period');
    if (!comment && !uncomment) return;
    e.preventDefault();
    const ta = e.currentTarget;
    const text = ta.value;
    let { selectionStart: start, selectionEnd: end } = ta;
    // Sélection qui finit en début de ligne : cette ligne n'en fait pas partie.
    if (end > start && text[end - 1] === '\n') end--;
    const from = text.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = text.indexOf('\n', end);
    const to = lineEnd < 0 ? text.length : lineEnd;
    const lines = text.slice(from, to).split('\n');
    const changed = lines
      .map((l) => (!l.trim() ? l : comment ? `# ${l}` : l.replace(/^(\s*)# ?/, '$1')))
      .join('\n');
    if (changed === text.slice(from, to)) return;
    ta.focus();
    ta.setSelectionRange(from, to);
    // execCommand garde l'annulation (Ctrl + Z) et déclenche onChange ; repli sans elle.
    if (!document.execCommand('insertText', false, changed)) {
      ta.setRangeText(changed, from, to, 'end');
      setSource(ta.value);
    }
    ta.setSelectionRange(from, from + changed.length);
  };

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const ws = workspaceRef.current;
    if (!ws) return;
    const rect = ws.getBoundingClientRect();
    const move = (ev: MouseEvent) => {
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      setEditorWidth(Math.min(80, Math.max(20, pct)));
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const onPageCount = useCallback((n: number, measuredScale?: number) => {
    if (measuredScale !== undefined) {
      lastMeasure.current = { n, scale: measuredScale };
      const f = fit.current;
      if (f && Math.abs(f.probe - measuredScale) < 1e-6) {
        fitMeasuredRef.current(n);
        return;
      }
    }
    setPageCount(n);
    const resume = resumePage.current;
    // Seulement une fois le morceau à reprendre chargé (pas l'écran précédent, encore mesuré).
    if (resume !== null && resumeArmed.current) {
      // Page reprise au démarrage : gardée le temps que la mise en page se stabilise (polices).
      if (n > resume) resumePage.current = null;
      setPage(Math.min(resume, Math.max(0, n - 1)));
      return;
    }
    // « Dernière page » ne vaut que pour le morceau demandé : l'ancien, encore à l'écran
    // et parfois remesuré pendant le chargement, ne doit pas sauter à sa dernière page.
    const last = wantLastPage.current && shownIsCurrent.current;
    setPage((p) => (last ? Math.max(0, n - 1) : Math.min(p, Math.max(0, n - 1))));
  }, []);

  const onViewportClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (cropping || Date.now() < pinch.current.quietUntil) return;
    // Menu ouvert : un tap sur la page le referme, sans tourner la page.
    if (menu) return setMenu(false);
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    if (x < 0.33) prev();
    else if (x > 0.67) next();
    else if (stage) setStageControls((c) => !c);
  };

  // --- Annotations : état et enregistrement --------------------------------------
  const [ink, setInk] = useState<InkDoc>(EMPTY_INK);
  const inkRef = useRef(ink);
  inkRef.current = ink;
  const inkUndo = useRef<InkDoc[]>([]);
  const inkFile = useRef<string | null>(null);
  const inkSaveTimer = useRef<number>();
  const [inkTool, setInkToolState] = useState<InkTool | 'eraser'>(() => {
    try {
      const t = localStorage.getItem('mysongbook.inkTool');
      return t === 'highlighter' || t === 'eraser' ? t : 'pen';
    } catch {
      return 'pen';
    }
  });
  const setInkTool = (t: InkTool | 'eraser') => {
    setInkToolState(t);
    try {
      localStorage.setItem('mysongbook.inkTool', t);
    } catch {
      /* préférence facultative */
    }
  };
  const inkGesture = useRef<{
    pointer: number;
    eraser: boolean;
    tool: InkTool;
    livePx: number;
    points: [number, number][];
    erased: boolean;
  } | null>(null);
  const [liveInk, setLiveInk] = useState<{ d: string; width: number; tool: InkTool } | null>(null);

  // Annotations du morceau ouvert, dans le fichier voisin (.ink.json).
  useEffect(() => {
    inkUndo.current = [];
    inkFile.current = null;
    setInk(EMPTY_INK);
    if (!library || current?.kind !== 'library') return;
    const path = inkPath(current.path);
    inkFile.current = path;
    let alive = true;
    library
      .exists(path)
      .then((exists) => (exists ? library.readText(path) : ''))
      .then((text) => alive && setInk(parseInk(text)))
      .catch(() => alive && flash('Annotations illisibles.'));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, library]);

  /** Enregistrement différé ; un morceau sans trait n'a plus de fichier d'annotations. */
  const scheduleInkSave = (doc: InkDoc) => {
    const lib = library;
    const path = inkFile.current;
    if (!lib || !path) return;
    window.clearTimeout(inkSaveTimer.current);
    inkSaveTimer.current = window.setTimeout(async () => {
      inkSaveTimer.current = undefined;
      const text = serializeInk(doc);
      try {
        if (text) await lib.writeText(path, text);
        else if (await lib.exists(path)) await lib.remove(path);
      } catch {
        flash('Annotations non enregistrées.');
      }
    }, 800);
  };
  const changeInk = (next: InkDoc) => {
    inkUndo.current = [...inkUndo.current.slice(-49), inkRef.current];
    inkRef.current = next;
    setInk(next);
    scheduleInkSave(next);
  };
  const undoInk = () => {
    const prev = inkUndo.current.pop();
    if (!prev) return;
    inkRef.current = prev;
    setInk(prev);
    scheduleInkSave(prev);
  };
  /** PDF : la page affichée seulement ; morceau ChordPro : tout le morceau. */
  const clearInk = () => {
    const keep = isPdf ? ink.strokes.filter((s) => s.anchor.page !== page + 1) : [];
    if (keep.length !== ink.strokes.length) changeInk({ strokes: keep });
  };

  // --- Mode scène -------------------------------------------------------------
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const enterStage = () => {
    setMode('read');
    setCropping(false);
    setStageControls(false);
    setStage(true);
    setStageActive(true);
  };
  const leaveStage = () => {
    setStage(false);
    setStageControls(false);
    setMenu(false);
    setStageActive(false);
  };
  useEffect(() => {
    if (isNative) setStageActive(true);
  }, []);
  // Le menu se place sous la barre du haut, dont la hauteur dépend de la largeur.
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el || !menu) return;
    const ro = new ResizeObserver(() => setToolbarHeight(el.getBoundingClientRect().height));
    ro.observe(el);
    return () => ro.disconnect();
  }, [menu]);
  // Tablette : volume bas = page suivante, volume haut = page précédente, retour = commandes puis sortie.
  const stageKeyRef = useRef<(key: string) => void>(() => {});
  stageKeyRef.current = (key) => {
    if (key === 'volumeDown') next();
    else if (key === 'volumeUp') prev();
    else if (key === 'back') {
      // Sur scène, le bouton retour ne fait jamais quitter l'appli par erreur.
      if (menu) setMenu(false);
      else if (stageControls) setStageControls(false);
      else if (!isNative) leaveStage();
    }
  };
  useEffect(() => onStageKey((key) => stageKeyRef.current(key)), []);
  // Sur PC, sortir du plein écran (Échap géré par le navigateur) quitte aussi la scène.
  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement && stageRef.current) {
        setStage(false);
        setStageControls(false);
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  // --- Zoom du texte, propre à l'appareil (pincement en mode scène) -------------
  const saveDeviceTimer = useRef<number>();
  /**
   * Taille du texte du morceau courant sur cet appareil, enregistrée comme
   * multiplicateur de la taille de l'appareil ; revenir à celle-ci efface l'entrée.
   */
  const setFontScale = (value: number) => {
    const factor = zoomFactorFor(device, value);
    const songZoom = { ...device.songZoom };
    if (factor === null) delete songZoom[zoomKey];
    else songZoom[zoomKey] = factor;
    storeDevice({ ...device, songZoom });
  };
  const storeDevice = (next: DeviceSettings) => {
    setDevice(next);
    window.clearTimeout(saveDeviceTimer.current);
    saveDeviceTimer.current = window.setTimeout(async () => {
      try {
        await saveDeviceSettings(library, await deviceNameRef.current, next);
      } catch {
        flash('Réglage de l’appareil non enregistré dans la bibliothèque.');
      }
    }, 800);
  };
  /** Marge de la page sur cet appareil (enregistrée avec son zoom). */
  const setMargin = (mm: number) => storeDevice({ ...device, margin: Math.min(MARGIN_MAX, Math.max(MARGIN_MIN, mm)) });
  // Morceau renommé ou déplacé hors de l'appli : son zoom suit le nouveau chemin.
  useEffect(() => {
    if (!library) return;
    const relinked = relinkSongZoom(device.songZoom, entries);
    if (relinked) storeDevice({ ...device, songZoom: relinked });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);
  const badgeTimer = useRef<number>();
  const showZoom = (label: string | null, hideAfter?: number) => {
    setZoomBadge(label);
    window.clearTimeout(badgeTimer.current);
    if (hideAfter) badgeTimer.current = window.setTimeout(() => setZoomBadge(null), hideAfter);
  };
  const textLabel = (v: number) => `Texte ${Math.round(v * 100)} %`;

  /**
   * « Ajuster à la page » : plus grande taille de texte (au plus 200 %) pour
   * que le morceau tienne sur une page, colonnes automatiques comprises ; sur
   * le moins de pages possible si le morceau impose des sauts ({new_page}).
   * La plus petite taille est mesurée d'abord (nombre de pages visé), puis
   * recherche par dichotomie sur les crans de 5 % : chaque taille essayée est
   * rendue et mesurée avant affichage, et la retenue est enregistrée comme un
   * zoom ordinaire.
   */
  const fit = useRef<{ lo: number; hi: number; probe: number; target: number } | null>(null);
  const lastMeasure = useRef<{ n: number; scale: number } | null>(null);
  const fitValue = (k: number) => Math.round((FONT_SCALE_MIN + k * 0.05) * 100) / 100;
  const fitNext = () => {
    const f = fit.current;
    if (!f) return;
    if (f.hi - f.lo <= 1) {
      fit.current = null;
      const value = fitValue(f.lo);
      setProbeScale(null);
      setFontScale(value);
      setPage(0);
      showZoom(f.target > 1 ? `${textLabel(value)} (${f.target} pages imposées)` : textLabel(value), 1500);
      return;
    }
    f.probe = fitValue(f.lo < 0 ? 0 : Math.floor((f.lo + f.hi) / 2));
    const last = lastMeasure.current;
    if (last && Math.abs(last.scale - f.probe) < 1e-6) fitMeasured(last.n);
    else setProbeScale(f.probe);
  };
  const fitMeasured = (n: number) => {
    const f = fit.current;
    if (!f) return;
    const k = Math.round((f.probe - FONT_SCALE_MIN) / 0.05);
    if (f.lo < 0) f.target = Math.max(1, n);
    if (n <= f.target) f.lo = k;
    else f.hi = k;
    fitNext();
  };
  const fitMeasuredRef = useRef(fitMeasured);
  fitMeasuredRef.current = fitMeasured;
  const fitToPage = () => {
    if (isPdf) {
      setPdfZoom(FULL_PAGE);
      showZoom(pdfLabel(FULL_PAGE), 1200);
      return;
    }
    const top = Math.round((Math.min(FIT_MAX, FONT_SCALE_MAX) - FONT_SCALE_MIN) / 0.05);
    fit.current = { lo: -1, hi: top + 1, probe: NaN, target: 1 };
    fitNext();
  };
  const pdfLabel = (c: Crop) => `Zoom ${cropZoomPercent(c)} %`;

  /**
   * PDF : le zoom est un recadrage, enregistré dans le .pdf.json (donc commun aux
   * appareils) : celui de la page si elle a le sien, sinon celui de toutes les pages.
   */
  const setPdfZoom = (crop: Crop) => saveCrop(normalizeCrop(crop), pdfMeta.pages?.[String(page + 1)] ? 'page' : 'all', false);
  const pdfFrame = () => viewportRef.current?.querySelector('.pdf-frame')?.getBoundingClientRect() ?? null;
  const fraction = (pt: { x: number; y: number }, r: DOMRect) => ({ x: (pt.x - r.left) / r.width, y: (pt.y - r.top) / r.height });

  // Pincement à deux doigts : le morceau est remis en page pendant le geste, au plus
  // toutes les PINCH_REFRESH ms (repaginer ou redessiner le PDF à chaque mouvement
  // serait trop lent sur l'e-ink) ; la valeur n'est enregistrée qu'au lâcher.
  // Texte : taille du morceau. PDF : recadrage autour des doigts, qui suit aussi
  // leur déplacement.
  const pinch = useRef({
    points: new Map<number, { x: number; y: number }>(),
    start: 0,
    from: { x: 0, y: 0 },
    frame: null as DOMRect | null,
    baseScale: 1,
    scale: 1,
    baseCrop: FULL_PAGE,
    crop: FULL_PAGE,
    quietUntil: 0,
    /** Dernier aperçu affiché, et aperçu en attente. */
    shownAt: 0,
    timer: 0,
  });
  const [previewCrop, setPreviewCrop] = useState<Crop | null>(null);
  /** Aperçu du zoom en cours de pincement : tout de suite, ou dès que le délai minimal est passé. */
  const previewPinch = () => {
    const p = pinch.current;
    window.clearTimeout(p.timer);
    const show = () => {
      p.shownAt = Date.now();
      if (p.start <= 0) return;
      if (isPdf) setPreviewCrop(p.crop);
      else setProbeScale(p.scale);
    };
    const wait = p.shownAt + PINCH_REFRESH - Date.now();
    if (wait <= 0) show();
    else p.timer = window.setTimeout(show, wait);
  };
  const pinchGeometry = () => {
    const [a, b] = [...pinch.current.points.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y), center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  // --- Annotations au stylet ---------------------------------------------------
  // Le stylet dessine, le doigt tourne les pages. Sur PC, la souris peut gommer
  // quand la gomme est choisie dans les commandes de scène.
  const onInkDown = (e: React.PointerEvent): boolean => {
    if (!stage || !library || current?.kind !== 'library' || cropping) return false;
    const eraser = inkTool === 'eraser' || (e.buttons & 32) !== 0;
    if (e.pointerType !== 'pen' && !(e.pointerType === 'mouse' && inkTool === 'eraser' && e.button === 0)) return false;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    pinch.current.quietUntil = Date.now() + 600;
    const tool: InkTool = inkTool === 'highlighter' ? 'highlighter' : 'pen';
    // Épaisseur à l'écran pendant le tracé.
    const frame = isPdf ? pdfFrame() : null;
    const livePx = frame
      ? (INK_WIDTH.pdf[tool] / pageCrop.width) * frame.width
      : INK_WIDTH.chordpro[tool] * scale * MM_TO_PX * songScale;
    inkGesture.current = { pointer: e.pointerId, eraser, tool, livePx, points: [[e.clientX, e.clientY]], erased: false };
    if (eraser) eraseAt(e.clientX, e.clientY);
    else setLiveInk({ d: strokePath([[e.clientX, e.clientY]]), width: livePx, tool });
    return true;
  };
  const onInkMove = (e: React.PointerEvent): boolean => {
    const g = inkGesture.current;
    if (!g || g.pointer !== e.pointerId) return false;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    for (const ev of events.length ? events : [e.nativeEvent]) {
      if (g.eraser) eraseAt(ev.clientX, ev.clientY);
      else g.points.push([ev.clientX, ev.clientY]);
    }
    if (!g.eraser) setLiveInk({ d: strokePath(g.points), width: g.livePx, tool: g.tool });
    return true;
  };
  const onInkUp = (e: React.PointerEvent): boolean => {
    const g = inkGesture.current;
    if (!g || g.pointer !== e.pointerId) return false;
    inkGesture.current = null;
    pinch.current.quietUntil = Date.now() + 400;
    setLiveInk(null);
    if (g.eraser) {
      if (g.erased) scheduleInkSave(inkRef.current);
      return true;
    }
    const stroke = anchorStroke(g.points, g.tool);
    if (stroke) changeInk({ strokes: [...inkRef.current.strokes, stroke] });
    return true;
  };

  /** Points écran → trait rattaché : à une ligne de la partition, ou à la page du PDF. */
  const anchorStroke = (pts: [number, number][], tool: InkTool) => {
    if (isPdf) {
      const f = pdfFrame();
      if (!f) return null;
      const c = pageCrop;
      const points = pts.map(([x, y]): [number, number] => [c.left + ((x - f.left) / f.width) * c.width, c.top + ((y - f.top) / f.height) * c.height]);
      return { id: newStrokeId(), anchor: { page: page + 1 }, points: simplify(points, 0.0008), width: INK_WIDTH.pdf[tool], tool };
    }
    // Ligne sous le début du trait, sinon la plus proche verticalement.
    const units = Array.from(viewportRef.current?.querySelectorAll<HTMLElement>('.page .unit[data-source]') ?? []);
    if (units.length === 0) return null;
    const [x0, y0] = pts[0];
    let target = (document.elementFromPoint(x0, y0) as HTMLElement | null)?.closest<HTMLElement>('.page .unit[data-source]') ?? null;
    if (!target) {
      const dist = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        return Math.abs(y0 - Math.min(Math.max(y0, r.top), r.bottom)) + Math.abs(x0 - Math.min(Math.max(x0, r.left), r.right)) / 4;
      };
      target = units.reduce((best, el) => (dist(el) < dist(best) ? el : best));
    }
    const r = target.getBoundingClientRect();
    const k = scale * MM_TO_PX * songScale; // pixels écran par millimètre à 100 %
    const points = pts.map(([x, y]): [number, number] => [(x - r.left) / k, (y - r.top) / k]);
    return { id: newStrokeId(), anchor: { line: Number(target.dataset.source) }, points: simplify(points, 0.3), width: INK_WIDTH.chordpro[tool], tool };
  };

  /** Gomme : retire les traits sous le point (tracés invisibles « ink-hit », plus larges). */
  const eraseAt = (x: number, y: number) => {
    const hits = new Set<string>();
    viewportRef.current?.querySelectorAll<SVGPathElement>('.ink-hit').forEach((el) => {
      const ctm = el.getScreenCTM();
      if (!ctm) return;
      const pt = new DOMPoint(x, y).matrixTransform(ctm.inverse());
      if (el.isPointInStroke(pt) && el.dataset.inkId) hits.add(el.dataset.inkId);
    });
    if (hits.size === 0) return;
    const g = inkGesture.current;
    if (g && !g.erased) {
      g.erased = true;
      inkUndo.current = [...inkUndo.current.slice(-49), inkRef.current];
    }
    const next = { strokes: inkRef.current.strokes.filter((s) => !hits.has(s.id)) };
    inkRef.current = next;
    setInk(next);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (onInkDown(e)) return;
    if (!canZoom || e.pointerType !== 'touch') return;
    const p = pinch.current;
    p.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (p.points.size !== 2) return;
    const g = pinchGeometry();
    p.start = g.distance;
    p.from = g.center;
    if (isPdf) {
      p.frame = pdfFrame();
      if (!p.frame) {
        p.start = 0;
        return;
      }
      p.baseCrop = p.crop = pageCrop;
      showZoom(pdfLabel(pageCrop));
    } else {
      p.baseScale = p.scale = songFontScale(device, zoomKey);
      showZoom(textLabel(p.scale));
    }
    p.shownAt = Date.now();
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (onInkMove(e)) return;
    const p = pinch.current;
    if (!p.points.has(e.pointerId)) return;
    p.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (p.points.size !== 2 || p.start <= 0) return;
    const g = pinchGeometry();
    const ratio = (g.distance / p.start) ** PINCH_SENSITIVITY;
    if (isPdf && p.frame) {
      p.crop = zoomCrop(p.baseCrop, ratio, fraction(p.from, p.frame), fraction(g.center, p.frame));
      showZoom(pdfLabel(p.crop));
      previewPinch();
    } else {
      const value = clampFontScale(p.baseScale * ratio);
      if (value !== p.scale) {
        p.scale = value;
        showZoom(textLabel(value));
        previewPinch();
      }
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (onInkUp(e)) return;
    const p = pinch.current;
    if (!p.points.delete(e.pointerId)) return;
    if (p.start <= 0) return;
    // Fin du geste : le tap qui suit le lâcher ne doit pas tourner la page.
    p.start = 0;
    p.quietUntil = Date.now() + 500;
    window.clearTimeout(p.timer);
    setPreviewCrop(null);
    setProbeScale(null);
    if (isPdf) {
      if (p.crop !== p.baseCrop) setPdfZoom(p.crop);
      showZoom(pdfLabel(p.crop), 1200);
    } else {
      if (p.scale !== songFontScale(device, zoomKey)) setFontScale(p.scale);
      showZoom(textLabel(p.scale), 1200);
    }
  };
  /** Un cran de zoom (boutons des commandes, Ctrl + molette), autour d'un point de la zone affichée. */
  const zoomStep = (dir: 1 | -1, at = { x: 0.5, y: 0.5 }) => {
    if (isPdf) {
      const crop = zoomCrop(pageCrop, dir > 0 ? 1.15 : 1 / 1.15, at, at);
      setPdfZoom(crop);
      showZoom(pdfLabel(crop), 1200);
    } else {
      const value = clampFontScale(songScale + dir * 0.1);
      setFontScale(value);
      showZoom(textLabel(value), 1200);
    }
  };
  /**
   * PC, mode scène : Ctrl + molette (ou pincement du pavé tactile) zoome le
   * morceau, et jamais Chrome (l'interface garderait sa taille). Écouteur
   * natif non passif : React ne permet pas d'annuler la molette.
   */
  const onWheelRef = useRef<(e: WheelEvent) => void>(() => {});
  onWheelRef.current = (e: WheelEvent) => {
    if (!e.ctrlKey || !stage) return;
    e.preventDefault();
    if (!canZoom) return;
    const frame = isPdf ? pdfFrame() : null;
    zoomStep(e.deltaY < 0 ? 1 : -1, frame ? fraction({ x: e.clientX, y: e.clientY }, frame) : undefined);
  };
  useEffect(() => {
    const onWheel = (e: WheelEvent) => onWheelRef.current(e);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);
  /** Ctrl + / Ctrl − : un cran ; Ctrl 0 : taille normale (page entière pour un PDF). */
  stageZoomKeyRef.current = (dir: 1 | -1 | 0) => {
    if (!canZoom) return;
    if (dir !== 0) zoomStep(dir);
    else if (isPdf) fitToPage();
    else {
      setFontScale(device.fontScale);
      showZoom(textLabel(device.fontScale), 1200);
    }
  };

  // Une page tournée referme les commandes ; un morceau choisi referme le menu (sauf pour l'éditer).
  useEffect(() => setStageControls(false), [page, current]);
  useEffect(() => {
    if (mode !== 'edit') setMenu(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const shownEntry = shown?.kind === 'library' ? entries.find((e) => e.path === shown.path) : undefined;
  const isPdf = shownEntry?.kind === 'pdf';
  /** Clé du zoom propre au morceau : chemin dans la bibliothèque, ou échantillon. */
  const zoomKey = shown?.kind === 'library' ? shown.path : shown ? `${shown.kind}:${shown.path}` : '';
  const songScale = probeScale ?? songFontScale(device, zoomKey);
  const songZoomed = zoomKey in device.songZoom;
  const songDevice = useMemo(() => ({ ...device, fontScale: songScale }), [device, songScale]);
  /** Zoom en mode scène : taille du texte d'un morceau ChordPro, recadrage d'un PDF. */
  const canZoom = stage && current?.kind !== 'note';
  const scalerStyle = { transform: `scale(${scale})`, '--hair': `${Math.max(1, 1 / scale)}px` } as React.CSSProperties;
  const savedCrop = useMemo(() => cropForPage(pdfMeta, page), [pdfMeta, page]);
  const pageCrop = previewCrop ?? savedCrop;
  // Annotations du morceau choisi : affichées seulement une fois ce morceau à l'écran.
  const shownInk = shown === current ? ink.strokes : [];
  // Clé de la mise en page : texte, transposition et réglages qui la déterminent.
  const columnsOf = (m: SongModel['meta']) => (m.columns === 1 || m.columns === 2 ? m.columns : undefined);
  const layoutKeyOf = (text: string, transpose: number, st: RenderSettings, dev: DeviceSettings, cols: 1 | 2 | undefined) =>
    JSON.stringify([text, transpose, st, dev, cols ?? 0]);
  const layoutKey = renderSong && probeScale === null
    ? layoutKeyOf(renderSource, extraTranspose, effectiveSettings, songDevice, columnsOf(renderSong.meta))
    : undefined;

  // Set en cours : les morceaux voisins sont mis en page à l'avance, pendant qu'on
  // joue, pour que le changement de morceau n'ait plus qu'à afficher la page.
  const [prefetching, setPrefetching] = useState<{ song: SongModel; settings: RenderSettings; device: DeviceSettings; columns?: 1 | 2; key: string } | null>(null);
  const prefetchDone = useRef<(() => void) | null>(null);
  const onPrefetchMeasured = useCallback(() => prefetchDone.current?.(), []);
  useEffect(() => {
    if (!library || shown !== current || mode === 'edit') return;
    const inSet = playingSet && playing
      ? [playing.index + 1, playing.index - 1]
          .map((i) => playingSet.items[i])
          .flatMap((item) => (item && item.kind !== 'note' ? [SONGS_DIR + item.path] : []))
      : [];
    const inFolder = folderNav ? [folderNav.next?.path, folderNav.prev?.path].filter((p): p is string => !!p) : [];
    const neighbours = (playingSet ? inSet : inFolder).filter((path) => entries.some((e) => e.path === path && e.kind !== 'pdf'));
    if (neighbours.length === 0) return;
    let alive = true;
    const timer = window.setTimeout(async () => {
      for (const path of neighbours) {
        try {
          const text = await library.readText(path);
          if (!alive) return;
          const model = parseSong(text, 0);
          const st = applyTextsize(settings, model.meta.textsize, model.meta.textscale);
          const dev = { ...device, fontScale: songFontScale(device, path) };
          const key = layoutKeyOf(text, 0, st, dev, columnsOf(model.meta));
          if (hasLayout(key)) continue;
          await new Promise<void>((resolve) => {
            prefetchDone.current = resolve;
            setPrefetching({ song: model, settings: st, device: dev, columns: columnsOf(model.meta), key });
          });
        } catch {
          // morceau illisible : il sera mesuré à l'ouverture
        }
        if (!alive) return;
      }
      setPrefetching(null);
    }, PREFETCH_DELAY);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      prefetchDone.current?.();
      prefetchDone.current = null;
      setPrefetching(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, playingSet, playing, folderNav, shown, current, mode, settings, device, entries]);

  const canKeepTranspose = extraTranspose !== 0 && library !== null && current?.kind === 'library';

  return (
    <div
      className={['app', stage && 'stage', stage && menu && 'menu', mode === 'edit' && 'editing'].filter(Boolean).join(' ')}
      style={{ '--toolbar-h': `${toolbarHeight}px` } as React.CSSProperties}
    >
      {stage && (
        <button className="stage-burger" onClick={() => setMenu((m) => !m)} aria-label={menu ? 'Fermer le menu' : 'Menu'}>
          {menu ? '×' : '☰'}
        </button>
      )}
      {showSettings && (
        <aside className="sidebar wide">
          <DisplaySettings settings={settings} onChange={setSettings} onClose={() => setShowSettings(false)} />
        </aside>
      )}
      <aside className="sidebar" hidden={mode === 'edit' || showSettings}>
        {library ? (
          <>
            <div className="sidebar-tabs">
              <button className={sidebarTab === 'songs' ? 'on' : ''} onClick={() => setSidebarTab('songs')}>
                Morceaux
              </button>
              <button className={sidebarTab === 'sets' ? 'on' : ''} onClick={() => setSidebarTab('sets')}>
                Sets
              </button>
            </div>
            {sidebarTab === 'songs' ? (
              <LibraryPanel
                name={library.name}
                entries={entries}
                selected={current?.kind === 'library' && !playing ? current.path : null}
                onSelect={(path) => select({ kind: 'library', path })}
                onCreate={createSong}
                onRefresh={() => refresh(library)}
                onClose={closeLibrary}
                sort={libSort}
                onSort={setLibSort}
              />
            ) : (
              <SetsPanel
                sets={sets}
                entries={entries}
                openFile={openSet}
                onOpen={setOpenSet}
                playing={playing}
                onCreate={(title, date) => createSet(title, date)}
                onChange={saveSet}
                onDuplicate={(s) => createSet(`${s.title} (copie)`, s.date, s.items)}
                onDelete={deleteSet}
                onPlay={(s, i) => playItem(s, i, 'first')}
              />
            )}
          </>
        ) : (
          <>
            <h1>MySongBook</h1>
            <div className="sidebar-title">Bibliothèque</div>
            {isNative ? (
              nativeAccess?.granted ? (
                <form
                  className="native-folder"
                  onSubmit={(e) => {
                    e.preventDefault();
                    openNative(nativeFolder);
                  }}
                >
                  <label>
                    Dossier ({nativeAccess.root}/…)
                    <input value={nativeFolder} onChange={(e) => setNativeFolder(e.target.value)} />
                  </label>
                  <button className="sidebar-button primary" type="submit">
                    Ouvrir
                  </button>
                </form>
              ) : (
                <>
                  <p className="sidebar-note">MySongBook doit pouvoir lire le dossier synchronisé avec Google Drive.</p>
                  <button className="sidebar-button primary" onClick={() => requestStorage()}>
                    Autoriser l’accès aux fichiers…
                  </button>
                </>
              )
            ) : fsAccessSupported ? (
              <button className="sidebar-button primary" onClick={() => choose('pick')}>
                Ouvrir un dossier…
              </button>
            ) : (
              <p className="sidebar-note">Ce navigateur ne sait pas ouvrir un dossier : utiliser Chrome ou Edge.</p>
            )}
            {remembered && (
              <button className="sidebar-button" onClick={() => choose('reopen')}>
                Rouvrir « {remembered.name} »
              </button>
            )}
            {devLib && (
              <button className="sidebar-button" onClick={() => choose('dev')}>
                Bibliothèque de test ({devLib.name})
              </button>
            )}
            <div className="sidebar-title">Échantillons</div>
            <ul className="songlist">
              {samples.map((s) => (
                <li
                  key={s.file}
                  className={current?.kind === 'sample' && s.file === current.path ? 'active' : ''}
                  onClick={() => select({ kind: 'sample', path: s.file })}
                >
                  {s.title}
                </li>
              ))}
            </ul>
          </>
        )}
        <button className="sidebar-button" onClick={() => setShowConverter(true)} title="Coller un texte avec les accords au-dessus des paroles">
          Convertir un texte…
        </button>
        {libError && <div className="sidebar-error">{libError}</div>}
        <button className="sidebar-button" onClick={() => setShowSettings(true)}>
          Réglages d’affichage…
        </button>
        <div className="sidebar-ui-scale" title="Marge autour de la page, sur cet appareil">
          <span>Marges {device.margin} mm</span>
          <button onClick={() => setMargin(device.margin - MARGIN_STEP)} disabled={device.margin <= MARGIN_MIN} aria-label="Réduire les marges">
            −
          </button>
          <button onClick={() => setMargin(device.margin + MARGIN_STEP)} disabled={device.margin >= MARGIN_MAX} aria-label="Agrandir les marges">
            +
          </button>
        </div>
        {touchScreen && (
          <div className="sidebar-ui-scale">
            <span>Interface {Math.round(uiScale * 100)} %</span>
            <button onClick={() => setUiScale(uiScale - 0.1)} disabled={uiScale <= UI_SCALE_MIN} aria-label="Réduire l'interface">
              −
            </button>
            <button onClick={() => setUiScale(uiScale + 0.1)} disabled={uiScale >= UI_SCALE_MAX} aria-label="Agrandir l'interface">
              +
            </button>
          </div>
        )}
      </aside>

      <main className="main">
        <div className="toolbar" ref={toolbarRef}>
          <span className="song-title">
            {song?.meta.title ?? currentEntry?.title ?? '…'}
            {dirty && <span className="dirty" title="Modifications non enregistrées"> ●</span>}
          </span>
          {playingSet && playing && (
            <span className="set-position" title={playingSet.title}>
              {playingSet.title} · {playing.index + 1}/{playingSet.items.length}
              {playing.index < playingSet.items.length - 1 && <> · ensuite : {titleOf(playingSet.items[playing.index + 1])}</>}
              <button className="set-exit" onClick={() => setPlaying(null)} title="Quitter le set">
                ×
              </button>
            </span>
          )}
          {!isPdf && current?.kind !== 'note' && (
            <button className={mode === 'edit' ? 'toggle on' : 'toggle'} onClick={() => setMode((m) => (m === 'edit' ? 'read' : 'edit'))}>
              {mode === 'edit' ? 'Fermer l’éditeur' : 'Éditer'}
            </button>
          )}
          {(mode === 'edit' || dirty) && (
            <button className="toggle" onClick={save} title="Enregistrer (Ctrl+S)" disabled={!dirty && current?.kind === 'library'}>
              {current?.kind === 'library' ? 'Enregistrer' : 'Télécharger'}
            </button>
          )}
          {mode === 'edit' && touchScreen && (
            <button className="toggle" onClick={() => setEditTab((t) => (t === 'text' ? 'preview' : 'text'))}>
              {editTab === 'text' ? 'Aperçu' : 'Texte'}
            </button>
          )}
          {mode === 'edit' && (
            <button className={showHelp ? 'toggle on' : 'toggle'} onClick={() => setShowHelp((h) => !h)} title="Pense-bête des directives (F1)">
              Directives
            </button>
          )}
          {notice && <span className="notice">{notice}</span>}
          <span className="spacer" />
          {isPdf && (
            <>
              {currentEntry?.key && <span>Tonalité {currentEntry.key}</span>}
              <button className={cropping ? 'toggle on' : 'toggle'} onClick={() => setCropping((c) => !c)} title="Choisir la zone de la page à afficher">
                Recadrer
              </button>
            </>
          )}
          {current?.kind !== 'note' && !isPdf && (
          <>
          <span>Tonalité {song?.meta.key ?? '?'}</span>
          <button onClick={() => setExtraTranspose((t) => t - 1)} title="Transposer d'un demi-ton vers le bas">
            ♭
          </button>
          <button onClick={() => setExtraTranspose(0)} title="Revenir à la transposition du fichier">
            {song ? (song.totalTranspose > 0 ? `+${song.totalTranspose}` : song.totalTranspose) : 0}
          </button>
          <button onClick={() => setExtraTranspose((t) => t + 1)} title="Transposer d'un demi-ton vers le haut">
            ♯
          </button>
          {canKeepTranspose && (
            <button className="toggle" onClick={keepTranspose} title="Écrire {transpose:} dans le fichier">
              Garder
            </button>
          )}
          </>
          )}
          <span className="spacer" />
          {!isNative && !stage && (
            <button className="toggle" onClick={enterStage} title="Plein écran, page seule ; tap au centre pour les commandes">
              Scène
            </button>
          )}
          {!isNative && stage && (
            <button className="toggle" onClick={leaveStage} title="Quitter la scène (Échap)">
              Quitter la scène
            </button>
          )}
          <button onClick={prev} disabled={page === 0 && !(playingSet && playing && playing.index > 0)}>
            ◀
          </button>
          <span>
            Page {Math.min(page + 1, pageCount)} / {pageCount}
          </span>
          <button onClick={next} disabled={page >= pageCount - 1 && !(playingSet && playing && playing.index < playingSet.items.length - 1)}>
            ▶
          </button>
        </div>
        {showConverter && (
          <ConverterView
            folders={[...new Set(entries.map((e) => e.folder))].sort((a, b) => a.localeCompare(b, 'fr'))}
            libraryOpen={library !== null}
            onCreate={createFromConverter}
            onClose={() => setShowConverter(false)}
          />
        )}
        <div className="workspace" ref={workspaceRef} hidden={showConverter}>
          {mode === 'edit' && !(touchScreen && editTab === 'preview') && (
            <div className={touchScreen ? 'editor-pane touch' : 'editor-pane'} style={touchScreen ? undefined : { width: `${editorWidth}%` }}>
              {touchScreen && <EditBar source={source} editor={editorRef} />}
              <div className="editor-row">
                <textarea
                  ref={editorRef}
                  className="editor"
                  value={source}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  autoComplete="off"
                  onChange={(e) => setSource(e.target.value)}
                  onKeyDown={onEditorKeyDown}
                />
                {showHelp && <CheatSheet onInsert={insertDirective} onClose={() => setShowHelp(false)} />}
              </div>
              {parsed.error && <div className="editor-error">Syntaxe : {parsed.error}</div>}
            </div>
          )}
          {mode === 'edit' && !touchScreen && <div className="splitter" onMouseDown={startDrag} />}
          <div
            className={mode === 'edit' && touchScreen && editTab === 'text' ? 'viewport collapsed' : 'viewport'}
            ref={viewportRef}
            onClick={onViewportClick}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {isPdf ? (
              library &&
              shown?.kind === 'library' && (
                <div className="page-scaler" style={scalerStyle}>
                  <PdfView
                    library={library}
                    path={shown.path}
                    crop={pageCrop}
                    device={device}
                    scale={scale}
                    page={page}
                    onPageCount={onPageCount}
                    cropping={cropping}
                    onCropDone={finishCrop}
                    ink={shownInk.filter((s) => s.anchor.page === page + 1)}
                  />
                </div>
              )
            ) : (
              renderSong && (
                <div className="page-scaler" style={scalerStyle}>
                  <SongPages
                    song={renderSong}
                    settings={effectiveSettings}
                    device={songDevice}
                    page={page}
                    onPageCount={onPageCount}
                    columns={renderSong.meta.columns === 1 || renderSong.meta.columns === 2 ? renderSong.meta.columns : undefined}
                    ink={shownInk}
                    layoutKey={layoutKey}
                  />
                </div>
              )
            )}
            {prefetching && (
              <div className="page-scaler" style={scalerStyle} aria-hidden>
                <SongPages
                  key={prefetching.key}
                  song={prefetching.song}
                  settings={prefetching.settings}
                  device={prefetching.device}
                  page={0}
                  onPageCount={onPrefetchMeasured}
                  columns={prefetching.columns}
                  layoutKey={prefetching.key}
                  prefetch
                />
              </div>
            )}
            {stage && playingSet && playing && page >= pageCount - 1 && playing.index < playingSet.items.length - 1 && (
              <div className="stage-next">Ensuite : {titleOf(playingSet.items[playing.index + 1])}</div>
            )}
            {stage && folderNav?.next && page >= pageCount - 1 && <div className="stage-next">Ensuite : {folderNav.next.title}</div>}
            {stage && zoomBadge !== null && <div className="stage-zoom">{zoomBadge}</div>}
          </div>
          {stage && stageControls && (
            <StageControls
              title={song?.meta.title ?? currentEntry?.title ?? (current?.kind === 'note' ? 'Note' : '')}
              page={page}
              pageCount={pageCount}
              set={playingSet}
              index={playing?.index ?? 0}
              titleOf={titleOf}
              transpose={current?.kind !== 'note' && !isPdf && song ? song.totalTranspose : null}
              keyName={song?.meta.key}
              zoom={
                !canZoom
                  ? null
                  : isPdf
                    ? { label: pdfLabel(pageCrop), onStep: zoomStep, onFit: fitToPage, fitLabel: 'Page entière' }
                    : {
                        label: textLabel(songScale),
                        onStep: zoomStep,
                        onFit: fitToPage,
                        onReset: songZoomed ? () => setFontScale(device.fontScale) : undefined,
                      }
              }
              onTranspose={(d) => setExtraTranspose((t) => (d === 'reset' ? 0 : t + d))}
              onPlay={(i) => playingSet && playItem(playingSet, i, 'first')}
              onClose={() => setStageControls(false)}
              onExit={isNative ? undefined : leaveStage}
              ink={
                library && current?.kind === 'library'
                  ? {
                      tool: inkTool,
                      onTool: setInkTool,
                      onUndo: undoInk,
                      onClear: clearInk,
                      canUndo: inkUndo.current.length > 0,
                      count: isPdf ? ink.strokes.filter((s) => s.anchor.page === page + 1).length : ink.strokes.length,
                      pageOnly: isPdf,
                    }
                  : undefined
              }
            />
          )}
          {liveInk && (
            <svg className="ink-live" aria-hidden>
              <path className={`ink-${liveInk.tool}`} d={liveInk.d} strokeWidth={liveInk.width} />
            </svg>
          )}
        </div>
      </main>
    </div>
  );
}
