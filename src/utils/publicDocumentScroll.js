const locks = new Set();
let snapshot = null;

const capture = (documentRef) => ({
  overflow: documentRef.body.style.overflow,
  position: documentRef.body.style.position,
  inset: documentRef.body.style.inset,
  width: documentRef.body.style.width,
  htmlOverflow: documentRef.documentElement.style.overflow,
  htmlOverscroll: documentRef.documentElement.style.overscrollBehavior,
  x: documentRef.defaultView?.scrollX || 0,
  y: documentRef.defaultView?.scrollY || 0
});

const restore = (documentRef, values) => {
  if (!values) return;
  documentRef.body.style.overflow = values.overflow;
  documentRef.body.style.position = values.position;
  documentRef.body.style.inset = values.inset;
  documentRef.body.style.width = values.width;
  documentRef.documentElement.style.overflow = values.htmlOverflow;
  documentRef.documentElement.style.overscrollBehavior = values.htmlOverscroll;
  const view = documentRef.defaultView;
  if (view && (view.scrollX !== values.x || view.scrollY !== values.y)) {
    view.scrollTo({ left: values.x, top: values.y, behavior: 'instant' });
  }
};

export function lockPublicDocumentScroll(owner, documentRef = document) {
  if (!owner || locks.has(owner)) return;
  if (locks.size === 0) {
    snapshot = capture(documentRef);
    documentRef.documentElement.style.overflow = 'hidden';
    documentRef.documentElement.style.overscrollBehavior = 'none';
    documentRef.body.style.overflow = 'hidden';
    documentRef.body.style.position = 'fixed';
    documentRef.body.style.inset = `${-snapshot.y}px 0 auto ${-snapshot.x}px`;
    documentRef.body.style.width = '100%';
  }
  locks.add(owner);
}

export function unlockPublicDocumentScroll(owner, documentRef = document) {
  if (!locks.delete(owner) || locks.size > 0) return;
  restore(documentRef, snapshot);
  snapshot = null;
}

export function resetPublicDocumentScroll(documentRef = document) {
  locks.clear();
  restore(documentRef, snapshot);
  snapshot = null;
  if (documentRef.body.style.overflow === 'hidden') documentRef.body.style.overflow = '';
}
