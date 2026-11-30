import { useLayoutEffect, useRef } from 'react';
import abcjs from 'abcjs';
import type { GridLayout, Unit } from './units';
import type { DeviceSettings, RenderSettings } from '../core/settings';
import { css, sectionStyleKey } from '../core/settings';
import type { SongMeta } from '../core/song';
import { drawCell, parseGridLine, type GridCell, type GridRow } from '../core/grid';

interface Props {
  unit: Unit;
  settings: RenderSettings;
  device: DeviceSettings;
  /** Largeur de colonne en mm (pour abcjs). */
  columnWidthMm: number;
  transpose: number;
  onContentChange?: () => void;
}

const MM_TO_PX = 96 / 25.4;

/** Largeur de portée : « 70% » de la colonne, « 120mm », sinon toute la colonne. */
function abcWidthPx(width: string | undefined, columnWidthMm: number): number {
  const full = columnWidthMm * MM_TO_PX;
  if (!width) return full;
  const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(width);
  if (pct) return Math.min(full, (full * parseFloat(pct[1])) / 100);
  const mm = /^(\d+(?:\.\d+)?)\s*mm$/.exec(width);
  if (mm) return Math.min(full, parseFloat(mm[1]) * MM_TO_PX);
  return full;
}

/** Lignes de métadonnées à afficher sous le titre, selon les champs choisis. */
/**
 * Plusieurs espaces juste avant un accord servent à le placer (texte venu
 * d'un « accords sur paroles » en police à chasse fixe) : chacune prend la
 * largeur d'un caractère, pas celle, étroite, d'une espace proportionnelle.
 * Les espaces suivies de paroles gardent leur largeur normale.
 */
function spacedLyrics(lyrics: string, beforeChord: boolean): React.ReactNode {
  const m = beforeChord ? / {2,}$/.exec(lyrics) : null;
  if (!m) return lyrics;
  return (
    <>
      {lyrics.slice(0, m.index)}
      <span className="gap" style={{ width: `${m[0].length * 0.55}em` }} />
    </>
  );
}

const barClass = (bar: string | undefined) =>
  ({ '||': 'double', '|.': 'end', '|:': 'rep-start', ':|': 'rep-end', ':||': 'rep-end', ':|:': 'rep-both' })[bar ?? '|'] ?? 'single';

/** Contenu d'une case de grille ; le découpage selon les temps est décrit dans core/grid.ts. */
function GridCellContent({ cell }: { cell: GridCell }) {
  if (cell.repeat) return <span className="gc-one gc-repeat">{cell.repeat}</span>;
  if (!cell.quarters) return cell.chords[0] ? <span className="gc-one">{cell.chords[0]}</span> : null;
  const { lines, labels } = drawCell(cell.chords, cell.quarters);
  return (
    <>
      <svg className="gc-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
        {lines.map((d) => (
          <path key={d} d={d} vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      {labels.map((l, i) => (
        <span key={i} className={`gc-part ${l.place}`}>
          {l.chord}
        </span>
      ))}
    </>
  );
}

/**
 * Une ligne de grille. Toutes les lignes d'une grille ont les mêmes colonnes
 * (marge, autant de cases que la ligne la plus longue, texte à droite) : les
 * cases s'alignent d'une ligne à l'autre et le texte de droite (« x2 ») reste
 * après la fin de la grille.
 */
function GridRowView({ row, layout, style }: { row: GridRow; layout: GridLayout; style: React.CSSProperties }) {
  const columns = [
    layout.label ? `${Math.max(2.5, layout.label * 0.62 + 0.6)}em` : '',
    `repeat(${layout.cells}, minmax(0, 5.6em))`,
    layout.comment ? `${layout.comment * 0.62 + 0.6}em` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const firstCell = layout.label ? 2 : 1;
  return (
    <div className="grid-row" style={{ ...style, gridTemplateColumns: columns }}>
      {row.label && (
        <span className="grid-label" style={{ gridColumn: 1 }}>
          {row.label}
        </span>
      )}
      {row.cells.map((cell, i) => (
        <div
          key={i}
          style={{ gridColumn: firstCell + i }}
          className={`grid-cell left-${barClass(row.bars[i])} ${i === row.cells.length - 1 ? `right-${barClass(row.bars[i + 1])}` : ''}`}
        >
          <GridCellContent cell={cell} />
        </div>
      ))}
      {row.comment && (
        <span className="grid-comment" style={{ gridColumn: -2 }}>
          {row.comment}
        </span>
      )}
    </div>
  );
}

/** Réduction maximale d'une ligne trop longue (réglage « Lignes longues : réduire ») avant le retour à la ligne. */
const LONG_LINE_MIN = 0.75;

/**
 * Lignes à ajuster, traitées ensemble : mesurer chaque ligne juste après avoir
 * changé son style obligerait le navigateur à recalculer toute la page pour
 * chacune (des centaines de fois par morceau, très lent sur la tablette). On
 * change donc tous les styles, puis on lit toutes les largeurs en une seule
 * mise en page, puis on applique les réductions.
 */
const pendingFit = new Set<HTMLDivElement>();
let fitScheduled = false;

/** Ajuste les lignes en attente ; appelé avant toute mesure de mise en page, sinon juste avant l'affichage. */
export function flushFitLines() {
  fitScheduled = false;
  if (pendingFit.size === 0) return;
  const els = [...pendingFit].filter((el) => el.isConnected);
  pendingFit.clear();
  for (const el of els) {
    el.style.zoom = '';
    el.style.flexWrap = 'nowrap';
  }
  const sizes = els.map((el) => [el.scrollWidth, el.clientWidth] as const);
  els.forEach((el, i) => {
    el.style.flexWrap = '';
    const [natural, available] = sizes[i];
    if (available > 0 && natural > available + 0.5) el.style.zoom = String(Math.max(LONG_LINE_MIN, available / natural));
  });
}

/**
 * Ligne paroles et accords. Si elle dépasse la colonne et que le réglage le
 * demande, elle est réduite (jusqu'à 75 %) pour tenir sur une ligne ; au-delà,
 * elle passe à la ligne, déjà réduite. Le réglage est appliqué avant les
 * mesures de mise en page (flushFitLines, appelé par la mise en page).
 */
function FitLine({ shrink, className, style, children }: { shrink: boolean; className: string; style: React.CSSProperties; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!shrink) {
      el.style.zoom = '';
      return;
    }
    pendingFit.add(el);
    if (!fitScheduled) {
      fitScheduled = true;
      queueMicrotask(flushFitLines);
    }
  });
  return (
    <div ref={ref} className={className} style={style}>
      {children}
    </div>
  );
}

function metaLines(m: SongMeta, show: RenderSettings['metaFields']): string[] {
  const lines: string[] = [];
  if (show.subtitle && m.subtitle) lines.push(m.subtitle);
  const main = [
    show.artist && m.artist,
    show.key && m.key && `Tonalité : ${m.key}`,
    show.tempo && m.tempo && `${m.tempo} bpm`,
    show.time && m.time,
    show.duration && m.duration && `Durée : ${m.duration}`,
  ].filter(Boolean) as string[];
  if (main.length) lines.push(main.join('  ·  '));
  const credits = [
    show.composer && m.composer && `Musique : ${m.composer}`,
    show.lyricist && m.lyricist && `Paroles : ${m.lyricist}`,
  ].filter(Boolean) as string[];
  if (credits.length) lines.push(credits.join('  ·  '));
  if (show.copyright && m.copyright) lines.push(`© ${m.copyright}`);
  if (show.tags && m.tags.length) lines.push(`Tags : ${m.tags.join(', ')}`);
  return lines;
}

export function UnitView({ unit, settings, device, columnWidthMm, transpose, onContentChange }: Props) {
  const scale = device.fontScale;
  const S = settings.styles;
  switch (unit.kind) {
    case 'title': {
      const lines = metaLines(unit.meta, settings.metaFields);
      return (
        <div className="u-title">
          <div className="title" style={css(S.title, scale)}>
            {unit.meta.title}
          </div>
          {lines.length > 0 && (
            <div className="meta" style={css(S.meta, scale)}>
              {lines.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          )}
        </div>
      );
    }
    case 'header': {
      // Le libellé s'aligne sur sa section, plus son propre décalage.
      const sec = S[sectionStyleKey(unit.type)];
      return (
        <div
          className="u-header"
          style={{
            ...css(S.label, scale),
            marginLeft: `calc(${sec.indent * sec.size * scale}pt + ${S.label.indent}em)`,
            // Rappel de refrain : l'espace qui suit normalement une section.
            paddingBottom: unit.ref ? `${sec.size * 0.6 * scale}pt` : undefined,
          }}
        >
          {unit.label}
        </div>
      );
    }
    case 'line': {
      const st = S[sectionStyleKey(unit.type)];
      const line = unit.line;
      const spacing: React.CSSProperties = {
        lineHeight: settings.lineHeight,
        paddingBottom: unit.last ? `${st.size * 0.6 * scale}pt` : 0,
      };
      if (line.kind === 'literal' && unit.type === 'grid') {
        const row = parseGridLine(line.text);
        if (row && unit.grid) return <GridRowView row={row} layout={unit.grid} style={{ ...css(st, scale), ...spacing }} />;
      }
      if (line.kind === 'literal') {
        // Grilles et tablatures : chasse fixe.
        return (
          <pre className="u-literal" style={{ ...css(st, scale), ...spacing }}>
            {line.text}
          </pre>
        );
      }
      if (line.kind === 'blank') {
        // Hauteur d'une ligne de paroles de la section.
        return <div className="u-blank" style={{ ...css(st, scale), lineHeight: settings.lineHeight, height: `${settings.lineHeight}em` }} />;
      }
      if (line.kind === 'comment') {
        return (
          <div className={`u-comment ${line.style}`} style={{ ...css(S.comment, scale), ...spacing }}>
            {line.text}
          </div>
        );
      }
      if (!settings.showChords && line.chordsOnly) return <div style={{ height: 0 }} />;
      // Ligne sans aucun accord : pas de rangée d'accords vide au-dessus des paroles.
      const showChords = settings.showChords && line.items.some((it) => it.chords.trim());
      return (
        <FitLine
          className={`u-line ${line.chordsOnly ? 'chords-only' : ''}`}
          style={{ ...css(st, scale), ...spacing }}
          shrink={settings.longLines === 'shrink'}
        >
          {line.items.flatMap((it, i) => {
            // Un bloc par mot, l'accord avec le premier : en colonne étroite, la ligne
            // passe à la ligne entre deux mots, l'accord toujours au-dessus de sa syllabe.
            const words = it.lyrics.match(/\S*\s*/g)?.filter(Boolean) ?? [];
            if (words.length === 0) words.push('');
            const beforeChord = showChords && !!line.items[i + 1]?.chords;
            // Accords sans paroles écrits d'un bloc (« [Gdim7/E | Edim7/C# | …] ») : un bloc par accord.
            if (!it.lyrics.trim() && /\s/.test(it.chords.trim()) && showChords) {
              return it.chords
                .trim()
                .split(/\s+/)
                .map((chord, k) => (
                  <span className="pair" key={`${i}.${k}`}>
                    <span className="chord" style={css(S.chords, scale, false)}>
                      {chord}
                    </span>
                    <span className="lyrics" />
                  </span>
                ));
            }
            return words.map((word, k) => {
              const chord = k === 0 ? it.chords : '';
              return (
                <span className="pair" key={`${i}.${k}`}>
                  {showChords && (
                    <span className={chord ? 'chord' : 'chord empty'} style={css(S.chords, scale, false)}>
                      {chord || ' '}
                    </span>
                  )}
                  <span className="lyrics">{k === words.length - 1 ? spacedLyrics(word, beforeChord) : word}</span>
                </span>
              );
            });
          })}
        </FitLine>
      );
    }
    case 'abc':
      return (
        <AbcView
          abc={unit.abc}
          label={settings.sectionLabels.abc ? unit.label : undefined}
          widthPx={abcWidthPx(unit.width, columnWidthMm)}
          transpose={transpose}
          scale={scale * settings.abcScale * (unit.scale ?? 1)}
          labelStyle={css(S.label, scale)}
        />
      );
    case 'image': {
      const width = unit.width ?? '100%';
      if (unit.src.startsWith('missing:')) {
        return <div className="u-image missing">Image introuvable : {unit.src.slice('missing:'.length)}</div>;
      }
      return (
        <div className="u-image">
          <img src={unit.src} style={{ width }} onLoad={onContentChange} alt="" />
        </div>
      );
    }
    case 'comment':
      return (
        <div className={`u-comment block ${unit.style}`} style={css(S.comment, scale)}>
          {unit.text}
        </div>
      );
    case 'break':
      return null;
  }
}

interface AbcProps {
  abc: string;
  label?: string;
  widthPx: number;
  transpose: number;
  scale: number;
  labelStyle: React.CSSProperties;
}

function AbcView({ abc, label, widthPx, transpose, scale, labelStyle }: AbcProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.innerHTML = '';
    try {
      abcjs.renderAbc(ref.current, abc, {
        staffwidth: widthPx - 4,
        scale: 0.95 * scale,
        visualTranspose: transpose,
        add_classes: true,
        paddingtop: 0,
        paddingbottom: 0,
        paddingleft: 0,
        paddingright: 0,
      });
    } catch (e) {
      ref.current.textContent = `Erreur abc : ${(e as Error).message}`;
    }
  }, [abc, widthPx, transpose, scale]);
  return (
    <div className="u-abc">
      {label && (
        <div className="u-header" style={labelStyle}>
          {label}
        </div>
      )}
      <div ref={ref} />
    </div>
  );
}
