import { PDFDocument, PDFName } from 'pdf-lib';

/** List the AcroForm fields of a PDF: name, pdf-lib type, page index and widget rect. */
export async function extractAcroFields(bytes) {
  const doc = await PDFDocument.load(bytes);
  const pages = doc.getPages();
  const hasAcroForm = doc.catalog.has(PDFName.of('AcroForm'));
  const fields = doc
    .getForm()
    .getFields()
    .map((field) => {
      const widget = field.acroField.getWidgets()[0];
      const { x, y, width, height } = widget ? widget.getRectangle() : { x: 0, y: 0, width: 0, height: 0 };
      const pageRef = widget?.P();
      const page = pageRef ? pages.findIndex((p) => p.ref === pageRef) : 0;
      return {
        name: field.getName(),
        type: field.constructor.name.replace(/^PDF/, ''),
        page: Math.max(page, 0),
        rect: [x, y, width, height],
      };
    });
  return { pageCount: doc.getPageCount(), hasAcroForm, fields };
}
