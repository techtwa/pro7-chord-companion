'use strict';

const assert = require('assert');
const path = require('path');

const {
  loadPresentationProto,
  rtfToPlainText,
  extractSlidesFromPresentation,
  parseChordProText,
  transposeChord,
  transposeChordPro,
  applyChordProEditsToPresentation,
} = require('../chordMapper');

const protoDir = path.join(__dirname, '..', 'proto');

console.log('1. Loading Presentation proto definitions...');
const root = loadPresentationProto(protoDir);
const Presentation = root.lookupType('rv.data.Presentation');
const CustomAttribute = root.lookupType('rv.data.Graphics.Text.Attributes.CustomAttribute');
const IntRange = root.lookupType('rv.data.IntRange');
assert.ok(Presentation, 'rv.data.Presentation should load');

console.log('2. Testing RTF-to-plain-text parser edge cases...');
const sampleRtf =
  '{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Helvetica;}}{\\colortbl;\\red255\\green255\\blue255;}' +
  "{\\*\\expandedcolortbl;;}\\uc1 Amazing grace\\par How sweet\\line the sound\\'92s \\u8217?\\u169? }";
const plain = rtfToPlainText(Buffer.from(sampleRtf, 'latin1'));
assert.strictEqual(plain, 'Amazing grace\nHow sweet\nthe sound\u2019s \u2019\u00A9 ');

console.log('3. Building synthetic MultiTracks-style Presentation...');
const lyricRtf =
  '{\\rtf1\\ansi{\\fonttbl{\\f0 CMG Sans;}}{\\colortbl;\\red255\\green255\\blue255;}' +
  'Amazing grace\\par How sweet the sound}';
const expectedPlain = 'Amazing grace\nHow sweet the sound';

const syntheticPresentation = Presentation.create({
  name: 'Amazing Grace Test',
  cueGroups: [
    {
      group: { name: 'Verse 1' },
      cueIdentifiers: [{ string: 'cue-uuid-1' }],
    },
  ],
  cues: [
    {
      uuid: { string: 'cue-uuid-1' },
      name: 'Slide 1',
      actions: [
        {
          slide: {
            presentation: {
              baseSlide: {
                elements: [
                  {
                    element: {
                      text: {
                        rtfData: Buffer.from(lyricRtf, 'latin1'),
                        chordPro: { enabled: false },
                        attributes: {
                          customAttributes: [
                            CustomAttribute.create({
                              range: IntRange.create({ start: 0, end: 13 }),
                              originalFontSize: 64,
                            }),
                            CustomAttribute.create({
                              range: IntRange.create({ start: 0, end: 1 }),
                              chord: 'G',
                            }),
                            CustomAttribute.create({
                              range: IntRange.create({ start: 14, end: 15 }),
                              chord: 'C/E',
                            }),
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  ],
});

const encodedBytes = Presentation.encode(syntheticPresentation).finish();
const decoded = Presentation.decode(encodedBytes);

console.log('4. Extracting slides to ChordPro...');
const slides = extractSlidesFromPresentation(decoded);
assert.strictEqual(slides.length, 1);
assert.strictEqual(slides[0].groupName, 'Verse 1');
assert.strictEqual(slides[0].plainText, expectedPlain);
assert.strictEqual(slides[0].chordProText, '[G]Amazing grace\n[C/E]How sweet the sound');
assert.strictEqual(slides[0].chordCount, 2);
assert.strictEqual(slides[0].chordProEnabled, false);

console.log('5. Transposing chords (+2 semitones) and adding a new chord...');
assert.strictEqual(transposeChord('C/E', 2, false), 'D/F#');
assert.strictEqual(transposeChord('Bb', 1, true), 'B');
const transposed = transposeChordPro(slides[0].chordProText, 2, false);
assert.strictEqual(transposed, '[A]Amazing grace\n[D/F#]How sweet the sound');

const editedChordPro = '[A]Amazing [E]grace\n[D/F#]How sweet the sound';
const parsed = parseChordProText(editedChordPro);
assert.strictEqual(parsed.plainText, expectedPlain);
assert.deepStrictEqual(parsed.chords, [
  { chord: 'A', start: 0, end: 1 },
  { chord: 'E', start: 8, end: 9 },
  { chord: 'D/F#', start: 14, end: 15 },
]);

slides[0].chordProText = editedChordPro;
const applyResult = applyChordProEditsToPresentation(root, decoded, slides);
assert.strictEqual(applyResult.updatedSlideCount, 1);
assert.strictEqual(applyResult.totalChords, 3);

console.log('6. Re-encoding, re-decoding, and verifying preservation...');
const reencoded = Presentation.encode(decoded).finish();
const redecoded = Presentation.decode(reencoded);
const retext = redecoded.cues[0].actions[0].slide.presentation.baseSlide.elements[0].element.text;

assert.strictEqual(retext.chordPro.enabled, false, 'chordPro.enabled must stay false');
const attrs = retext.attributes.customAttributes;
assert.strictEqual(attrs.length, 4, 'Should preserve 1 non-chord attr + 3 chord attrs');
const nonChord = attrs.find((a) => a.Attribute === 'originalFontSize');
assert.ok(nonChord, 'originalFontSize custom attribute must be preserved');
assert.strictEqual(nonChord.originalFontSize, 64);

const reslides = extractSlidesFromPresentation(redecoded);
assert.strictEqual(reslides[0].chordProText, editedChordPro);

console.log('7. Verifying lyric-mismatch guard throws...');
const badSlides = [{ ...slides[0], chordProText: '[A]Modified lyrics\n[D/F#]How sweet the sound' }];
assert.throws(
  () => applyChordProEditsToPresentation(root, redecoded, badSlides),
  /Lyric mismatch/i,
  'Must throw when lyrics are altered'
);

console.log('ALL TESTS PASSED');
