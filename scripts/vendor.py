#!/usr/bin/env python3
"""Copy pinned OCR/PDF assets from an `npm install --ignore-scripts` directory into web/vendor and
write MANIFEST.json (sha256 of every file, package versions, licenses). Run:
    python3 scripts/vendor.py <dir containing node_modules>
`python3 scripts/vendor.py --check` re-verifies web/vendor against the manifest (also run by tests)."""
import hashlib, json, shutil, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "web" / "vendor"
PACKAGES = {"tesseract.js": "7.0.0", "tesseract.js-core": "7.0.0", "pdfjs-dist": "6.5.438", "@tesseract.js-data/eng": "1.0.0", "@tesseract.js-data/hin": "1.0.0"}
FILES = [  # (package, source path, destination under web/vendor)
    ("tesseract.js", "dist/tesseract.esm.min.js", "tesseract/tesseract.esm.min.js"),
    ("tesseract.js", "dist/worker.min.js", "tesseract/worker.min.js"),
    ("tesseract.js-core", "tesseract-core-lstm.wasm.js", "tesseract/core/tesseract-core-lstm.wasm.js"),
    ("tesseract.js-core", "tesseract-core-simd-lstm.wasm.js", "tesseract/core/tesseract-core-simd-lstm.wasm.js"),
    ("tesseract.js-core", "tesseract-core-relaxedsimd-lstm.wasm.js", "tesseract/core/tesseract-core-relaxedsimd-lstm.wasm.js"),
    ("@tesseract.js-data/eng", "4.0.0_best_int/eng.traineddata.gz", "tesseract/lang/eng.traineddata.gz"),
    ("@tesseract.js-data/hin", "4.0.0_best_int/hin.traineddata.gz", "tesseract/lang/hin.traineddata.gz"),
    ("pdfjs-dist", "build/pdf.min.mjs", "pdfjs/pdf.min.mjs"),
    ("pdfjs-dist", "build/pdf.worker.min.mjs", "pdfjs/pdf.worker.min.mjs"),
    ("pdfjs-dist", "wasm/qcms_bg.wasm", "pdfjs/wasm/qcms_bg.wasm"),  # ICC colour conversion (scanned/printed pages)
    ("pdfjs-dist", "wasm/openjpeg.wasm", "pdfjs/wasm/openjpeg.wasm"),  # JPEG2000 images
    ("pdfjs-dist", "wasm/jbig2.wasm", "pdfjs/wasm/jbig2.wasm"),  # JBIG2 scanner images
    ("pdfjs-dist", "iccs/CGATS001Compat-v2-micro.icc", "pdfjs/iccs/CGATS001Compat-v2-micro.icc"),
]
LICENSES = [("pdfjs-dist", "wasm/LICENSE_QCMS", "licenses/qcms.LICENSE"), ("pdfjs-dist", "wasm/LICENSE_OPENJPEG", "licenses/openjpeg.LICENSE"), ("pdfjs-dist", "wasm/LICENSE_JBIG2", "licenses/jbig2.LICENSE"), ("tesseract.js", "LICENSE.md", "licenses/tesseract.js.LICENSE.md"), ("tesseract.js-core", "LICENSE", "licenses/tesseract.js-core.LICENSE"), ("pdfjs-dist", "LICENSE", "licenses/pdfjs-dist.LICENSE")]
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()


def check():
    manifest = json.loads((OUT / "MANIFEST.json").read_text())
    bad = [name for name, meta in manifest["files"].items() if not (OUT / name).is_file() or sha(OUT / name) != meta["sha256"]]
    if bad:
        raise SystemExit(f"vendor checksum mismatch: {bad}")
    print(f"vendor ok: {len(manifest['files'])} files")


def main(src):
    nm = Path(src) / "node_modules"
    versions = {name: json.loads((nm / name / "package.json").read_text())["version"] for name in PACKAGES}
    for name, want in PACKAGES.items():
        if versions[name] != want:
            raise SystemExit(f"{name} is {versions[name]}, expected pinned {want}")
    old = json.loads((OUT / "MANIFEST.json").read_text()) if (OUT / "MANIFEST.json").exists() else {"files": {}}
    files = {}
    for package, source, dest in FILES + LICENSES:
        target = OUT / dest
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(nm / package / source, target)
        files[dest] = {"package": package, "version": versions[package], "sha256": sha(target), "bytes": target.stat().st_size}
    for wav in sorted((ROOT / "web" / "samples").glob("*.wav")):  # phase-1 generated example audio (made-up sentence)
        files[f"../samples/{wav.name}"] = {"package": "phase-1 generated Sarvam sample", "version": "bulbul:v4-flash", "sha256": sha(wav), "bytes": wav.stat().st_size}
    licenses = {"tesseract.js": "Apache-2.0", "tesseract.js-core": "Apache-2.0", "pdfjs-dist": "Apache-2.0", "@tesseract.js-data/eng": "MIT package; Apache-2.0 tessdata_best", "@tesseract.js-data/hin": "MIT package; Apache-2.0 tessdata_best"}
    (OUT / "MANIFEST.json").write_text(json.dumps({"note": "Self-hosted, pinned. Nothing is fetched from a CDN at runtime.", "packages": {k: {"version": v, "license": licenses[k]} for k, v in versions.items()}, "files": dict(sorted(files.items()))}, indent=1) + "\n")
    print("vendored", len(files), "files")


if __name__ == "__main__":
    check() if sys.argv[1:] == ["--check"] else main(sys.argv[1])
