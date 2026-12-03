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

The immediate-onset “No.” samples can be rejected before transcription
([#527](https://github.com/YusukeIt0/dot-link/issues/527)). Each runs as a TODO
with the desired speech-preservation assertion on the original WAV. The same
word with a 250 ms initial pause is a required positive case at all three
volumes. The second voices’ “Va bene.” and “De acuerdo.” are also required
without an added pause.
