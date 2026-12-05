#!/usr/bin/env python3
"""Dump the text of every file in a folder so nothing in the week's materials is skipped.

Usage: python3 -I study/tools/extract.py study/inbox study/.work/extracted

Writes one <file>.txt per source plus MANIFEST.txt listing each file, its kind,
page/slide count and character count. Images and scanned pages yield no text:
the manifest flags them so they are read visually (Read tool) instead.
"""
import os
import subprocess
import sys

TEXT_EXT = {".txt", ".md", ".csv", ".tsv", ".json", ".html", ".htm", ".tex", ".py", ".java", ".c", ".cpp", ".js"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".bmp"}


def pdf_text(path):
    try:
        out = subprocess.run(["pdftotext", "-layout", path, "-"], capture_output=True, text=True, timeout=300).stdout
        pages = out.count("\f") or 1
        return out, f"{pages} pages"
    except Exception:
        from pypdf import PdfReader
        r = PdfReader(path)
        return "\n\f".join((p.extract_text() or "") for p in r.pages), f"{len(r.pages)} pages"


def docx_text(path):
    import docx
    d = docx.Document(path)
    parts = [p.text for p in d.paragraphs]
    for t in d.tables:
        for row in t.rows:
            parts.append(" | ".join(c.text for c in row.cells))
    return "\n".join(parts), f"{len(d.paragraphs)} paragraphs, {len(d.tables)} tables"


def pptx_text(path):
    from pptx import Presentation
    prs = Presentation(path)
    parts = []
    for i, slide in enumerate(prs.slides, 1):
        parts.append(f"\n===== Slide {i} =====")
        for shape in slide.shapes:
            if shape.has_text_frame:
                parts.append(shape.text_frame.text)
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    parts.append(" | ".join(c.text for c in row.cells))
        if slide.has_notes_slide:
            parts.append("[Speaker notes] " + slide.notes_slide.notes_text_frame.text)
    return "\n".join(parts), f"{len(prs.slides)} slides"


def xlsx_text(path):
    import openpyxl
    wb = openpyxl.load_workbook(path, data_only=True)
    parts = []
    for ws in wb.worksheets:
        parts.append(f"\n===== Sheet {ws.title} =====")
        for row in ws.iter_rows(values_only=True):
            if any(v is not None for v in row):
                parts.append(" | ".join("" if v is None else str(v) for v in row))
    return "\n".join(parts), f"{len(wb.worksheets)} sheets"


def main():
    src, dst = sys.argv[1], sys.argv[2]
    os.makedirs(dst, exist_ok=True)
    manifest = []
    for root, _, files in os.walk(src):
        for name in sorted(files):
            if name.startswith(".") or name == "README.md":
                continue
            path = os.path.join(root, name)
            rel = os.path.relpath(path, src)
            ext = os.path.splitext(name)[1].lower()
            text, info, kind = "", "", ext.lstrip(".") or "file"
            try:
                if ext == ".pdf":
                    text, info = pdf_text(path)
                elif ext == ".docx":
                    text, info = docx_text(path)
                elif ext == ".pptx":
                    text, info = pptx_text(path)
                elif ext in (".xlsx", ".xlsm"):
                    text, info = xlsx_text(path)
                elif ext in TEXT_EXT:
                    with open(path, encoding="utf-8", errors="replace") as f:
                        text = f.read()
                elif ext in IMAGE_EXT:
                    kind, info = "image", "READ VISUALLY"
                else:
                    info = "UNSUPPORTED: convert (e.g. soffice --headless --convert-to pdf) or read visually"
            except Exception as e:  # keep going: one bad file must not hide the rest
                info = f"EXTRACT FAILED ({e}); read visually"
            chars = len(text.strip())
            if ext == ".pdf":
                pages = max(1, text.count("\f"))
                if chars < 100 * pages:
                    info += " | little text per page: may be scanned or image-heavy, READ VISUALLY"
            if text:
                out = os.path.join(dst, rel.replace(os.sep, "__") + ".txt")
                with open(out, "w", encoding="utf-8") as f:
                    f.write(text)
            manifest.append(f"{rel}\t{kind}\t{info}\t{chars} chars")
    with open(os.path.join(dst, "MANIFEST.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(manifest) + "\n")
    print("\n".join(manifest) if manifest else "No files found in " + src)


if __name__ == "__main__":
    main()
