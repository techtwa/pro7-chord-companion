'use strict';

const fs = require('fs');
const path = require('path');
const protobuf = require('protobufjs');

// Windows-1252 mapping for byte values 0x80 - 0x9F
const CP1252_TABLE = {
  0x80: '\u20AC',
  0x82: '\u201A',
  0x83: '\u0192',
  0x84: '\u201E',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02C6',
  0x89: '\u2030',
  0x8A: '\u0160',
  0x8B: '\u2039',
  0x8C: '\u0152',
  0x8E: '\u017D',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201C',
  0x94: '\u201D',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02DC',
  0x99: '\u2122',
  0x9A: '\u0161',
  0x9B: '\u203A',
  0x9C: '\u0153',
  0x9E: '\u017E',
  0x9F: '\u0178',
};

const SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'expandedcolortbl',
  'stylesheet',
  'info',
  'pict',
  'header',
  'footer',
  'listtable',
  'listoverridetable',
  'themedata',
  'colorschememapping',
]);

const SHARP_NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NOTES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_TO_SEMITONE = {
  C: 0,
  'B#': 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  Fb: 4,
  F: 5,
  'E#': 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
  Cb: 11,
};

/**
 * Loads rv.data.Presentation protobuf definitions from the local proto directory.
 * Resolves google/protobuf/* imports from protobufjs's bundled definitions.
 */
function loadPresentationProto(protoDir) {
  const root = new protobuf.Root();
  const protobufjsPkgDir = path.dirname(require.resolve('protobufjs/package.json'));

  root.resolvePath = (origin, target) => {
    if (target.startsWith('google/protobuf/')) {
      const bundledPath = path.join(protobufjsPkgDir, target);
      if (fs.existsSync(bundledPath)) {
        return bundledPath;
      }
    }
    if (path.isAbsolute(target) && fs.existsSync(target)) {
      return target;
    }
    const localCandidate = path.join(protoDir, target);
    if (fs.existsSync(localCandidate)) {
      return localCandidate;
    }
    if (origin) {
      const relativeCandidate = path.join(path.dirname(origin), target);
      if (fs.existsSync(relativeCandidate)) {
        return relativeCandidate;
      }
    }
    return localCandidate;
  };

  root.loadSync(path.join(protoDir, 'presentation.proto'), { keepCase: false });
  return root;
}

/**
 * Decodes a single Windows-1252 byte to its Unicode character.
 */
function decodeCp1252Byte(byte) {
  if (byte >= 0x80 && byte <= 0x9F && Object.prototype.hasOwnProperty.call(CP1252_TABLE, byte)) {
    return CP1252_TABLE[byte];
  }
  return String.fromCharCode(byte);
}

/**
 * Extracts plain text from RTF data matching ProPresenter 7 character offsets.
 */
function rtfToPlainText(rtfInput) {
  if (!rtfInput) {
    return '';
  }

  let rtf;
  if (typeof rtfInput === 'string') {
    rtf = rtfInput;
  } else {
    rtf = Buffer.from(rtfInput).toString('latin1');
  }

  if (!rtf.trimStart().startsWith('{')) {
    return rtf.replace(/\r\n/g, '\n');
  }

  const stack = [];
  let state = { uc: 1, skip: false };
  let out = '';
  let i = 0;
  const len = rtf.length;

  while (i < len) {
    const ch = rtf[i];

    if (ch === '{') {
      stack.push({ uc: state.uc, skip: state.skip });
      i += 1;
      continue;
    }

    if (ch === '}') {
      state = stack.length > 0 ? stack.pop() : { uc: 1, skip: false };
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    if (ch === '\\') {
      i += 1;
      if (i >= len) {
        break;
      }

      const next = rtf[i];

      // Ignorable destination marker \*
      if (next === '*') {
        state.skip = true;
        i += 1;
        continue;
      }

      // Escaped literal characters
      if (next === '\\' || next === '{' || next === '}') {
        if (!state.skip) {
          out += next;
        }
        i += 1;
        continue;
      }

      // Non-breaking space, optional hyphen, non-breaking hyphen
      if (next === '~') {
        if (!state.skip) {
          out += '\u00A0';
        }
        i += 1;
        continue;
      }

      if (next === '_') {
        if (!state.skip) {
          out += '-';
        }
        i += 1;
        continue;
      }

      if (next === '-') {
        i += 1;
        continue;
      }

      // Line continuation backslash followed by newline
      if (next === '\r' || next === '\n') {
        if (!state.skip) {
          out += '\n';
        }
        if (next === '\r' && i + 1 < len && rtf[i + 1] === '\n') {
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      // Hex escape \'hh (Windows-1252)
      if (next === "'") {
        const hex = rtf.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!state.skip) {
            out += decodeCp1252Byte(parseInt(hex, 16));
          }
          i += 3;
        } else {
          i += 1;
        }
        continue;
      }

      // Control word: ASCII letters followed by optional signed integer parameter
      if (/[a-zA-Z]/.test(next)) {
        let word = '';
        while (i < len && /[a-zA-Z]/.test(rtf[i])) {
          word += rtf[i];
          i += 1;
        }

        let paramStr = '';
        if (i < len && (rtf[i] === '-' || /[0-9]/.test(rtf[i]))) {
          paramStr += rtf[i];
          i += 1;
          while (i < len && /[0-9]/.test(rtf[i])) {
            paramStr += rtf[i];
            i += 1;
          }
        }

        // Consume single optional trailing space delimiter
        if (i < len && rtf[i] === ' ') {
          i += 1;
        }

        const hasParam = paramStr.length > 0;
        const param = hasParam ? parseInt(paramStr, 10) : null;

        if (SKIP_DESTINATIONS.has(word)) {
          state.skip = true;
          continue;
        }

        if (word === 'uc' && hasParam) {
          state.uc = Math.max(0, param);
          continue;
        }

        if (word === 'u' && hasParam) {
          const codePoint = param < 0 ? param + 65536 : param;
          if (!state.skip) {
            out += String.fromCharCode(codePoint);
          }
          // Skip fallback ANSI characters specified by \ucN
          let toSkip = state.uc;
          while (toSkip > 0 && i < len) {
            if (rtf[i] === '\\' && i + 1 < len && rtf[i + 1] === "'") {
              i += 4;
            } else if (rtf[i] === '{' || rtf[i] === '}') {
              break;
            } else {
              i += 1;
            }
            toSkip -= 1;
          }
          continue;
        }

        if (!state.skip) {
          if (word === 'par' || word === 'line') {
            out += '\n';
          } else if (word === 'tab') {
            out += '\t';
          } else if (word === 'emdash') {
            out += '\u2014';
          } else if (word === 'endash') {
            out += '\u2013';
          } else if (word === 'lquote') {
            out += '\u2018';
          } else if (word === 'rquote') {
            out += '\u2019';
          } else if (word === 'ldblquote') {
            out += '\u201C';
          } else if (word === 'rdblquote') {
            out += '\u201D';
          }
        }
        continue;
      }

      // Unknown single-char control symbol; ignore
      i += 1;
      continue;
    }

    if (!state.skip) {
      out += ch;
    }
    i += 1;
  }

  return out;
}

/**
 * Checks whether a CustomAttribute entry represents a chord.
 */
function isChordAttribute(attr) {
  if (!attr) {
    return false;
  }
  if (attr.Attribute === 'chord') {
    return true;
  }
  return typeof attr.chord === 'string' && attr.chord.length > 0;
}

/**
 * Normalizes line endings to LF for reliable lyric equality comparisons.
 */
function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Builds a map of cue UUID string -> cue group name.
 */
function buildCueGroupMap(presentationMsg) {
  const map = new Map();
  const cueGroups = presentationMsg.cueGroups || [];
  for (const cueGroup of cueGroups) {
    const groupName = (cueGroup.group && cueGroup.group.name) || '';
    const ids = []
      .concat(cueGroup.cueIdentifiers || [])
      .concat(cueGroup.cueIdentifiersV2 || []);
    for (const uuid of ids) {
      if (uuid && uuid.string) {
        map.set(uuid.string, groupName);
      }
    }
  }
  return map;
}

/**
 * Injects [Chord] brackets into plainText at each chord's range.start offset.
 */
function injectChordsIntoPlainText(plainText, chordEntries) {
  if (!chordEntries || chordEntries.length === 0) {
    return plainText;
  }

  // Stable ascending sort by offset, then apply back-to-front so offsets never shift
  const sorted = chordEntries
    .map((entry, idx) => ({
      chord: entry.chord,
      start: Math.max(0, Math.min(plainText.length, entry.start)),
      idx,
    }))
    .sort((a, b) => (a.start !== b.start ? a.start - b.start : a.idx - b.idx));

  let result = plainText;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const item = sorted[i];
    result = `${result.slice(0, item.start)}[${item.chord}]${result.slice(item.start)}`;
  }
  return result;
}

/**
 * Extracts editable slide text entries with ChordPro representation from a decoded Presentation.
 */
function extractSlidesFromPresentation(presentationMsg) {
  const slides = [];
  const cueGroupMap = buildCueGroupMap(presentationMsg);
  const cues = presentationMsg.cues || [];

  cues.forEach((cue, cueIndex) => {
    const cueUuid = cue.uuid && cue.uuid.string ? cue.uuid.string : '';
    const groupName = cueGroupMap.get(cueUuid) || '';
    const cueName = cue.name || '';
    const actions = cue.actions || [];

    actions.forEach((action, actionIndex) => {
      const presSlide = action.slide && action.slide.presentation;
      const elements = (presSlide && presSlide.baseSlide && presSlide.baseSlide.elements) || [];

      elements.forEach((slideElement, elementIndex) => {
        const textNode = slideElement.element && slideElement.element.text;
        if (!textNode || !textNode.rtfData || textNode.rtfData.length === 0) {
          return;
        }

        const plainText = rtfToPlainText(textNode.rtfData);
        const customAttributes =
          (textNode.attributes && textNode.attributes.customAttributes) || [];

        const chordEntries = [];
        for (const attr of customAttributes) {
          if (isChordAttribute(attr)) {
            const rawStart = attr.range && typeof attr.range.start === 'number' ? attr.range.start : 0;
            chordEntries.push({
              chord: String(attr.chord || '').trim(),
              start: rawStart,
            });
          }
        }

        const chordProText = injectChordsIntoPlainText(plainText, chordEntries);
        const chordProEnabled = Boolean(textNode.chordPro && textNode.chordPro.enabled);

        slides.push({
          id: `${cueIndex}:${actionIndex}:${elementIndex}`,
          cueIndex,
          actionIndex,
          elementIndex,
          groupName,
          cueName,
          plainText,
          chordProText,
          chordCount: chordEntries.length,
          chordProEnabled,
        });
      });
    });
  });

  return slides;
}

/**
 * Parses ChordPro text, returning stripped plain text and chord offset records.
 */
function parseChordProText(chordProText) {
  const input = normalizeLineEndings(chordProText);
  const chords = [];
  let plainText = '';
  let i = 0;

  while (i < input.length) {
    if (input[i] === '[') {
      const closeIdx = input.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        const chordToken = input.slice(i + 1, closeIdx).trim();
        if (chordToken.length > 0 && !chordToken.includes('\n')) {
          chords.push({
            chord: chordToken,
            start: plainText.length,
            end: plainText.length, // finalized after plainText length is known
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }
    plainText += input[i];
    i += 1;
  }

  for (const entry of chords) {
    entry.end = entry.start < plainText.length ? entry.start + 1 : entry.start;
  }

  return { plainText, chords };
}

/**
 * Transposes a single note symbol by the requested number of semitones.
 */
function transposeNote(note, semitones, preferFlats) {
  const base = NOTE_TO_SEMITONE[note];
  if (typeof base !== 'number') {
    return note;
  }
  const shifted = ((base + semitones) % 12 + 12) % 12;
  return preferFlats ? FLAT_NOTES[shifted] : SHARP_NOTES[shifted];
}

/**
 * Transposes a chord symbol (root and optional /bass note) by semitones.
 */
function transposeChord(chord, semitones, preferFlats = false) {
  if (!chord || !semitones) {
    return chord;
  }
  return String(chord).replace(
    /^([A-G][#b]?)([^/]*)(\/([A-G][#b]?)(.*))?$/,
    (full, root, quality, slashPart, bass, bassSuffix) => {
      const newRoot = transposeNote(root, semitones, preferFlats);
      if (!slashPart) {
        return `${newRoot}${quality}`;
      }
      const newBass = transposeNote(bass, semitones, preferFlats);
      return `${newRoot}${quality}/${newBass}${bassSuffix || ''}`;
    }
  );
}

/**
 * Transposes every [Chord] token inside a ChordPro string.
 */
function transposeChordPro(chordProText, semitones, preferFlats = false) {
  if (!chordProText || !semitones) {
    return chordProText;
  }
  return String(chordProText).replace(/\[([^\]\n]+)\]/g, (match, chord) => {
    const trimmed = chord.trim();
    if (!trimmed) {
      return match;
    }
    return `[${transposeChord(trimmed, semitones, preferFlats)}]`;
  });
}

/**
 * Finds the first index where two strings differ for clear error reporting.
 */
function findFirstDiffIndex(a, b) {
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    if (a[i] !== b[i]) {
      return i;
    }
  }
  return -1;
}

/**
 * Applies edited ChordPro slides back onto a decoded rv.data.Presentation message.
 * Preserves all non-chord CustomAttribute entries and leaves textNode.chordPro untouched.
 * Throws if any slide's underlying plain-text lyrics were modified.
 */
function applyChordProEditsToPresentation(protoRoot, presentationMsg, editedSlides) {
  const CustomAttribute = protoRoot.lookupType('rv.data.Graphics.Text.Attributes.CustomAttribute');
  const Attributes = protoRoot.lookupType('rv.data.Graphics.Text.Attributes');
  const IntRange = protoRoot.lookupType('rv.data.IntRange');

  let updatedSlideCount = 0;
  let totalChords = 0;

  for (const editedSlide of editedSlides || []) {
    const { cueIndex, actionIndex, elementIndex, chordProText } = editedSlide;
    const cue = presentationMsg.cues && presentationMsg.cues[cueIndex];
    const action = cue && cue.actions && cue.actions[actionIndex];
    const presSlide = action && action.slide && action.slide.presentation;
    const slideElement =
      presSlide &&
      presSlide.baseSlide &&
      presSlide.baseSlide.elements &&
      presSlide.baseSlide.elements[elementIndex];
    const textNode = slideElement && slideElement.element && slideElement.element.text;

    if (!textNode) {
      throw new Error(
        `Slide element not found at cue ${cueIndex}, action ${actionIndex}, element ${elementIndex}.`
      );
    }

    const originalPlainText = normalizeLineEndings(rtfToPlainText(textNode.rtfData));
    const parsed = parseChordProText(chordProText);
    const editedPlainText = parsed.plainText;

    if (originalPlainText !== editedPlainText) {
      const diffIdx = findFirstDiffIndex(originalPlainText, editedPlainText);
      const label = editedSlide.groupName || editedSlide.cueName || `Slide ${cueIndex + 1}`;
      const origSnippet = JSON.stringify(originalPlainText.slice(Math.max(0, diffIdx - 12), diffIdx + 20));
      const editSnippet = JSON.stringify(editedPlainText.slice(Math.max(0, diffIdx - 12), diffIdx + 20));
      throw new Error(
        `Lyric mismatch on "${label}" (index ${diffIdx}): lyrics cannot be modified in the chord editor. ` +
          `Expected ${origSnippet}, got ${editSnippet}.`
      );
    }

    const existingAttrs =
      (textNode.attributes && Array.isArray(textNode.attributes.customAttributes))
        ? textNode.attributes.customAttributes
        : [];
    const preservedNonChordAttrs = existingAttrs.filter((attr) => !isChordAttribute(attr));

    const newChordAttrs = parsed.chords.map((c) =>
      CustomAttribute.create({
        range: IntRange.create({ start: c.start, end: c.end }),
        chord: c.chord,
      })
    );

    if (textNode.attributes) {
      textNode.attributes.customAttributes = preservedNonChordAttrs.concat(newChordAttrs);
    } else if (newChordAttrs.length > 0) {
      textNode.attributes = Attributes.create({
        customAttributes: newChordAttrs,
      });
    }

    // Intentionally leave textNode.chordPro (including chordPro.enabled) untouched
    updatedSlideCount += 1;
    totalChords += newChordAttrs.length;
  }

  return { updatedSlideCount, totalChords };
}

module.exports = {
  loadPresentationProto,
  rtfToPlainText,
  extractSlidesFromPresentation,
  parseChordProText,
  transposeChord,
  transposeChordPro,
  applyChordProEditsToPresentation,
};
