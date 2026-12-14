---
name: reference-match
description: Compare a REAPER mix WAV against a supplied reference using loudness and frequency-band measurements.
---

# Reference match

Use a reference the user can access legitimately. Both WAV paths must be workspace-relative. Analyse with `reaper_analyze` using `file` and `referencePath`; optionally use the same seconds-based `section` on both files. Do not download a reference or change a project merely because this skill was loaded.

Read `structuredContent.result.referenceMatch`. A positive `gainDb` means the mix is quieter than the reference; a negative value means louder. At an absolute gap of at least 3 dB, match levels before comparing tone. This is an audition recommendation, not permission to change master gain.

Walk `bandDeltas`, especially the low end. A positive delta means above the reference, a negative delta below. When the absolute delta for `worst` reaches 3 dB, suggest adjusting EQ or the instrument level in that range after listening. Band energy does not identify a specific instrument or prove a fault. Null or silent bands cannot support a numeric comparison.

The referenceMatch object compares band/loudness profiles; it does not contain a reference arrangement map. If arrangement comparison matters, analyse the reference separately, then compare its bars/drops with the mix report on an aligned passage. Describe differences without treating the reference as a compulsory template.

Return the level gap, the largest tonal differences and one reversible next experiment. Re-render and re-analyse only after the user authorises changes. Do not claim low-frequency mono compatibility from these broadband band deltas.
