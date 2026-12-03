# Synthetic speech-presence fixtures

These 16 kHz mono PCM WAVs were synthesized with macOS `say` and converted
with `afconvert -f WAVE -d LEI16@16000 -c 1`, then rewritten with a canonical
44-byte WAV header. `manifest.json` records the voice, language, text and
short/sentence category. The main corpus contains 36 recordings: one short
reply and one sentence from each of two voices in each of nine languages.
Two additional recordings preserve the immediate-onset “No.” from the second
Italian and Spanish voices (38 recordings total). They contain no microphone
recordings or private data.

The same detector settings apply to every language. Tests also attenuate every
sample to 10% and 1% amplitude without changing its words. These fixtures test
speech preservation, not transcription accuracy, translation quality, speaker
identity, accents, or real G2 acoustic performance. They are a bounded regression
corpus, not evidence of universal speech-detection accuracy.

The Italian and Spanish “No.” samples cover speech that begins as soon as the
recording starts. Both originals are required positives at all three volumes,
as are copies with 250 ms of leading silence. The second voices’ “Va bene.”
and “De acuerdo.” are also tested without an added pause.
