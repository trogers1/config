# Probe results

Each harness directory keeps its summary results, its `README.md` and its
`expected.json`. The raw per-case output (`claude-code/cases/`,
`claude-code/cases-desktop-2.1.317/` and `pi/raw/`, about 1,500 files) is not
kept here. The Pi plan cites two event logs, and only those remain in
`pi/raw/`.

To see the original raw output, check out the tag
`guard-phase1-raw-probe-output` (commit `e6762ba`) and look in this directory.
To produce fresh output, rerun the probe scripts as each harness `README.md`
describes.
