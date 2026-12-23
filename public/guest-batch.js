import * as pdfjs from '/vendor/pdfjs/legacy/build/pdf.min.mjs';
import { mountSignaturePad } from '/sig-image.js';
import { datePageOf, pageOf } from '/batch/logic.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/legacy/build/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const token = decodeURIComponent((location.pathname.match(/^\/guest-batch\/([^/]+)/) || [])[1] || '');
const pad = mountSignaturePad($('guestPad'));

let session = null;
let pdfDoc = null;
let pageIndex = 0;

function show(id) {
  for (const name of ['guestLoadingCard', 'guestTerminalCard', 'guestCompleteCard', 'guestActiveWrap']) {
    $(name).hidden = name !== id;
  }
}

function terminal(title, message) {
  $('guestTerminalTitle').textContent = title;
  $('guestTerminalMessage').textContent = message;
  show('guestTerminalCard');
}

function msg(text, kind = 'err') {
  $('guestMsg').className = `status${text ? ` show ${kind}` : ''}`;
  $('guestMsg').textContent = text || '';
}

async function api(method, path, json) {
  const res = await fetch(path, {
    method,
    headers: json !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: json !== undefined ? JSON.stringify(json) : undefined,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code });
  return data;
}

function placeOverlay() {
  if (!session?.placement) return;
  const box = session.placement;
  const sigOn = pageOf(box, session.pageCount) === pageIndex;
  const dateOn = datePageOf(box, session.pageCount) === pageIndex && Boolean(box.date);
  $('guestBox').hidden = !sigOn;
  $('guestDate').hidden = !dateOn;
  if (sigOn) {
    $('guestBox').style.left = `${box.x * 100}%`;
    $('guestBox').style.top = `${box.y * 100}%`;
    $('guestBox').style.width = `${box.w * 100}%`;
    $('guestBox').style.height = `${box.h * 100}%`;
  }
  if (dateOn) {
    $('guestDate').style.left = `${box.date.x * 100}%`;
    $('guestDate').style.top = `${box.date.y * 100}%`;
    $('guestDate').style.width = `${box.date.w * 100}%`;
    $('guestDate').style.height = `${box.date.h * 100}%`;
  }
}

async function renderPage() {
  const page = await pdfDoc.getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1 });
  const stage = $('guestStage');
  const cssScale = Math.min((stage.clientWidth - 16) / base.width, 1.4);
  const viewport = page.getViewport({ scale: Math.max(cssScale, 0.4) });
  const canvas = $('guestPage');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  $('guestSheet').style.width = canvas.style.width;
  $('guestSheet').style.height = canvas.style.height;
  await page.render({ canvas, viewport }).promise;
  $('guestPageLabel').textContent = `Page ${pageIndex + 1} of ${session.pageCount}`;
  $('guestPagePrev').disabled = pageIndex <= 0;
  $('guestPageNext').disabled = pageIndex >= session.pageCount - 1;
  placeOverlay();
}

async function boot() {
  if (!token) return terminal('Signing link not found', 'Check that you opened the full link provided by the sender.');
  try {
    session = await api('GET', `/api/guest-batch/${token}`);
  } catch (err) {
    const title =
      err.code === 'invite_revoked' ? 'This signing link is no longer active'
        : err.code === 'invite_expired' ? 'This signing link has expired'
          : err.code === 'invite_consumed' ? 'This document has already been signed'
            : 'Signing link not found';
    return terminal(title, err.message);
  }
  $('guestDocTitle').textContent = session.filename || 'Document';
  $('guestGreeting').textContent = session.recipientName
    ? `Hello ${session.recipientName}. Review the document, then sign in the highlighted field.`
    : 'Review the document, then sign in the highlighted field.';
  $('guestIntentText').textContent = session.signingIntent || '';
  $('guestDateText').textContent = new Date().toLocaleDateString('en-CA');
  if (session.recipientName) $('guestSignerName').value = session.recipientName;
  if (session.requireEmailCode) {
    $('guestEmailCodeBlock').hidden = false;
    $('guestEmailCodeHint').textContent = session.maskedEmail
      ? `A verification code will be sent to ${session.maskedEmail}.`
      : 'A verification code is required.';
  }
  const pdfRes = await fetch(`/api/guest-batch/${token}/document.pdf`, { cache: 'no-store' });
  if (!pdfRes.ok) return terminal('Document unavailable', 'The document could not be loaded.');
  const data = new Uint8Array(await pdfRes.arrayBuffer());
  pdfDoc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  pageIndex = Math.max(0, pageOf(session.placement, session.pageCount));
  show('guestActiveWrap');
  pad.resize();
  await renderPage();
}

$('guestPagePrev').addEventListener('click', async () => {
  if (pageIndex <= 0) return;
  pageIndex -= 1;
  await renderPage();
});
$('guestPageNext').addEventListener('click', async () => {
  if (pageIndex >= session.pageCount - 1) return;
  pageIndex += 1;
  await renderPage();
});
$('guestClearPad').addEventListener('click', () => pad.clear());
$('guestSendCode').addEventListener('click', async () => {
  try {
    const out = await api('POST', `/api/guest-batch/${token}/email-code`, {});
    msg(`Verification code sent to ${out.maskedEmail}.`, 'ok');
  } catch (err) {
    msg(err.message);
  }
});
$('guestSignBtn').addEventListener('click', async () => {
  msg('');
  const signature = pad.png();
  if (!signature) return msg('Draw your signature first.');
  if (!$('guestIntentConfirm').checked) return msg('Confirm the signature intent statement first.');
  $('guestSignBtn').disabled = true;
  try {
    const out = await api('POST', `/api/guest-batch/${token}/sign`, {
      signerName: $('guestSignerName').value,
      signature,
      intentConfirmed: true,
      emailCode: $('guestEmailCode').value,
    });
    $('guestReceipt').textContent = `${out.signerName} · ${out.signedAt}`;
    show('guestCompleteCard');
  } catch (err) {
    msg(err.message);
    $('guestSignBtn').disabled = false;
  }
});

boot().catch((err) => terminal('Could not open this link', err.message));
