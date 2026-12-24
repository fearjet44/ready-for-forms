import { PDFName, PDFRef } from 'pdf-lib';

/** pdf-lib's flatten() can delete widget objects while leaving them in /Annots. */
export function pruneDanglingAnnots(doc) {
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef && !doc.context.lookup(ref)) annots.remove(i);
    }
    if (annots.size() === 0) page.node.delete(PDFName.of('Annots'));
  }
}

/**
 * Flatten any populated AcroForm fields, strip the /AcroForm catalog dictionary (including empty
 * placeholder dictionaries), and remove dangling widget annotations.
 */
export function flattenPdfDocument(doc, { font = null } = {}) {
  if (doc.catalog.get(PDFName.of('AcroForm'))) {
    try {
      const form = doc.getForm();
      if (form.getFields().length > 0) {
        if (font) {
          try {
            form.updateFieldAppearances(font);
          } catch {
            // Appearance updates are best-effort; flatten() below still works without them.
          }
        }
        form.flatten();
      }
    } catch {
      // Flattening is best-effort; the AcroForm is deleted right after either way.
    }
    doc.catalog.delete(PDFName.of('AcroForm'));
  }
  pruneDanglingAnnots(doc);
}
